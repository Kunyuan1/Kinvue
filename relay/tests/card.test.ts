import { sign } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  CARD_WAIT_MS,
  MAX_VIEWERS,
  MAX_VOID_CARDS,
  cardBytes,
  cardEndingBytes,
  cardUseBytes,
  cardVoidBytes,
  type CardProof,
  type CardStanding,
  type VoidCard,
} from '@kinvue/core/sync/card'
import { endingBytes } from '@kinvue/core/sync/ending'
import {
  ENDED,
  type Mailbox,
  MAX_SMALL_BODY_BYTES,
  type Opened,
  REFUSED,
  REQUEST_WINDOW_MS,
  ROUTES,
  STANDING,
} from '@kinvue/core/sync/protocol'
import { CARD_USED, DEVICE, VIEWER } from '@kinvue/core/sync/vectors'
import { signedBy } from '../keys'
import { createRelayServer, routeOf } from '../server'
import { createRelayStore, type RelayStore } from '../store'
import { call, commitmentOf, type Identity, identity, listening, pairingValue, receiveKey, sealed } from './helpers'

/**
 * The recovery card at the relay (KV-332), over real HTTP: who may do what with one, the
 * 72 hours it holds, and what is left once they are over.
 */

let dir: string
let path: string
let store: RelayStore
let server: Server
let base: string
let clock: number
let device: Identity
let card: Identity
const ann = identity()
const bill = identity()

const signed = (by: Identity, text: string): string =>
  sign(null, Buffer.from(text, 'utf8'), by.privateKey).toString('base64url')
const ask = (who: Identity, method: string, route: string, body?: unknown) =>
  call(base, who, { method, path: route, body, at: clock })

/** A card as the device signs it is void. */
const voided = (which: string, by = device): VoidCard => ({
  card: which,
  signature: signed(by, cardVoidBytes(which)),
})
/** In the place of whichever is there, as a device that has just looked would. */
const setCard = async (which = card, by = device) => {
  const there = (await store.cardStanding(clock)).card
  const replaces = there === null ? null : voided(there)
  return ask(device, 'POST', ROUTES.card, { card: which.key, vouch: signed(by, cardBytes(which.key)), replaces })
}
const proofFor = (who: Identity, at: number): CardProof => ({
  card: card.key,
  vouch: signed(device, cardBytes(card.key)),
  at,
  ending: signed(card, cardEndingBytes(who.key, at)),
})
/** The card's own word that it was used, for the check-in device. */
const usedAt = (at: number, by = card) => signed(by, cardUseBytes(at))
const use = (who = [ann, bill], at = clock) =>
  ask(card, 'POST', ROUTES.cardUse, {
    at,
    signature: usedAt(at),
    endings: Object.fromEntries(who.map((v) => [v.key, proofFor(v, at).ending])),
  })
/** The route that cancels a use, naming the card, with the device's signature that it is void. */
const cancelling = (which = card, by = device) => {
  const { card: key, signature } = voided(which.key, by)
  return `${ROUTES.cardUse}?card=${key}&signature=${signature}`
}
const cancel = (which = card) => ask(device, 'DELETE', cancelling(which))
const standing = async (who = card) =>
  (await ask(who, 'GET', ROUTES.card)).json as CardStanding
const mailbox = (who: Identity) => ask(who, 'GET', ROUTES.envelopes)
const written = async () => JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kinvue-relay-card-'))
  path = join(dir, 'relay.json')
  store = createRelayStore(path)
  clock = Date.now()
  device = identity()
  card = identity()
  await store.enrolDevice(device.key, receiveKey(), clock)
  await store.enrolViewer(ann.key, receiveKey(), clock)
  await store.enrolViewer(bill.key, receiveKey(), clock)
  server = createRelayServer({ store, now: () => clock })
  base = await listening(server)
})
afterEach(async () => {
  await new Promise((resolve) => server.close(resolve))
  await rm(dir, { recursive: true, force: true })
})

