import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CARD_WAIT_MS, cardBytes, cardEndingBytes, readCard } from '@kinvue/core/sync/card'
import { REFUSED, REQUEST_WINDOW_MS, ROUTES } from '@kinvue/core/sync/protocol'
import { CARD_USED, DEVICE, VIEWER } from '@kinvue/core/sync/vectors'
import { signedBy } from '../../relay/keys'
import { createRelayServer } from '../../relay/server'
import { createRelayStore, type RelayStore } from '../../relay/store'
import { listening } from '../../relay/tests/helpers'
import { type DeviceSecrets, publicKeys, signCard, signEnding, signRequest, signVoidCard } from '../main/envelope-seal'
import { cardKeyOf, cardStandingOf, createCardClient, makeCard } from '../main/recovery-card'
import { createRelayClient, createRelayTransport, type RelayClient } from '../main/relay-client'

/** The recovery card on a computer (KV-332): against the vector, and against the real relay. */

const { shown, proof } = CARD_USED
const fresh = (): DeviceSecrets => ({
  signSeed: new Uint8Array(randomBytes(32)),
  receiveSecret: new Uint8Array(randomBytes(32)),
})

describe('a card’s code, typed', () => {
  it('is the vector’s key, and signs what the vector’s card did', async () => {
    const card = await cardKeyOf(shown.toLowerCase())
    expect(card?.key).toBe(proof.card)
    expect(await card?.sign(cardEndingBytes(VIEWER.key, proof.at))).toBe(proof.ending)
    expect(await card?.sign(CARD_USED.useLines.join('\n'))).toBe(CARD_USED.useSignature)
  })

  it('is no card’s with a character changed or two swapped, for the check catches it', async () => {
    expect(await cardKeyOf(shown.replace('4', '5'))).toBeNull()
    expect(await cardKeyOf(shown.replace('23', '32'))).toBeNull()
    expect(await cardKeyOf('not a card')).toBeNull()
  })

  it('is vouched for by the check-in device, to the vector’s signature', async () => {
    const secrets = {
      signSeed: Buffer.from(DEVICE.signSeed, 'hex'),
      receiveSecret: Buffer.from(DEVICE.receiveSecret, 'hex'),
    }
    expect(await signCard(secrets, proof.card)).toBe(proof.vouch)
    await expect(signCard(secrets, 'card')).rejects.toThrow('not a key')
    expect(await signVoidCard(secrets, proof.card)).toBe(CARD_USED.voidCard.signature)
    await expect(signVoidCard(secrets, 'card')).rejects.toThrow('not a key')
  })
})

