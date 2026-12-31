import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CARD_WAIT_MS, cardEndingBytes, cardEndsAt, type CardProof, MAX_VOID_CARDS } from '@kinvue/core/sync/card'
import { REQUEST_WINDOW_MS, ROUTES, STANDING, type StandingSent } from '@kinvue/core/sync/protocol'
import { CARD_USED, DEVICE, VIEWER, VIEWER_ENDED } from '@kinvue/core/sync/vectors'
import { cardKeyOf, createCardClient, makeCard } from '../../app/main/recovery-card'
import { signCard } from '../../app/main/envelope-seal'
import { newSecrets, publicKeys, random32 } from '../crypto'
import { type CaregiverClient, createCaregiverClient } from '../phone'
import { endedBy, endingSoon, MAX_STANDING_BYTES, newlyVoid } from '../relay-client'
import { createShareStore, type LiveShare } from '../shares'
import { deviceKeys, type Household, household, phone, sealAll } from './helpers'

/**
 * A recovery card and a phone (KV-332, T13, T14): what a phone takes from one, and the whole
 * way with the check-in device gone, over the real relay and with the desktop's own code.
 */

describe('what a card signed, checked by a phone', () => {
  const whose = { viewer: VIEWER.key, device: DEVICE.key, voidCards: [] }
  const { proof } = CARD_USED
  const over = cardEndsAt(proof.at)
  const ended = (card: unknown) => ({ status: 410, body: { status: 'ended', card } })
  const mailbox = (card: unknown) => ({ status: 200, body: { envelopes: [], card } })

  it('ends the share once its time has come, and not before, whoever says it has', async () => {
    expect(await endedBy(ended(proof), whose, over)).toBe('ended')
    expect(await endedBy(ended(proof), whose, over + CARD_WAIT_MS)).toBe('ended')
    // A phone behind the relay by as much as the relay lets one be.
    expect(await endedBy(ended(proof), whose, over - REQUEST_WINDOW_MS)).toBe('ended')
    expect(await endedBy(ended(proof), whose, over - REQUEST_WINDOW_MS - 1)).toBe('ended-unconfirmed')
    expect(await endedBy(ended(proof), whose, proof.at)).toBe('ended-unconfirmed')
  })

  it('says when it will, while it is in use', async () => {
    expect(await endingSoon(mailbox(proof), whose)).toEqual({ card: proof.card, endsAt: over })
    expect(await endingSoon(mailbox(undefined), whose)).toBeNull()
    expect(await endingSoon({ ...mailbox(proof), status: 500 }, whose)).toBeNull()
  })

  it.each<[string, unknown]>([
    ['nothing', undefined],
    ['no proof at all', 'proof'],
    ['a time moved, so as to be over sooner', { ...proof, at: proof.at - CARD_WAIT_MS }],
    ['a card the check-in device did not vouch for', { ...proof, card: DEVICE.key }],
    ['a vouch that is another of its signatures', { ...proof, vouch: VIEWER_ENDED.signature }],
    ['an ending that is not the card’s', { ...proof, ending: VIEWER_ENDED.signature }],
  ])('takes nothing from %s', async (_, given) => {
    expect(await endedBy(ended(given), whose, over)).toBe('ended-unconfirmed')
    expect(await endingSoon(mailbox(given), whose)).toBeNull()
  })

  it('takes nothing signed for another phone, or by another device’s card', async () => {
    for (const other of [{ ...whose, viewer: DEVICE.key }, { ...whose, device: VIEWER.key }]) {
      expect(await endedBy(ended(proof), other, over)).toBe('ended-unconfirmed')
      expect(await endingSoon(mailbox(proof), other)).toBeNull()
    }
  })
})