describe('making a card', () => {
  it('is the check-in device’s to do, and the card is then known', async () => {
    expect((await ask(card, 'GET', ROUTES.card)).json).toEqual({ error: REFUSED.notEnrolled })
    expect((await standing(device)).card).toBeNull()
    expect((await setCard()).status).toBe(204)
    expect(await standing()).toMatchObject({ card: card.key, use: null })
    // Asked again, as when the answer was lost.
    expect((await setCard()).status).toBe(204)
  })

  it('makes the one before it good for nothing', async () => {
    const before = card
    await setCard()
    card = identity()
    await setCard()
    expect((await ask(before, 'GET', ROUTES.card)).status).toBe(401)
    expect((await standing()).card).toBe(card.key)
  })

  it('replaces only the card it was made to replace, so an old ask voids no newer one', async () => {
    const [first, second] = [identity(), identity()]
    const asking = (which: Identity, replaces: string | null) =>
      ask(device, 'POST', ROUTES.card, { card: which.key, vouch: signed(device, cardBytes(which.key)), replaces: replaces === null ? null : voided(replaces) })
    const changed = { status: 409, json: { error: REFUSED.cardChanged } }
    // With none there, it cannot be in the place of one.
    expect(await asking(first, second.key)).toEqual(changed)
    expect((await asking(first, null)).status).toBe(204)
    expect(await asking(second, null)).toEqual(changed)
    expect((await asking(second, first.key)).status).toBe(204)
    expect(await asking(first, null)).toEqual(changed)
    // And the one there, asked again, is the same card whatever it had replaced.
    expect((await asking(second, first.key)).status).toBe(204)
    expect((await store.cardStanding(clock)).card).toBe(second.key)
  })

  it('refuses one it did not sign for, keeping the one it has', async () => {
    await setCard()
    const other = identity()
    expect(await setCard(other, other)).toEqual({ status: 422, json: { error: REFUSED.vouch } })
    expect((await standing()).card).toBe(card.key)
  })

  it('refuses a key held for anyone, or that was an ended viewer’s', async () => {
    const inUse = { status: 409, json: { error: REFUSED.keyInUse } }
    expect(await setCard(ann)).toEqual(inUse)
    expect(await setCard(device)).toEqual(inUse)
    await store.revoke(ann.key, clock)
    expect(await setCard(ann)).toEqual(inUse)
    // And nobody else comes in as the card.
    await setCard()
    await expect(store.enrolViewer(card.key, receiveKey(), clock)).rejects.toThrow('already')
  })
})

describe('what a card can do', () => {
  beforeEach(() => setCard())

  it('sees who has access, since when, and when each last fetched', async () => {
    await ask(device, 'POST', ROUTES.envelopes, {
      envelopes: [{ viewer: ann.key, stream: 1, sealed: sealed('one') }],
    })
    const since = clock
    clock += 60_000
    await mailbox(ann)
    expect((await standing()).viewers).toEqual([
      { viewer: ann.key, enrolledAt: since, fetchedAt: clock },
      { viewer: bill.key, enrolledAt: since, fetchedAt: null },
    ])
    expect(await standing(device)).toEqual(await standing())
  })

  it('can approve nobody, end nobody by themselves, send nothing and read nobody’s', async () => {
    const routes: [string, string][] = [
      ['POST', ROUTES.pairings],
      ['POST', ROUTES.card],
      ['DELETE', ROUTES.cardUse],
      ['DELETE', ROUTES.viewers + ann.key],
      ['POST', ROUTES.envelopes],
      ['GET', ROUTES.envelopes],
      ['GET', ROUTES.deliveries],
      ['GET', ROUTES.standing],
      ['POST', ROUTES.ack],
      ['GET', `${ROUTES.pairings}/ABCDEFGHJK`],
    ]
    for (const [method, route] of routes) {
      const body = method === 'POST' ? {} : undefined
      expect([route, (await ask(card, method, route, body)).status]).toEqual([route, 403])
    }
  })

  it('is used by nobody else', async () => {
    const body = { at: clock, signature: usedAt(clock), endings: {} }
    for (const who of [device, ann]) {
      expect((await ask(who, 'POST', ROUTES.cardUse, body)).status).toBe(403)
    }
    expect((await ask(ann, 'GET', ROUTES.card)).status).toBe(403)
    expect((await ask(ann, 'DELETE', ROUTES.cardUse)).status).toBe(403)
    expect((await standing()).use).toBeNull()
  })
})