describe('against the relay', () => {
  let dir: string
  let store: RelayStore
  let server: Server
  let address: string
  let clock: number
  let device: RelayClient
  let secrets: DeviceSecrets
  let ana: { key: string; receiveKey: string }
  /** Run before a request goes, by its route: a throw is an answer that never came. */
  let before: (route: string) => Promise<void> | void
  /** What comes back in place of the relay's answer, to a request it did take. */
  let instead: (() => Response | Promise<never>) | null

  const asked: typeof fetch = async (input, init) => {
    await before(`${init?.method ?? ''} ${new URL(String(input)).pathname}`)
    const answer = await fetch(input, init)
    return instead === null ? answer : instead()
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kinvue-card-'))
    store = createRelayStore(join(dir, 'relay.json'))
    clock = Date.now()
    before = () => undefined
    instead = null
    server = createRelayServer({ store, now: () => clock })
    address = await listening(server)
    secrets = fresh()
    device = createRelayClient(
      createRelayTransport({
        address,
        signer: {
          keys: () => publicKeys(secrets),
          sign: (request) => signRequest(secrets, request),
          signEnding: (viewer) => signEnding(secrets, viewer),
          signCard: (card) => signCard(secrets, card),
          signVoidCard: (card) => signVoidCard(secrets, card),
        },
        now: () => clock,
        fetch: asked,
      }),
    )
    await device.enrol(await store.issueToken(clock))
    ana = await publicKeys(fresh())
    await store.enrolViewer(ana.key, ana.receiveKey, clock)
  })
  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve))
    await rm(dir, { recursive: true, force: true })
  })

  /** The card the relay has, as a screen would have shown it before another is made. */
  const there = async () => (await store.cardStanding(clock)).card
  const made = async (): Promise<string> => {
    const card = await makeCard(device, await there())
    if (card.outcome !== 'made') throw new Error(card.outcome)
    return card.code
  }
  const inHand = async (code: string, now = () => clock) => {
    const card = await cardKeyOf(code)
    if (card === null) throw new Error('not a card')
    return createCardClient({ address, card, now, fetch: asked })
  }

  it('makes one a fresh time each, whose key the relay has and whose code it does not', async () => {
    const code = await made()
    expect(readCard(code)).not.toBeNull()
    const card = await cardKeyOf(code)
    const standing = cardStandingOf(await device.card())
    expect(standing?.card).toBe(card?.key)
    expect(JSON.stringify(standing)).not.toContain(readCard(code)?.random)
    expect(await made()).not.toBe(code)
  })

  it.each<[string, () => Response | Promise<never>]>([
    ['never came', () => Promise.reject(new TypeError('network'))],
    ['was a proxy’s, that lost the relay’s', () => new Response(null, { status: 502 })],
  ])('gives the code of the card the relay took when its answer %s, once asked again', async (_, lost) => {
    const first = await made()
    instead = lost
    const card = await makeCard(device, await there())
    if (card.outcome !== 'unreachable') throw new Error(card.outcome)
    // The relay took it: the card before is void, and this one's code is not shown yet.
    expect(await store.roleOf((await cardKeyOf(first))?.key ?? '')).toBeNull()
    const taken = (await store.cardStanding(clock)).card
    expect(taken).not.toBeNull()
    const still = await card.again()
    expect(still.outcome).toBe('unreachable')
    instead = null
    const again = await card.again()
    if (again.outcome !== 'made') throw new Error(again.outcome)
    expect((await cardKeyOf(again.code))?.key).toBe(taken)
    expect((await store.cardStanding(clock)).card).toBe(taken)
  })

  it.each([true, false])(
    'voids no later card when an old ask is sent again (the relay had taken it: %s)',
    async (taken) => {
      const first = await there()
      const fail = () => {
        throw new TypeError('network')
      }
      if (taken) instead = fail
      else before = fail
      const lost = await makeCard(device, first)
      if (lost.outcome !== 'unreachable') throw new Error(lost.outcome)
      expect((await there()) !== first).toBe(taken)
      instead = null
      before = () => undefined
      const printed = await made()
      expect(await lost.again()).toMatchObject({ outcome: 'changed' })
      expect(await (await inHand(printed)).standing()).toMatchObject({ outcome: 'standing' })
    },
  )

  it('shows who has access, and changes nothing by it', async () => {
    const card = await inHand(await made())
    const answer = await card.standing()
    expect(answer).toMatchObject({
      outcome: 'standing',
      standing: { use: null, viewers: [{ viewer: ana.key, enrolledAt: clock, fetchedAt: null }] },
    })
    expect(cardStandingOf(await device.card())?.use).toBeNull()
  })

  it('ends every share, with what each phone checks, once its 72 hours are over', async () => {
    const card = await inHand(await made())
    const used = await card.use()
    const use = { at: clock, endsAt: clock + CARD_WAIT_MS }
    expect(used).toMatchObject({ outcome: 'standing', standing: { use } })
    // Asked again it is the same use, however much later, and nothing more is signed.
    clock += 60_000
    before = (route) => expect(route).not.toBe(`POST ${ROUTES.cardUse}`)
    expect(await card.use()).toMatchObject({ outcome: 'standing', standing: { use } })
    clock = use.endsAt
    expect(await card.standing()).toMatchObject({ outcome: 'standing', standing: { use, viewers: [] } })
    expect(await device.enrolled()).toBe(false)
    expect(await device.card()).toEqual({ status: 410, body: { error: REFUSED.retired } })
    const given = await store.cardProofOf(ana.key)
    if (given === null) throw new Error('nothing signed')
    const { key } = await publicKeys(secrets)
    expect(signedBy(key, cardBytes(given.card), given.vouch)).toBe(true)
    expect(signedBy(given.card, cardEndingBytes(ana.key, use.at), given.ending)).toBe(true)
  })

  it('signs again for someone let in while it was signing', async () => {
    const card = await inHand(await made())
    const ben = await publicKeys(fresh())
    let once = true
    before = async (route) => {
      if (route !== `POST ${ROUTES.cardUse}` || !once) return
      once = false
      await store.enrolViewer(ben.key, ben.receiveKey, clock)
    }
    expect(await card.use()).toMatchObject({ outcome: 'standing', standing: { use: { at: clock } } })
    expect(await store.cardProofOf(ben.key)).not.toBeNull()
  })

  it('is cancelled by the check-in device, and is then not known', async () => {
    const card = await inHand(await made())
    await card.use()
    expect(await makeCard(device, await there())).toMatchObject({ outcome: 'in-use' })
    expect((await device.openPairing())?.status).toBe(409)
    const inUse = await store.cardStanding(clock)
    expect(await device.cancelCard(inUse)).toEqual({ outcome: 'cancelled' })
    // Again, for an answer that was lost, and then with nothing to cancel.
    expect(await device.cancelCard(inUse)).toEqual({ outcome: 'not-used' })
    expect(await device.cancelCard(await store.cardStanding(clock))).toEqual({ outcome: 'not-used' })
    expect(await card.standing()).toEqual({ outcome: 'not-known' })
    expect(await card.use()).toEqual({ outcome: 'not-known' })
    expect((await device.openPairing())?.status).toBe(201)
  })

  it('is made void only on its own word that it was used, never the relay’s (review of #339)', async () => {
    const card = await inHand(await made())
    const unused = await store.cardStanding(clock)
    const said = { at: clock, endsAt: clock + CARD_WAIT_MS }
    const asked: string[] = []
    before = (route) => void asked.push(route)
    const other = CARD_USED.useSignature
    // What the device writes first is written in the same order, and by the same proof (KV-352).
    const written = (): Promise<void> => Promise.resolve(void asked.push('written'))
    for (const signature of [null, other, 'x', await signVoidCard(secrets, unused.card ?? '')]) {
      const standing = { ...unused, use: { ...said, signature } }
      expect(await device.cancelCard(standing, written)).toEqual({ outcome: 'unproven' })
    }
    // Used, and said to have been at another time.
    await card.use()
    const { use, ...rest } = await store.cardStanding(clock)
    if (use === null) throw new Error('not in use')
    const later = { ...rest, use: { ...use, at: use.at + 1 } }
    expect(await device.cancelCard(later)).toEqual({ outcome: 'unproven' })
    expect(asked.filter((route) => route.startsWith('DELETE'))).toEqual([])
    expect(asked).not.toContain('written')
    expect(await device.cancelCard({ ...rest, use }, written)).toEqual({ outcome: 'cancelled' })
    expect(asked.slice(-2)).toEqual(['written', expect.stringMatching(/^DELETE/)])
  })

  it('says how a cancel came out', async () => {
    const first = await inHand(await made())
    await first.use()
    const old = await store.cardStanding(clock)
    await device.cancelCard(old)
    const second = await inHand(await made())
    await second.use()
    expect(await device.cancelCard(old)).toMatchObject({ outcome: 'changed' })
    const now = await store.cardStanding(clock)
    before = () => {
      throw new TypeError('network')
    }
    expect(await device.cancelCard(now)).toEqual({ outcome: 'unreachable' })
    before = () => undefined
    clock += CARD_WAIT_MS
    expect(await device.cancelCard(now)).toEqual({ outcome: 'refused', status: 410 })
  })

  it('says what else stood in the way, and gives no code for a card the relay may not have', async () => {
    const code = await made()
    const wrongClock = await inHand(code, () => clock + REQUEST_WINDOW_MS + 60_000)
    expect(await wrongClock.use()).toEqual({ outcome: 'clock' })
    before = () => {
      throw new TypeError('network')
    }
    expect(await (await inHand(code)).use()).toEqual({ outcome: 'unreachable' })
    expect(await makeCard(device, await there())).toMatchObject({ outcome: 'unreachable' })
    before = () => undefined
    expect(await makeCard(createRelayClient(createRelayTransport({
      address,
      signer: {
        keys: () => publicKeys(secrets),
        sign: (request) => signRequest(secrets, request),
        signEnding: (viewer) => signEnding(secrets, viewer),
        signCard: (card) => signCard(fresh(), card),
        signVoidCard: (card) => signVoidCard(secrets, card),
      },
      now: () => clock,
    })), await there())).toMatchObject({ outcome: 'refused', status: 422 })
  })

  it('takes an answer that is no standing for none', async () => {
    expect(cardStandingOf(null)).toBeNull()
    expect(cardStandingOf({ status: 200, body: { card: 'x' } })).toBeNull()
    expect(cardStandingOf({ status: 500, body: { card: null, use: null, viewers: [] } })).toBeNull()
  })
})