describe('a card the check-in device has signed as void (KV-336)', () => {
  const whose = { viewer: VIEWER.key, device: DEVICE.key, voidCards: [] }
  const { proof, voidCard } = CARD_USED
  const mailbox = (voidCards: unknown) => ({ status: 200, body: { envelopes: [], voidCards } })

  it('is one with the vector’s signature, once, and nothing it signed is taken again', async () => {
    expect(await newlyVoid(mailbox([voidCard, voidCard]), whose)).toEqual([proof.card])
    const knowing = { ...whose, voidCards: [proof.card] }
    expect(await newlyVoid(mailbox([voidCard]), knowing)).toEqual([])
    const ended = { status: 410, body: { status: 'ended', card: proof } }
    expect(await endedBy(ended, knowing, cardEndsAt(proof.at))).toBe('ended-unconfirmed')
    expect(await endingSoon({ status: 200, body: { envelopes: [], card: proof } }, knowing)).toBeNull()
    // The check-in device's own ending is no card's, and stands.
    const own = { status: 410, body: { status: 'ended', ending: VIEWER_ENDED.signature } }
    expect(await endedBy(own, knowing, 0)).toBe('ended')
  })

  it.each<[string, unknown]>([
    ['none', undefined],
    ['what is no list', voidCard],
    ['what is no card', [null, 'x', { card: voidCard.card }]],
    ['the device’s signature for the card', [{ ...voidCard, signature: proof.vouch }]],
    ['its signature for another', [{ ...voidCard, card: VIEWER.key }]],
  ])('is not one by %s, so a relay cannot void the card in the person’s hand', async (_, given) => {
    expect(await newlyVoid(mailbox(given), whose)).toEqual([])
  })

  it('is read among the newest, which a relay lists last', async () => {
    const others = Array.from({ length: MAX_VOID_CARDS }, () => ({ ...voidCard, card: VIEWER.key }))
    expect(await newlyVoid(mailbox([...others, voidCard]), whose)).toEqual([proof.card])
    expect(await newlyVoid(mailbox([voidCard, ...others]), whose)).toEqual([])
  })

  it('leaves room in a standing for as many as there can be, with a card in use (review of #345)', () => {
    // Cut short it would be no answer, to the one phone that asks for nothing else (KV-344).
    const fullest: StandingSent = {
      ...STANDING,
      card: { ...proof, at: Number.MAX_SAFE_INTEGER },
      voidCards: Array.from({ length: MAX_VOID_CARDS }, () => voidCard),
    }
    expect(JSON.stringify(fullest).length).toBeLessThanOrEqual(MAX_STANDING_BYTES)
  })

  it('is not one by another device’s word, or in an answer that is no mailbox', async () => {
    expect(await newlyVoid(mailbox([voidCard]), { ...whose, device: VIEWER.key })).toEqual([])
    expect(await newlyVoid({ ...mailbox([voidCard]), status: 500 }, whose)).toEqual([])
  })
})