describe('using it', () => {
  beforeEach(() => setCard())

  it('tells every viewer when, with what their phone can check, and ends nothing yet', async () => {
    const at = clock
    const answer = await use()
    expect(answer.status).toBe(200)
    expect(answer.json).toMatchObject({ use: { at, endsAt: at + CARD_WAIT_MS } })
    for (const who of [ann, bill]) {
      const { status, json } = await mailbox(who)
      expect(status).toBe(200)
      expect(json).toEqual({ envelopes: [], card: proofFor(who, at) })
    }
    // Check-ins go on being carried until it does.
    const envelopes = [{ viewer: ann.key, stream: 1, sealed: sealed('one') }]
    expect((await ask(device, 'POST', ROUTES.envelopes, { envelopes })).status).toBe(200)
    expect((await mailbox(ann)).json).toMatchObject({ envelopes: [{ stream: 1 }] })
    // And to one that does not fetch, its check-ins shut (KV-344).
    const asked = (await ask(ann, 'GET', ROUTES.standing)).json
    expect(asked).toEqual({ ...STANDING, card: proofFor(ann, at) })
  })

  it('counts from the first use: again, it changes nothing', async () => {
    const at = clock
    await use()
    clock += 60_000
    expect((await use()).json).toMatchObject({ use: { at } })
    expect((await mailbox(ann)).json).toMatchObject({ card: { at } })
  })

  it('is refused with someone left out, who would then have nothing to check', async () => {
    expect(await use([ann])).toEqual({ status: 409, json: { error: REFUSED.cardMissed } })
    expect((await standing()).use).toBeNull()
  })

  it('is refused with an ending the card did not sign, or that is for another time', async () => {
    const wrong = { status: 422, json: { error: REFUSED.cardEnding } }
    const good = proofFor(ann, clock).ending
    for (const bad of [
      signed(device, cardEndingBytes(bill.key, clock)),
      signed(card, cardEndingBytes(bill.key, clock - 1)),
      signed(card, endingBytes(bill.key)),
      good,
    ]) {
      const body = { at: clock, signature: usedAt(clock), endings: { [ann.key]: good, [bill.key]: bad } }
      expect(await ask(card, 'POST', ROUTES.cardUse, body)).toEqual(wrong)
    }
    expect((await standing()).use).toBeNull()
  })

  it.each([-1, 1])('is refused as used at a time that is not now (%d)', async (side) => {
    const at = clock + side * (REQUEST_WINDOW_MS + 1)
    expect(await use([ann, bill], at)).toEqual({ status: 401, json: { error: REFUSED.clock } })
    expect((await use([ann, bill], clock + side * REQUEST_WINDOW_MS)).status).toBe(200)
  })

  it('refuses what is not a use', async () => {
    expect((await ask(card, 'POST', ROUTES.cardUse, { at: 'now', endings: {} })).status).toBe(400)
    expect((await ask(device, 'POST', ROUTES.card, { card: 'x' })).status).toBe(400)
  })

  it('has room for more people than fit another request, and only from the card', async () => {
    const many = Array.from({ length: 60 }, identity)
    for (const who of many) await store.enrolViewer(who.key, receiveKey(), clock)
    const all = [ann, bill, ...many]
    const endings = Object.fromEntries(all.map((v) => [v.key, proofFor(v, clock).ending]))
    const body = { at: clock, signature: usedAt(clock), endings }
    expect(JSON.stringify(body).length).toBeGreaterThan(MAX_SMALL_BODY_BYTES)
    expect((await ask(device, 'POST', ROUTES.cardUse, body)).status).toBe(413)
    expect((await use(all)).status).toBe(200)
  })

  it('lets nobody in meanwhile: an open pairing closes, and none opens', async () => {
    const { pairing } = (await ask(device, 'POST', ROUTES.pairings)).json as Opened
    const cy = identity()
    const keys = { key: cy.key, receiveKey: receiveKey() }
    const value = pairingValue()
    await ask(cy, 'POST', `${ROUTES.pairings}/${pairing}/viewer`, {
      receiveKey: keys.receiveKey,
      commitment: commitmentOf(pairing, keys, value),
    })
    await ask(device, 'POST', `${ROUTES.pairings}/${pairing}/device`, { value: pairingValue() })
    expect((await ask(cy, 'POST', `${ROUTES.pairings}/${pairing}/reveal`, { value })).status).toBe(204)
    await use()
    expect((await ask(device, 'POST', `${ROUTES.pairings}/${pairing}/confirm`)).status).toBe(404)
    expect(await store.roleOf(cy.key)).toBeNull()
    expect(await ask(device, 'POST', ROUTES.pairings)).toEqual({
      status: 409,
      json: { error: REFUSED.cardInUse },
    })
  })

  it('cannot be got round by making another card', async () => {
    await use()
    expect(await setCard(identity())).toEqual({ status: 409, json: { error: REFUSED.cardInUse } })
    expect((await standing()).use).not.toBeNull()
  })

  it('leaves the device able to end one share at once, in its own name', async () => {
    await use()
    const ending = signed(device, endingBytes(ann.key))
    await ask(device, 'DELETE', `${ROUTES.viewers}${ann.key}?ending=${ending}`)
    expect(await mailbox(ann)).toEqual({ status: 410, json: { ...ENDED, ending } })
    expect((await mailbox(bill)).status).toBe(200)
    // What the card signed for them goes too, and the file it leaves is one this relay reads.
    const { card: kept } = (await written()) as { card: { use: { endings: object } } }
    expect(Object.keys(kept.use.endings)).toEqual([bill.key])
    expect(await createRelayStore(path).roleOf(ann.key)).toBe('ended')
    clock += CARD_WAIT_MS
    expect(await mailbox(ann)).toEqual({ status: 410, json: { ...ENDED, ending } })
  })
})

describe('a use and what the device does meanwhile (review of #333)', () => {
  const vouched = (which: Identity) => ({
    card: which.key,
    vouch: signed(device, cardBytes(which.key)),
    replaces: voided(card.key),
  })
  const useBody = () => ({
    at: clock,
    signature: usedAt(clock),
    endings: Object.fromEntries([ann, bill].map((v) => [v.key, proofFor(v, clock).ending])),
  })

  it('is not kept under a card made while it waited its turn', async () => {
    await setCard()
    const other = identity()
    const [set, used] = await Promise.all([
      store.setCard(device.key, vouched(other), clock),
      store.useCard(card.key, useBody(), clock),
    ])
    expect([set, used]).toEqual(['set', 'not-card'])
    expect(await store.cardStanding(clock)).toMatchObject({ card: other.key, use: null })
    expect(await store.cardProofOf(ann.key)).toBeNull()
  })

  it.each<[string, () => Promise<unknown>]>([
    ['replaced', () => store.setCard(device.key, vouched(identity()), clock)],
    ['cancelled', async () => {
      await store.useCard(card.key, useBody(), clock)
      await store.cancelCard(device.key, voided(card.key), clock)
    }],
  ])('is told the card is not known when it was %s before its turn, over HTTP', async (_, meanwhile) => {
    await setCard()
    // Between the relay's knowing who asked and the use's turn: as late as it can be.
    const { useCard } = store
    store.useCard = async (...args) => {
      store.useCard = useCard
      await meanwhile()
      return useCard(...args)
    }
    expect(await use()).toEqual({ status: 401, json: { error: REFUSED.notEnrolled } })
    clock += CARD_WAIT_MS
    expect((await mailbox(ann)).status).toBe(200)
  })

  it('takes no card from a device that is not this relay’s by its turn', async () => {
    expect(await store.setCard(identity().key, vouched(card), clock)).toBe('not-device')
    expect((await store.cardStanding(clock)).card).toBeNull()
  })

  it('writes no viewer in while one is in use, by any way in', async () => {
    await setCard()
    await use()
    await expect(store.enrolViewer(identity().key, receiveKey(), clock)).rejects.toThrow('in use')
    // A pairing cannot be open then; were one, it would let nobody in.
    const cy = identity()
    const [id, value] = ['ABCDEFGHJK', pairingValue()]
    const keys = { key: cy.key, receiveKey: receiveKey() }
    const viewer = { ...keys, commitment: commitmentOf(id, keys, value), value }
    const pairings = { [id]: { expiresAt: clock + 60_000, viewer, deviceValue: pairingValue() } }
    await writeFile(path, JSON.stringify({ ...(await written()), pairings }), 'utf8')
    const again = createRelayStore(path)
    await expect(again.confirm(id, clock)).rejects.toThrow('in use')
    expect(await again.roleOf(cy.key)).toBeNull()
    expect(await createRelayStore(path).roleOf(ann.key)).toBe('viewer')
  })
})

it('lets in as many as a card can end in one request, and no more', async () => {
  const viewers = Array.from({ length: MAX_VIEWERS }, identity)
  const file = await written()
  const [entry] = Object.values(file.viewers as Record<string, object>)
  const full = Object.fromEntries(viewers.map((who) => [who.key, { ...entry, receiveKey: receiveKey() }]))
  const [last, ...rest] = viewers
  if (last === undefined) throw new Error('nobody')
  const { [last.key]: _last, ...others } = full
  await writeFile(path, JSON.stringify({ ...file, viewers: others }), 'utf8')
  store = createRelayStore(path)
  const there = createRelayServer({ store, now: () => clock })
  await new Promise((resolve) => server.close(resolve))
  server = there
  base = await listening(server)

  expect((await ask(device, 'POST', ROUTES.pairings)).status).toBe(201)
  await store.enrolViewer(last.key, receiveKey(), clock)
  const refused = { status: 409, json: { error: REFUSED.full } }
  expect(await ask(device, 'POST', ROUTES.pairings)).toEqual(refused)
  await expect(store.enrolViewer(identity().key, receiveKey(), clock)).rejects.toThrow('no more')
  await setCard()
  expect((await use([last, ...rest])).status).toBe(200)
})

describe('cancelling it', () => {
  beforeEach(async () => {
    await setCard()
    await use()
  })

  it('goes on as before, and that card is good for nothing more', async () => {
    expect((await cancel()).status).toBe(204)
    expect((await mailbox(ann)).json).toEqual({ envelopes: [], voidCards: [voided(card.key)] })
    expect((await ask(card, 'GET', ROUTES.card)).status).toBe(401)
    clock += CARD_WAIT_MS
    expect((await mailbox(ann)).status).toBe(200)
    expect((await ask(device, 'POST', ROUTES.pairings)).status).toBe(201)
  })

  it('says so when there was nothing to cancel, so a use still to come is not taken for one', async () => {
    const none = { status: 409, json: { error: REFUSED.cardNotUsed } }
    await cancel()
    expect(await cancel()).toEqual(none)
    card = identity()
    await setCard()
    expect(await cancel()).toEqual(none)
    expect((await use()).status).toBe(200)
  })

  it('leaves a card that is not in use as it is', async () => {
    await cancel()
    card = identity()
    await setCard()
    expect((await cancel()).status).toBe(409)
    expect((await standing()).card).toBe(card.key)
  })
})