describe('the whole way, over the relay', () => {
  const SHARE = '11111111-2222-4333-8444-555555555555'
  const RECORDS = ['one', 'two'].map((n) => JSON.stringify({ kind: 'test', n }))
  let home: Household
  let kept: ReturnType<typeof phone>
  let me: { key: string; receiveKey: string }
  let client: CaregiverClient

  const inHand = async (code: string) => {
    const card = await cardKeyOf(code)
    if (card === null) throw new Error('not a card')
    return createCardClient({ address: home.base, card, now: () => home.clock.at })
  }
  const card = async () => {
    const made = await makeCard(home.client, null)
    if (made.outcome !== 'made') throw new Error(made.outcome)
    return inHand(made.code)
  }
  const received = (added: number) => ({ kind: 'received', added, trouble: null, ack: 'done' })
  const inUse = (endsAt: number) => ({ kind: 'in-use', endsAt })
  const calledOff = { kind: 'called-off' }

  beforeEach(async () => {
    home = await household()
    kept = phone()
    const secrets = await newSecrets()
    const share: LiveShare = {
      id: SHARE,
      ended: false,
      name: 'Mum',
      pairedAt: null,
      address: home.base,
      device: home.keys,
      secrets,
      filesKey: await random32(),
      voidCards: [],
      countdown: null,
      lost: null,
    }
    me = await publicKeys(secrets)
    await createShareStore(kept.secrets).add(share)
    await home.relay.enrolViewer(me.key, me.receiveKey, home.clock.at)
    client = createCaregiverClient({ phone: kept, thisMachine: true, now: () => home.clock.at })
    const envelopes = await sealAll(home.sealer, me, RECORDS)
    await home.client.postEnvelopes(envelopes.map(({ stream, sealed }) => ({ viewer: me.key, stream, sealed })))
  })
  afterEach(() => home.close())

  it('warns the phone, then has it delete everything, with the check-in device never asked', async () => {
    const used = await card()
    // From here the check-in device is gone, and only the card and the relay are left.
    const endsAt = home.clock.at + CARD_WAIT_MS
    expect(await client.receive(SHARE)).toEqual(received(2))
    expect(await client.card(SHARE)).toBeNull()
    await used.use()
    expect(await client.receive(SHARE)).toEqual(received(0))
    expect(await client.card(SHARE)).toEqual(inUse(endsAt))
    expect(kept.files.kept.size).toBe(1)

    home.clock.at = endsAt - 1
    expect(await client.receive(SHARE)).toEqual(received(0))
    expect(await client.card(SHARE)).toEqual(inUse(endsAt))
    home.clock.at = endsAt
    expect(await client.receive(SHARE)).toEqual({ kind: 'ended' })
    // Ended, that is all that is said of it (KV-31).
    expect(await client.card(SHARE)).toBeNull()
    expect(kept.files.kept.size).toBe(0)
    expect(await client.shares()).toEqual([{ id: SHARE, ended: true, name: 'Mum', pairedAt: null }])

    // And the relay takes a new check-in device in its place.
    const next = await deviceKeys()
    const token = await home.relay.issueToken(endsAt)
    expect(await home.relay.redeem(token, next.keys, endsAt)).toBe('enrolled')
  })

  it('deletes it on a phone that was off for all of it', async () => {
    await client.receive(SHARE)
    await (await card()).use()
    home.clock.at += 30 * CARD_WAIT_MS
    expect(await client.receive(SHARE)).toEqual({ kind: 'ended' })
    expect(kept.files.kept.size).toBe(0)
  })

  const cancel = async () => {
    const standing = await home.relay.cardStanding(home.clock.at)
    expect(await home.client.cancelCard(standing)).toEqual({ outcome: 'cancelled' })
  }
  /** The app started again, over what it kept, and over a relay that `answers` in its place. */
  const again = (answers?: (path: string) => Response | null) =>
    createCaregiverClient({
      phone: kept,
      thisMachine: true,
      now: () => home.clock.at,
      fetch: async (input, init) =>
        answers?.(new URL(String(input)).pathname) ?? fetch(input, init),
    })
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })

  it('says it was called off once the check-in device cancels it, until the caregiver is told', async () => {
    const used = await card()
    await used.use()
    await client.receive(SHARE)
    expect(await client.card(SHARE)).toEqual(inUse(home.clock.at + CARD_WAIT_MS))
    await cancel()
    await client.receive(SHARE)
    expect(await client.card(SHARE)).toEqual(calledOff)
    // Not lost with the app, nor by the day it was to end.
    home.clock.at += CARD_WAIT_MS
    client = again()
    expect(await client.card(SHARE)).toEqual(calledOff)
    await client.receive(SHARE)
    expect(await client.card(SHARE)).toEqual(calledOff)
    await client.toldCalledOff(SHARE)
    expect(await client.card(SHARE)).toBeNull()
    await client.receive(SHARE)
    expect(await client.card(SHARE)).toBeNull()
    expect(kept.files.kept.size).toBe(1)
  })

  it('says when a later card ends it, in place of an earlier one called off and not yet said', async () => {
    await (await card()).use()
    await client.receive(SHARE)
    await cancel()
    home.clock.at += 1000
    await (await card()).use()
    const endsAt = home.clock.at + CARD_WAIT_MS
    await client.receive(SHARE)
    expect(await client.card(SHARE)).toEqual(inUse(endsAt))
    await cancel()
    await client.receive(SHARE)
    expect(await client.card(SHARE)).toEqual(calledOff)
  })

  it('hears of a void card while its check-ins do not open, and keeps them from it after', async () => {
    const used = await card()
    await used.use()
    const proof = await home.relay.cardProofOf(me.key)
    // Never asked for its mailbox since, only for what the relay takes it for.
    kept.files.kept.set(`check-ins-${SHARE}`, '{}')
    await cancel()
    await expect(client.receive(SHARE)).rejects.toThrow()
    home.clock.at += 2 * CARD_WAIT_MS
    const lying = again(() => json(410, { status: 'ended', card: proof }))
    expect(await lying.receive(SHARE)).toEqual({ kind: 'ended-unconfirmed' })
    expect(kept.files.kept.size).toBe(1)
  })

  it('says nothing was called off to a phone that was never told it would end', async () => {
    const used = await card()
    await used.use()
    await cancel()
    expect(await client.receive(SHARE)).toEqual(received(2))
    expect(await client.card(SHARE)).toBeNull()
  })

  it('goes on saying when it ends if the relay only stops saying so', async () => {
    const used = await card()
    const endsAt = home.clock.at + CARD_WAIT_MS
    await used.use()
    await client.receive(SHARE)
    const silent = again((path) => (path === ROUTES.envelopes ? json(200, { envelopes: [] }) : null))
    expect(await silent.receive(SHARE)).toEqual(received(0))
    expect(await silent.card(SHARE)).toEqual(inUse(endsAt))
    await silent.toldCalledOff(SHARE)
    expect(await silent.card(SHARE)).toEqual(inUse(endsAt))
    // The day has come and it has not ended. Nothing signed says why, so it is not dropped, which
    // would read as called off (KV-344).
    home.clock.at = endsAt
    expect(await silent.receive(SHARE)).toEqual(received(0))
    expect(await silent.card(SHARE)).toEqual(inUse(endsAt))
  })

  it('hears of a card first used while its check-ins do not open (KV-344)', async () => {
    await client.receive(SHARE)
    kept.files.kept.set(`check-ins-${SHARE}`, '{}')
    await (await card()).use()
    await expect(client.receive(SHARE)).rejects.toThrow()
    expect(await client.card(SHARE)).toEqual(inUse(home.clock.at + CARD_WAIT_MS))
  })

  it('says it with no relay, and when the check-ins do not open (KV-344)', async () => {
    await (await card()).use()
    const endsAt = home.clock.at + CARD_WAIT_MS
    await client.receive(SHARE)
    kept.files.kept.set(`check-ins-${SHARE}`, '{}')
    const alone = createCaregiverClient({
      phone: kept,
      thisMachine: true,
      now: () => home.clock.at,
      fetch: () => Promise.reject(new TypeError('no network')),
    })
    await expect(alone.read(SHARE)).rejects.toThrow()
    expect(await alone.card(SHARE)).toEqual(inUse(endsAt))
  })

  it('keeps everything from a relay that kept a cancelled card’s signatures', async () => {
    const used = await card()
    await used.use()
    const proof = await home.relay.cardProofOf(me.key)
    await cancel()
    await client.receive(SHARE)
    home.clock.at += 2 * CARD_WAIT_MS
    const lying = again(() => json(410, { status: 'ended', card: proof }))
    expect(await lying.receive(SHARE)).toEqual({ kind: 'ended-unconfirmed' })
    expect(kept.files.kept.size).toBe(1)
    // Nor when the check-ins do not open, which is read before the relay is asked.
    kept.files.kept.set(`check-ins-${SHARE}`, '{}')
    expect(await lying.receive(SHARE)).toEqual({ kind: 'ended-unconfirmed' })
    expect(kept.files.kept.size).toBe(1)
  })

  it('takes nothing from a replaced card, and everything from the one in its place', async () => {
    const old = await makeCard(home.client, null)
    if (old.outcome !== 'made') throw new Error(old.outcome)
    const oldKey = await cardKeyOf(old.code)
    if (oldKey === null) throw new Error('not a card')
    const vouch = await signCard(home.secrets, oldKey.key)
    const next = await makeCard(home.client, oldKey.key)
    if (next.outcome !== 'made') throw new Error(next.outcome)
    await client.receive(SHARE)
    // Whoever has the old card and the relay signs any time they like.
    const at = home.clock.at - CARD_WAIT_MS
    const ending = await oldKey.sign(cardEndingBytes(me.key, at))
    const lying = again(() => json(410, { status: 'ended', card: { card: oldKey.key, vouch, at, ending } }))
    expect(await lying.receive(SHARE)).toEqual({ kind: 'ended-unconfirmed' })
    expect(kept.files.kept.size).toBe(1)

    await (await inHand(next.code)).use()
    home.clock.at += CARD_WAIT_MS
    expect(await client.receive(SHARE)).toEqual({ kind: 'ended' })
    expect(kept.files.kept.size).toBe(0)
  })

  it('works for someone paired after the card was made, whose phone was never told of it', async () => {
    const used = await card()
    await home.relay.revoke(me.key, home.clock.at)
    const secrets = await newSecrets()
    const ben = await publicKeys(secrets)
    await home.relay.enrolViewer(ben.key, ben.receiveKey, home.clock.at)
    await used.use()
    const proof = (await home.relay.cardProofOf(ben.key)) as CardProof
    const answer = { status: 410, body: { status: 'ended', card: proof } }
    const whose = { viewer: ben.key, device: home.keys.key, voidCards: [] }
    expect(await endedBy(answer, whose, cardEndsAt(proof.at))).toBe('ended')
  })
})