describe('taking away one the device made void, from a relay that has it again (KV-352)', () => {
  const dropping = (which = card, by = device) =>
    cancelling(which, by).replace(ROUTES.cardUse, ROUTES.card)
  const drop = (which = card) => ask(device, 'DELETE', dropping(which))

  it.each([['in use', true], ['not in use', false]])('%s, and every phone is told', async (_, inUse) => {
    await setCard()
    if (inUse) await use()
    expect((await drop()).status).toBe(204)
    expect((await mailbox(ann)).json).toEqual({ envelopes: [], voidCards: [voided(card.key)] })
    expect((await ask(card, 'GET', ROUTES.card)).status).toBe(401)
    clock += CARD_WAIT_MS
    expect((await mailbox(ann)).status).toBe(200)
    // Asked again after an answer that was lost: it is gone, and nothing is written.
    const before = await readFile(path, 'utf8')
    expect((await drop()).status).toBe(204)
    expect(await readFile(path, 'utf8')).toBe(before)
  })

  it('leaves another that is there, in use or not', async () => {
    const first = card
    await setCard()
    card = identity()
    await setCard()
    const other = { status: 409, json: { error: REFUSED.cardOther } }
    expect(await drop(first)).toEqual(other)
    await use()
    expect(await drop(first)).toEqual(other)
    expect((await standing()).use).not.toBeNull()
  })

  it('is the check-in device’s alone, and signed by it', async () => {
    await setCard()
    for (const who of [ann, card]) expect((await ask(who, 'DELETE', dropping())).status).toBe(403)
    expect(await ask(device, 'DELETE', dropping(card, card))).toEqual({ status: 422, json: { error: REFUSED.voidCard } })
    expect((await ask(device, 'DELETE', ROUTES.card)).status).toBe(400)
    expect(await store.dropCard(identity().key, voided(card.key), clock)).toBe('not-device')
    expect((await standing()).card).toBe(card.key)
  })

  it('is too late once its 72 hours are over', async () => {
    await setCard()
    await use()
    clock += CARD_WAIT_MS
    expect((await drop()).status).toBe(410)
  })
})

describe('a card replaced or cancelled is void, and every phone is told (KV-336)', () => {
  const told = async (who = ann) => ((await mailbox(who)).json as Mailbox).voidCards

  it('is handed to every viewer with the device’s signature, from the same change', async () => {
    const first = card
    await setCard()
    expect(await mailbox(ann)).toEqual({ status: 200, json: { envelopes: [] } })
    card = identity()
    await setCard()
    expect(await told(ann)).toEqual([voided(first.key)])
    await use()
    // In use it is not void: what is announced stands beside those that are.
    expect((await mailbox(bill)).json).toMatchObject({
      card: { card: card.key },
      voidCards: [voided(first.key)],
    })
    await cancel()
    const both = [voided(first.key), voided(card.key)]
    expect((await mailbox(bill)).json).toEqual({ envelopes: [], voidCards: both })
    // And to one that does not fetch, its check-ins shut (review of #339).
    const asked = await ask(bill, 'GET', ROUTES.standing)
    expect(asked.json).toEqual({ ...STANDING, voidCards: both })
    // And by a relay started again, and to someone let in since.
    expect(await createRelayStore(path).voidCards()).toEqual(both)
    const cy = identity()
    await store.enrolViewer(cy.key, receiveKey(), clock)
    expect(await told(cy)).toEqual(both)
  })

  it('takes nothing the device did not sign, and then nothing has changed', async () => {
    await setCard()
    const next = identity()
    const body = { card: next.key, vouch: signed(device, cardBytes(next.key)) }
    const wrong = { status: 422, json: { error: REFUSED.voidCard } }
    for (const signature of [voided(card.key, next).signature, voided(next.key).signature]) {
      const replaces = { card: card.key, signature }
      expect(await ask(device, 'POST', ROUTES.card, { ...body, replaces })).toEqual(wrong)
    }
    await use()
    expect(await ask(device, 'DELETE', cancelling(card, next))).toEqual(wrong)
    expect((await ask(device, 'DELETE', ROUTES.cardUse)).status).toBe(400)
    expect(await standing()).toMatchObject({ card: card.key, use: { at: clock } })
    expect(await told()).toBeUndefined()
  })

  it('keeps the card’s own word that it was used, for the device, and takes no use without it', async () => {
    await setCard()
    const endings = Object.fromEntries([ann, bill].map((v) => [v.key, proofFor(v, clock).ending]))
    const wrong = { status: 422, json: { error: REFUSED.cardUse } }
    for (const signature of [usedAt(clock - 1), usedAt(clock, device), proofFor(ann, clock).ending]) {
      expect(await ask(card, 'POST', ROUTES.cardUse, { at: clock, signature, endings })).toEqual(wrong)
    }
    expect((await standing(device)).use).toBeNull()
    await use()
    const signature = usedAt(clock)
    expect((await standing(device)).use).toEqual({ at: clock, endsAt: clock + CARD_WAIT_MS, signature })
  })

  it('cancels only the card it names', async () => {
    const first = card
    await setCard()
    card = identity()
    await setCard()
    await use()
    expect(await cancel(first)).toEqual({ status: 409, json: { error: REFUSED.cardOther } })
    expect((await standing()).use).not.toBeNull()
  })

  it('never takes a void one back, though no other is there', async () => {
    const first = card
    await setCard()
    await use()
    await cancel()
    const again = { card: first.key, vouch: signed(device, cardBytes(first.key)), replaces: null }
    expect(await ask(device, 'POST', ROUTES.card, again)).toEqual({
      status: 409,
      json: { error: REFUSED.cardChanged },
    })
    expect((await standing(device)).card).toBeNull()
  })

  it('keeps the newest there is room to hand on', async () => {
    const cards = Array.from({ length: MAX_VOID_CARDS + 2 }, identity)
    for (const each of cards) await setCard(each)
    const kept = (await told())?.map((each) => each.card)
    expect(kept).toEqual(cards.slice(1, -1).map((each) => each.key))
  })

  it('is handed on by a relay whose file holds more than it keeps, the newest', async () => {
    const more = Array.from({ length: MAX_VOID_CARDS + 1 }, () => ({
      ...voided(identity().key),
      device: device.key,
    }))
    const { voidCards: _void, ...file } = await written()
    await writeFile(path, JSON.stringify({ ...file, voidCards: more }), 'utf8')
    store = createRelayStore(path)
    expect((await store.voidCards()).map((each) => each.card)).toEqual(more.slice(1).map((each) => each.card))
  })

  it('is told to the viewers of the device that signed it, enrolled again too, and to no other’s', async () => {
    const mine = { key: device.key, receiveKey: receiveKey() }
    const first = card
    /** A card used to the end, and then the device with `keys` enrolled. */
    const startAgain = async (keys: { key: string; receiveKey: string }) => {
      await use([])
      clock += CARD_WAIT_MS
      expect(await store.redeem(await store.issueToken(clock), keys, clock)).toBe('enrolled')
    }
    for (const who of [ann, bill]) await store.revoke(who.key, clock)
    await setCard()
    card = identity()
    await setCard()
    await startAgain(mine)
    expect(await store.voidCards()).toEqual([voided(first.key)])

    const was = device
    device = identity()
    const old = voided(first.key, was)
    card = identity()
    // Between the two, another device: its viewers' phones could not check the first's.
    const between = identity()
    await store.setCard(was.key, { card: card.key, vouch: signed(was, cardBytes(card.key)), replaces: null }, clock)
    await startAgain({ key: between.key, receiveKey: receiveKey() })
    expect(await store.voidCards()).toEqual([])
    device = between
    card = identity()
    await setCard()
    await startAgain(mine)
    expect(await store.voidCards()).toEqual([old])
  })
})

describe('when its 72 hours are over', () => {
  let at: number
  beforeEach(async () => {
    await setCard()
    at = clock
    await use()
  })

  it('has ended every share, to the millisecond, by whoever asks first', async () => {
    clock = at + CARD_WAIT_MS - 1
    expect((await mailbox(ann)).status).toBe(200)
    clock += 1
    for (const who of [ann, bill]) {
      expect(await mailbox(who)).toEqual({ status: 410, json: { ...ENDED, card: proofFor(who, at) } })
    }
    expect(await standing()).toEqual({
      card: card.key,
      use: { at, endsAt: at + CARD_WAIT_MS, signature: usedAt(at) },
      viewers: [],
    })
  })

  it('ends them with nobody asking anything, when retention runs', async () => {
    await store.expire(at + CARD_WAIT_MS)
    const file = await written()
    expect(file).toMatchObject({ device: null, deviceReceiveKey: null, viewers: {} })
    expect(file.ended).toMatchObject({ [ann.key]: { at: at + CARD_WAIT_MS, card: proofFor(ann, at) } })
    expect(await createRelayStore(path).cardProofOf(ann.key)).toEqual(proofFor(ann, at))
  })

  it('takes nothing more from the check-in device, a cancel included', async () => {
    clock = at + CARD_WAIT_MS
    expect(await cancel()).toEqual({ status: 410, json: { error: REFUSED.retired } })
    expect((await mailbox(ann)).status).toBe(410)
  })

  /**
   * What the device is told when the 72 hours run out while it is asking. The relay looks up
   * who is asking as the headers come, and again once the body has; `then` runs after the
   * `nth` of those, and what is asked then goes on.
   */
  const askedAsItEnds = async (nth: number, then: () => Promise<void>, method: string, route: string, body?: unknown) => {
    let looked = 0
    const roleOf: RelayStore['roleOf'] = async (key) => {
      const role = await store.roleOf(key)
      looked += 1
      if (looked === nth) await then()
      return role
    }
    const over = createRelayServer({ store: { ...store, roleOf }, now: () => clock })
    const there = await listening(over)
    try {
      return await call(there, device, { method, path: route, body, at: clock })
    } finally {
      await new Promise((resolve) => over.close(resolve))
    }
  }

  it.each<[string, string, () => unknown]>([
    ['a cancel', `DELETE cancel`, () => undefined],
    ['another card', `POST ${ROUTES.card}`, () => {
      const other = identity()
      return { card: other.key, vouch: signed(device, cardBytes(other.key)), replaces: voided(card.key) }
    }],
    ['a check-in', `POST ${ROUTES.envelopes}`, () => ({
      envelopes: [{ viewer: ann.key, stream: 1, sealed: sealed('one') }],
    })],
  ])('answers %s that comes as they run out as one that came after', async (_, asked, body) => {
    clock = at + CARD_WAIT_MS - 1
    const [method = '', named = ''] = asked.split(' ')
    const route = named === 'cancel' ? cancelling() : named
    const answer = await askedAsItEnds(1, async () => void (clock += 1), method, route, body())
    expect(answer).toEqual({ status: 410, json: { error: REFUSED.retired } })
    expect((await mailbox(ann)).status).toBe(410)
  })

  it.each<[string, string, () => unknown]>([
    ['cancelled', `DELETE cancel`, () => undefined],
    ['taken another card for', `POST ${ROUTES.card}`, () => {
      const other = identity()
      return { card: other.key, vouch: signed(device, cardBytes(other.key)), replaces: voided(card.key) }
    }],
  ])('is not %s by a device whose turn came after another’s asking had ended them', async (_, asked, body) => {
    clock = at + CARD_WAIT_MS - 1
    const [method = '', named = ''] = asked.split(' ')
    const route = named === 'cancel' ? cancelling() : named
    const first = () => store.endDue(at + CARD_WAIT_MS)
    const answer = await askedAsItEnds(2, first, method, route, body())
    expect(answer).toEqual({ status: 410, json: { error: REFUSED.retired } })
    expect((await written()).card).toMatchObject({ key: card.key, use: { at } })
  })

  it('tells every device it has happened to, and not only the last', async () => {
    const devices = [device]
    for (const next of [identity(), identity()]) {
      clock += CARD_WAIT_MS
      await store.redeem(await store.issueToken(clock), { key: next.key, receiveKey: receiveKey() }, clock)
      device = next
      card = identity()
      await setCard()
      await use([])
      devices.push(next)
    }
    clock += CARD_WAIT_MS
    for (const who of devices) {
      expect(await ask(who, 'GET', ROUTES.card)).toEqual({ status: 410, json: { error: REFUSED.retired } })
    }
    expect((await written()).retired).toEqual(devices.map((who) => who.key))
  })

  it('tells that device why whenever it asks, another in its place or not', async () => {
    clock = at + CARD_WAIT_MS
    const told = { status: 410, json: { error: REFUSED.retired } }
    expect(await ask(device, 'GET', ROUTES.deliveries)).toEqual(told)
    const next = identity()
    await store.redeem(await store.issueToken(clock), { key: next.key, receiveKey: receiveKey() }, clock)
    expect(await ask(device, 'GET', ROUTES.deliveries)).toEqual(told)
    expect((await ask(next, 'GET', ROUTES.deliveries)).status).toBe(200)
    expect(await createRelayStore(path).roleOf(device.key)).toBe('retired')
  })

  it('takes that device back with a new token, if it is the one that carries on', async () => {
    clock = at + CARD_WAIT_MS
    const token = await store.issueToken(clock)
    const enrol = await ask(device, 'POST', ROUTES.enrol, { token, receiveKey: receiveKey() })
    expect(enrol.status).toBe(204)
    expect(await ask(device, 'GET', ROUTES.deliveries)).toEqual({ status: 200, json: { viewers: [] } })
    expect((await written()).retired).toEqual([])
  })

  it('takes another check-in device, with nobody approved and no card, and not before', async () => {
    await expect(store.issueToken(at + CARD_WAIT_MS - 1)).rejects.toThrow('72 hours')
    clock = at + CARD_WAIT_MS
    const token = await store.issueToken(clock)
    const next = identity()
    const enrol = await ask(next, 'POST', ROUTES.enrol, { token, receiveKey: receiveKey() })
    expect(enrol.status).toBe(204)
    expect(await standing(next)).toEqual({ card: null, use: null, viewers: [] })
    expect((await ask(card, 'GET', ROUTES.card)).status).toBe(401)
    // Those it ended are told so still, with what their phones check.
    expect((await mailbox(ann)).json).toEqual({ ...ENDED, card: proofFor(ann, at) })
  })
})

describe('the relay’s file', () => {
  it('is version 6, and a 4 is read with no card and nobody ended by one', async () => {
    await setCard()
    await store.revoke(ann.key, clock, signed(device, endingBytes(ann.key)))
    const file = await written()
    expect(file.version).toBe(6)
    const { card: _card, retired: _retired, voidCards: _void, ...older } = file
    const ended = (file.ended as Record<string, { at: number; ending: string }>)[ann.key]!
    const v4 = { ...older, version: 4, ended: { [ann.key]: { at: ended.at, ending: ended.ending } } }
    await writeFile(path, JSON.stringify(v4), 'utf8')
    const again = createRelayStore(path)
    expect(await again.endingOf(ann.key)).toBe(ended.ending)
    expect(await again.cardProofOf(ann.key)).toBeNull()
    expect(await again.roleOf(bill.key)).toBe('viewer')
    expect(await again.cardStanding(clock)).toMatchObject({ card: null, use: null })
  })

  it('is read as a 5 with its card and no void ones, for it kept nobody’s signature that one is', async () => {
    await setCard()
    const { voidCards: _void, ...older } = await written()
    await writeFile(path, JSON.stringify({ ...older, version: 5 }), 'utf8')
    store = createRelayStore(path)
    expect(await store.voidCards()).toEqual([])
    expect(await store.cardStanding(clock)).toMatchObject({ card: card.key, use: null })
  })

  it('is read as a 5 with its card in use, which nothing shows was used', async () => {
    await setCard()
    await use()
    const { voidCards: _void, card: kept, ...older } = await written()
    const { use: used, ...unused } = kept as { use: Record<string, unknown> }
    const { signature: _signature, ...before } = used
    const file = { ...older, card: { ...unused, use: before }, version: 5 }
    await writeFile(path, JSON.stringify(file), 'utf8')
    store = createRelayStore(path)
    const at = clock
    expect((await store.cardStanding(at)).use).toEqual({ at, endsAt: at + CARD_WAIT_MS, signature: null })
    // And ends everyone as it would have, written and read again.
    clock += CARD_WAIT_MS
    await store.expire(clock)
    store = createRelayStore(path)
    expect(await store.cardProofOf(ann.key)).toMatchObject({ at, card: card.key })
  })

  it('is refused with a card in it that is not one, or that would end someone unsigned', async () => {
    await setCard()
    await use()
    const good = await written()
    const inFile = good.card as { key: string; use: { at: number; endings: Record<string, string> } }
    const { [ann.key]: _gone, ...others } = inFile.use.endings
    const broken: [Record<string, unknown>, string][] = [
      [{ card: undefined }, 'card'],
      [{ card: 'x' }, 'card'],
      [{ retired: undefined }, 'retired'],
      [{ voidCards: undefined }, 'voidCards'],
      [{ voidCards: [{ card: card.key }] }, 'voidCards'],
      [{ voidCards: [voided(card.key)] }, 'voidCards'],
      [{ retired: device.key }, 'retired'],
      [{ retired: ['x'] }, 'retired'],
      [{ card: { ...inFile, vouch: 'x' } }, 'signature'],
      [{ card: { ...inFile, use: { ...inFile.use, at: 'then' } } }, 'card.use'],
      [{ card: { ...inFile, use: { ...inFile.use, endings: others } } }, 'did not sign for'],
      [{ card: { ...inFile, key: ann.key } }, 'held for two'],
      [{ card: { ...inFile, use: null }, device: null, deviceReceiveKey: null }, 'never used'],
      [{ ended: { [identity().key]: { at: 0, ending: null, card: 'x' } } }, 'what a card signed'],
    ]
    for (const [change, problem] of broken) {
      await writeFile(path, JSON.stringify({ ...good, ...change }), 'utf8')
      await expect(createRelayStore(path).roleOf(ann.key)).rejects.toThrow(problem)
    }
    await writeFile(path, JSON.stringify(good), 'utf8')
    expect(await createRelayStore(path).roleOf(ann.key)).toBe('viewer')
  })
})

it('checks the vector’s two signatures, and names its routes in the log', () => {
  const { proof } = CARD_USED
  expect(signedBy(DEVICE.key, cardBytes(proof.card), proof.vouch)).toBe(true)
  expect(signedBy(proof.card, cardEndingBytes(VIEWER.key, proof.at), proof.ending)).toBe(true)
  expect(routeOf(ROUTES.card)).toBe('/v1/card')
  expect(routeOf(ROUTES.cardUse)).toBe('/v1/card/use')
  const { card, signature } = CARD_USED.voidCard
  expect(signedBy(DEVICE.key, cardVoidBytes(card), signature)).toBe(true)
  expect(signedBy(card, cardUseBytes(CARD_USED.proof.at), CARD_USED.useSignature)).toBe(true)
})
