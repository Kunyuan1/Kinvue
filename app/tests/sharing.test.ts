import { writeFileSync } from 'node:fs'
import { generateKeyPairSync, sign } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { REFUSED, type Keys } from '@kinvue/core/sync/protocol'
import { shareSetStart } from '@kinvue/core/share'
import { cardUseBytes, type CardStanding } from '@kinvue/core/sync/card'
import type { SessionRecord } from '@kinvue/core/session/types'
import { session } from '../../core/tests/helpers'
import { dayOf, momentOf } from '../shared/sharing'
import type { CardShown } from '../main/card-page'
import type { TrustCipher } from '../main/cipher'
import { createDeviceKeyStore } from '../main/device-keys'
import type { DevicePairing, PairingState } from '../main/device-pairing'
import { type Consent, createViewerStore, sharingWith, type ViewerStore } from '../main/device-viewers'
import { createOutboxStore } from '../main/outbox'
import { createRelayAddressStore } from '../main/relay-address'
import { type CancelledCard, enrolledBy, type Enrolment, type RelayAnswer, type RelayClient } from '../main/relay-client'
import { notConfirmed, type Answer, type Confirm, type Confirmation } from '../main/confirmation'
import { closedWords } from '../main/device-pairing'
import { createAccessShownStore } from '../main/access-shown'
import { TOO_MANY_WAITING } from '../main/call-queue'
import { UNFINISHED_MS } from '../main/recovery-card'
import { fillOnce } from '../main/outbox-fill'
import { createStartAgain } from '../main/set-aside'
import { createSharing, MOST_CALLS_WAITING, WRITE_FIRST_MS } from '../main/sharing'

/**
 * The check-in device's sharing, joined up (KV-290): the real keys, viewer and address
 * stores, with a stand-in for the operating system's cipher, and stand-ins for the relay
 * client and the pairing, whose answers each test scripts.
 */

function cipher(state: { holds?: boolean; landed?: boolean; reachable?: boolean; key?: string } = {}) {
  /** `key`: which key the operating system holds, so a file sealed under another will not open. */
  const s = { holds: true, landed: true, reachable: true, key: '', ...state }
  const c: TrustCipher & { s: typeof s } = {
    s,
    get holdsKey() {
      return s.holds
    },
    get encrypts() {
      return s.holds && s.landed
    },
    available: async () => s.reachable,
    lockedLooksLikeForeign: false,
    seal: async (text) => Buffer.from(`v11:${s.key}${text}`).toString('base64'),
    open: async (sealed) => {
      const text = Buffer.from(sealed, 'base64').toString().replace(/^v11:/, '')
      if (!text.startsWith(s.key)) throw new Error('not this key')
      return text.slice(s.key.length)
    },
    keyed: (sealed) => Buffer.from(sealed, 'base64').toString().startsWith('v11:'),
  }
  return c
}

const keyOf = (n: number): string => Buffer.alloc(32, n).toString('base64url')
const phone = (n: number): Keys => ({ key: keyOf(2 * n), receiveKey: keyOf(2 * n + 1) })

const PERSON = '4f1c2a7e-9b3d-4e5f-8a6b-1c2d3e4f5a6b'
const SECOND = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d'
const RELAY = 'https://relay.example'
const NOW = Date.UTC(2026, 11, 27, 12)
/** The viewer store's question, answered yes, for a viewer kept directly. */
const YES = (): Promise<Consent> => Promise.resolve({ from: null })

/** The relay, as each test scripts it. */
function relay() {
  const r = {
    enrolled: false as boolean | null,
    enrolment: { outcome: 'enrolled' } as Enrolment,
    /** The viewers it holds, by signing key; null for no answer. */
    holds: [] as string[] | null,
    /** When it recorded each viewer fetching, by signing key; none unless given (KV-311). */
    fetches: {} as Record<string, unknown>,
    deliveriesAsked: 0,
    connected: [] as string[],
    /** The client the pairing was given. */
    pairedWith: null as RelayClient | null,
    /** Who each client was made for, and what each asked of the relay (KV-311). */
    askers: [] as string[],
    asks: [] as string[],
    /** Held until this settles, as a slow relay would be; null to answer at once. */
    slow: null as Promise<void> | null,
    /** A recovery card ended every share: deliveries and the card are answered so (KV-342). */
    over: false,
    /**
     * How DELETE /v1/viewers/:key is answered (KV-300): 'ended' takes the viewer out of
     * `holds` and answers 204, as the relay does; a status answers that, null not at all.
     */
    ends: 'ended' as 'ended' | number | null,
    /** The keys it was asked to end, in order. */
    ended: [] as string[],
    /** How GET /v1/card is answered, and what a card sent, or a cancel, comes to (KV-340). */
    card: { status: 200, body: { card: null, use: null, viewers: [] } } as RelayAnswer | null,
    takesCard: { status: 204, body: null } as RelayAnswer | null,
    cancels: { outcome: 'cancelled' } as CancelledCard,
    /** The cards it was sent, and the standing each cancel was asked of, in order. */
    cardsSent: [] as Array<{ key: string; replaces: string | null }>,
    cancelled: [] as CardStanding[],
    /** Run as each end is asked, before it is answered. */
    onEnd: (): void => undefined,
    /** Run as a card is asked to be made or cancelled, before it is answered. */
    onCard: (): void => undefined,
  }
  /** As the relay answers GET /v1/deliveries: the device unknown, no answer, or its viewers. */
  const deliveries = async (): Promise<RelayAnswer | null> => {
    r.deliveriesAsked += 1
    if (r.slow !== null) await r.slow
    if (r.over) return Promise.resolve({ status: 410, body: { error: REFUSED.retired } })
    if (r.enrolled === false) {
      return Promise.resolve({ status: 401, body: { error: REFUSED.notEnrolled } })
    }
    if (r.enrolled === null || r.holds === null) return Promise.resolve(null)
    return Promise.resolve({ status: 200, body: { viewers: r.holds.map((viewer) => ({ viewer, fetchedAt: r.fetches[viewer] ?? [] })) } })
  }
  const client = (address: string, asker = 'page'): RelayClient => ({
    address,
    keys: () => Promise.resolve(phone(50)),
    // As the real client reads it: from GET /v1/deliveries, so it counts as a read.
    enrolled: async () => enrolledBy(await deliveries()),
    enrol: () => {
      r.asks.push(`${asker} enrol`)
      if (r.enrolment.outcome === 'enrolled') {
        r.enrolled = true
        r.over = false
      }
      return Promise.resolve(r.enrolment)
    },
    deliveries: () => {
      r.asks.push(`${asker} deliveries`)
      return deliveries()
    },
    openPairing: () => Promise.reject(new Error('the stand-in pairing does this')),
    pairing: () => Promise.reject(new Error('the stand-in pairing does this')),
    addPairingValue: () => Promise.reject(new Error('the stand-in pairing does this')),
    confirmPairing: () => Promise.reject(new Error('the stand-in pairing does this')),
    closePairing: () => Promise.reject(new Error('the stand-in pairing does this')),
    postEnvelopes: () => Promise.reject(new Error('sharing does not post')),
    putBack: () => Promise.reject(new Error('the outbox does this')),
    setCard: (key, replaces) => {
      r.asks.push(`${asker} setCard`)
      r.cardsSent.push({ key, replaces })
      r.onCard()
      return Promise.resolve(r.takesCard)
    },
    dropCard: () => Promise.reject(new Error('the outbox does this')),
    card: async () => {
      r.asks.push(`${asker} card`)
      if (r.slow !== null) await r.slow
      return r.card
    },
    cancelCard: async (standing, asking) => {
      // As the real one does: told once the card's signature shows its use, and before it asks.
      if (r.cancels.outcome !== 'unproven') await asking?.()
      r.asks.push(`${asker} cancelCard`)
      r.cancelled.push(standing)
      r.onCard()
      return r.cancels
    },
    endViewer: (key) => {
      r.asks.push(`${asker} end`)
      r.ended.push(key)
      r.onEnd()
      if (r.ends === null) return Promise.resolve(null)
      if (r.ends !== 'ended') return Promise.resolve({ status: r.ends, body: null })
      const held = r.holds?.includes(key) === true
      if (held) r.holds = r.holds?.filter((k) => k !== key) ?? null
      return Promise.resolve({ status: held ? 204 : 404, body: null })
    },
  })
  return { r, client }
}

/** A pairing whose next states each test sets. */
function pairing() {
  const open: PairingState = { step: 'waiting', pairing: 'p-1', expiresAt: 1 }
  const code: PairingState = { step: 'code', pairing: 'p-1', expiresAt: 1, code: '123 456' }
  const p = {
    state: { step: 'none' } as PairingState,
    viewer: phone(1),
    /** What `poll`, `confirm` and `close` come to. */
    polled: code as PairingState,
    confirmed: { step: 'confirmed', viewer: phone(1) } as PairingState,
    closed: { step: 'closed', reason: 'cancelled', words: 'Closed.' } as PairingState,
    confirms: 0,
    polls: 0,
    /** Why it was closed, each time. */
    closedBy: [] as string[],
    /** Held until this settles, as a poll of a slow relay would be; null to answer at once. */
    slow: null as Promise<void> | null,
    /** What `open` throws, as the pairing refuses a second one; null to open. */
    openRefuses: null as string | null,
    /** Called as the confirmation is sent, to see what is kept at that moment. */
    onConfirm: (): void => undefined,
  }
  const pair: DevicePairing = {
    state: () => p.state,
    viewer: () => (p.state.step === 'code' ? p.viewer : null),
    open: () =>
      p.openRefuses === null ? Promise.resolve((p.state = open)) : Promise.reject(new Error(p.openRefuses)),
    poll: async () => {
      p.polls += 1
      if (p.slow !== null) await p.slow
      return (p.state = p.polled)
    },
    confirm: () => {
      p.confirms += 1
      p.onConfirm()
      return Promise.resolve((p.state = p.confirmed))
    },
    close: (reason) => {
      p.closedBy.push(reason)
      return Promise.resolve((p.state = p.closed))
    },
  }
  return { p, pair }
}

const dirs: string[] = []
/** Each list made, for what it is still writing: a card's record is waited for by nothing (KV-352). */
const lists: ViewerStore[] = []
async function setUp(
  options: {
    os?: ReturnType<typeof cipher>
    people?: string[] | (() => Promise<never>)
    /** The people's names, by id; anyone not here is unnamed. */
    names?: Record<string, string>
    /** A person's check-ins, for the day a viewer's history would begin: none unless given. */
    sessions?: (personId: string) => Promise<readonly SessionRecord[]>
    /** Another sharing's folder, to open what it kept: a new one unless given. */
    dir?: string
  } = {},
) {
  const dir = options.dir ?? (await mkdtemp(join(tmpdir(), 'kinvue-sharing-')))
  if (options.dir === undefined) dirs.push(dir)
  const os = options.os ?? cipher()
  const people = options.people ?? [PERSON]
  const counted = { people: 0 }
  const names = options.names ?? { [PERSON]: 'Pat', [SECOND]: 'Sam' }
  const peopleNow = (): Promise<Array<{ id: string; name: string | null }>> => {
    counted.people += 1
    return typeof people === 'function'
      ? people()
      : Promise.resolve(people.map((id) => ({ id, name: names[id] ?? null })))
  }
  const paths = {
    keys: join(dir, 'device-keys.json'),
    viewers: join(dir, 'viewers.json'),
    relay: join(dir, 'relay.json'),
    outbox: join(dir, 'outbox.json'),
    shown: join(dir, 'access-shown.json'),
  }
  const keys = createDeviceKeyStore(paths.keys, os)
  const viewers = createViewerStore(paths.viewers, os, {
    isPerson: async (id) => (await peopleNow()).some((p) => p.id === id),
  })
  lists.push(viewers)
  const address = createRelayAddressStore(paths.relay, os)
  const outbox = createOutboxStore(paths.outbox, os)
  const again = createStartAgain(dir)
  const { r, client } = relay()
  const { p, pair } = pairing()
  const clock = { at: NOW }
  const made = createSharing({
    keys,
    viewers,
    relay: address,
    outbox,
    again,
    shown: createAccessShownStore(paths.shown, os),
    people: peopleNow,
    sessions: options.sessions ?? (() => Promise.resolve([])),
    connect: (to, _signer, asker) => {
      r.connected.push(to)
      r.askers.push(asker)
      return client(to, asker)
    },
    pair: (c) => {
      r.pairedWith = c
      return pair
    },
    now: () => clock.at,
  })
  // KV-296. What the dialog main draws was asked, and how the person answers: yes, unless a
  // test says otherwise. A test can still pass a `confirm` of its own.
  const asked: Confirmation[] = []
  const answer = { says: 'yes' as Answer, onAsk: (): void => undefined }
  const confirm: Confirm = (c) => {
    asked.push(c)
    answer.onAsk()
    return Promise.resolve(answer.says)
  }
  // KV-340. The window main draws a card in: the cards it was given, whether it could
  // open and draw, and each time it was told there was none: whether the one before works.
  const window = {
    shown: [] as CardShown[],
    dropped: [] as boolean[],
    opens: true,
    printing: false,
    draws: true,
  }
  const sharing = {
    ...made,
    setRelay: (typed: unknown, c: Confirm = confirm) => made.setRelay(typed, c),
    approve: (approval: unknown, c: Confirm = confirm) => made.approve(approval, c),
    remove: (asked: unknown, c: Confirm = confirm) => made.remove(asked, c),
    forget: (asked: unknown, c: Confirm = confirm) => made.forget(asked, c),
    makeCard: (c: Confirm = confirm) =>
      made.makeCard(c, () => {
        r.asks.push('open')
        if (window.printing) return Promise.resolve('printing')
        return Promise.resolve(
          window.opens
            ? {
                show: (card) => {
                  window.shown.push(card)
                  return Promise.resolve(window.draws)
                },
                drop: (beforeWorks) => void window.dropped.push(beforeWorks),
              }
            : null,
        )
      }),
    cancelCard: (c: Confirm = confirm) => made.cancelCard(c),
    clearEnded: (c: Confirm = confirm) => made.clearEnded(c),
    startAgain: (c: Confirm = confirm) => made.startAgain(c),
  }
  return { window, sharing, keys, viewers, address, outbox, again, dir, r, p, paths, os, counted, asked, answer, clock }
}
afterEach(async () => {
  // In the list's own queue: done once every write before it is.
  await Promise.all(lists.splice(0).map((l) => l.disagreed.clear().catch(() => undefined)))
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })))
})

const exists = (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    () => false,
  )

/** Set up as far as enrolled: the relay kept, the keys made, the relay knowing this device. */
async function enrolled(options: Parameters<typeof setUp>[0] = {}) {
  const t = await setUp(options)
  t.r.enrolled = true
  expect(await t.sharing.setRelay(RELAY)).toEqual({
    ok: true,
    status: { step: 'ready', address: RELAY },
  })
  return t
}

describe('the relay the outbox posts to (KV-304)', () => {
  const addressOf = (c: RelayClient | 'later' | null): string | null =>
    c === null || c === 'later' ? c : c.address

  it('is the client for the address kept, once there are keys and an address', async () => {
    const t = await enrolled()
    expect(addressOf(await t.sharing.relayToSend())).toBe(RELAY)
  })

  it('is later, not none, while the address and keys are kept but cannot be read yet (review of #305)', async () => {
    const t = await enrolled()
    const os = cipher({ reachable: false })
    const u = await setUp({ os, dir: dirname(t.paths.keys) })
    expect(await u.sharing.relayToSend()).toBe('later')
    os.s.reachable = true
    expect(addressOf(await u.sharing.relayToSend())).toBe(RELAY)
  })

  it('is none before a relay is kept, or with no keys', async () => {
    const t = await setUp()
    expect(await t.sharing.relayToSend()).toBeNull()
  })

  it('goes on for viewers already approved when a second person is added', async () => {
    const people = [PERSON]
    const t = await enrolled({ people })
    people.push(SECOND)
    expect(await t.sharing.status()).toMatchObject({ step: 'not-offered', why: 'more-than-one' })
    expect(addressOf(await t.sharing.relayToSend())).toBe(RELAY)
  })

  it('goes on when the history will not open', async () => {
    let opens = true
    const people = (() =>
      opens
        ? Promise.resolve([{ id: PERSON, name: 'Pat' }])
        : Promise.reject(new Error('not this key'))) as unknown as () => Promise<never>
    const t = await enrolled({ people })
    opens = false
    expect(addressOf(await t.sharing.relayToSend())).toBe(RELAY)
  })
})

describe('when each viewer’s phone fetched check-ins (KV-311, T1)', () => {
  /** Ana and Ben, confirmed, and held at the relay. */
  async function withTwo(options: Parameters<typeof setUp>[0] = {}) {
    const t = await enrolled(options)
    const ids: string[] = []
    for (const [n, name] of [[1, 'Ana'], [2, 'Ben']] as const) {
      const added = await t.viewers.add({ personId: PERSON, viewer: phone(n), name, painNote: false }, YES)
      if (!added.ok) throw new Error('not added')
      ids.push((await t.viewers.confirm(added.viewer.shareId)).shareId)
    }
    t.r.holds = [phone(1).key, phone(2).key]
    return { ...t, ana: ids[0] as string, ben: ids[1] as string }
  }

  it('gives each viewer their own times, as the relay has them, and never a key', async () => {
    const t = await withTwo()
    t.r.fetches = { [phone(1).key]: [NOW - 5000, NOW - 1000] }
    const now = await t.sharing.fetched()
    expect(now).toEqual({
      known: true,
      readAt: NOW,
      viewers: [
        { shareId: t.ana, times: [NOW - 5000, NOW - 1000], mayBeCut: false },
        { shareId: t.ben, times: [], mayBeCut: false },
      ],
    })
    expect(JSON.stringify(now)).not.toContain(phone(1).key)
  })

  it('says a list as long as the relay keeps may have been cut', async () => {
    const t = await withTwo()
    t.r.fetches = { [phone(1).key]: Array.from({ length: 256 }, (_, i) => NOW - i) }
    expect(await t.sharing.fetched()).toMatchObject({ viewers: [{ mayBeCut: true }, { mayBeCut: false }] })
  })

  it('says not known for a viewer the relay does not list, never that they fetched nothing', async () => {
    const t = await withTwo()
    t.r.holds = [phone(1).key]
    expect(await t.sharing.fetched()).toMatchObject({
      known: true,
      viewers: [{ shareId: t.ana, times: [] }, { shareId: t.ben, times: null }],
    })
  })

  it.each([
    ['does not answer', null],
    ['does not know this computer', false],
  ] as const)('says it is not known when the relay %s', async (_, enrolled) => {
    const t = await withTwo()
    t.r.enrolled = enrolled
    expect(await t.sharing.fetched()).toMatchObject({ known: false, words: expect.stringMatching(/not known here/) })
  })

  it('says not known for a viewer whose times cannot be read, and still tells of the rest (review of #312)', async () => {
    const t = await withTwo()
    t.r.fetches = { [phone(1).key]: [NOW - 1000], [phone(2).key]: 'never' }
    expect(await t.sharing.fetched()).toMatchObject({
      known: true,
      viewers: [{ shareId: t.ana, times: [NOW - 1000] }, { shareId: t.ben, times: null }],
    })
  })

  it('asks afresh, and tells of whoever is new, when the list changed while it was asking (review of #312)', async () => {
    const t = await withTwo()
    let answer = (): void => undefined
    t.r.slow = new Promise((done) => (answer = done))
    const before = t.r.deliveriesAsked
    const first = t.sharing.fetched()
    await vi.waitFor(() => expect(t.r.deliveriesAsked).toBe(before + 1))
    const added = await t.viewers.add({ personId: PERSON, viewer: phone(3), name: 'Cal', painNote: false }, YES)
    if (!added.ok) throw new Error('not added')
    const { shareId: cal } = await t.viewers.confirm(added.viewer.shareId)
    t.r.holds = [phone(1).key, phone(2).key, phone(3).key]
    t.r.fetches = { [phone(3).key]: [NOW - 1000] }
    const second = t.sharing.fetched()
    answer()
    expect(await second).toMatchObject({ viewers: [{}, {}, { shareId: cal, times: [NOW - 1000] }] })
    expect(await first).toMatchObject({ viewers: [{ shareId: t.ana }, { shareId: t.ben }] })
  })

  it('uses the read a status has just made, once, so drawing the screen asks the relay once (review of #312)', async () => {
    const t = await withTwo()
    t.r.fetches = { [phone(1).key]: [NOW - 1000] }
    const before = t.r.deliveriesAsked
    expect(await t.sharing.status()).toMatchObject({ step: 'ready' })
    expect(await t.sharing.fetched()).toMatchObject({ readAt: NOW, viewers: [{ times: [NOW - 1000] }, {}] })
    expect(t.r.deliveriesAsked).toBe(before + 1)
    // Asked again, as the button does, is asked of the relay.
    t.r.fetches = { [phone(1).key]: [NOW - 1000, NOW] }
    expect(await t.sharing.fetched()).toMatchObject({ viewers: [{ times: [NOW - 1000, NOW] }, {}] })
    expect(t.r.deliveriesAsked).toBe(before + 2)
  })

  it('does not use a status’s read once it is old, and says when the one it used was made', async () => {
    const t = await withTwo()
    const before = t.r.deliveriesAsked
    await t.sharing.status()
    t.clock.at = NOW + 9_999
    expect(await t.sharing.fetched()).toMatchObject({ known: true, readAt: NOW })
    await t.sharing.status()
    t.clock.at += 10_000
    expect(await t.sharing.fetched()).toMatchObject({ known: true, readAt: t.clock.at })
    expect(t.r.deliveriesAsked).toBe(before + 3)
  })

  it('is told with a second person here, as removing is: who to remove is what it is for', async () => {
    const people = [PERSON]
    const t = await withTwo({ people })
    people.push(SECOND)
    expect(await t.sharing.status()).toMatchObject({ step: 'not-offered' })
    expect(await t.sharing.fetched()).toMatchObject({ known: true, viewers: [{}, {}] })
  })

  it('says why when the list itself will not open, and asks the relay nothing', async () => {
    const t = await withTwo()
    await writeFile(t.paths.viewers, 'not a list')
    const u = await setUp({ dir: dirname(t.paths.viewers) })
    const access = await u.sharing.access()
    expect(access.known).toBe(false)
    expect(await u.sharing.fetched()).toEqual(access)
    expect(u.r.deliveriesAsked).toBe(0)
  })

  it('asks the relay nothing while nobody has access', async () => {
    const t = await enrolled()
    const before = t.r.deliveriesAsked
    expect(await t.sharing.fetched()).toEqual({ known: true, readAt: NOW, viewers: [] })
    expect(t.r.deliveriesAsked).toBe(before)
  })

  it('asks once for everyone who asks meanwhile, and again after', async () => {
    const t = await withTwo()
    const before = t.r.deliveriesAsked
    await Promise.all([t.sharing.fetched(), t.sharing.fetched(), t.sharing.fetched()])
    expect(t.r.deliveriesAsked).toBe(before + 1)
    await t.sharing.fetched()
    expect(t.r.deliveriesAsked).toBe(before + 2)
  })

  it('does not hold up a removal while the relay is slow to say', async () => {
    const t = await withTwo()
    let answer = (): void => undefined
    t.r.slow = new Promise((done) => (answer = done))
    const asking = t.sharing.fetched()
    expect(await t.sharing.remove(t.ana)).toEqual({ ok: true, ended: true })
    answer()
    await asking
  })

  it('asks as the page, with a pairing, a removal and the outbox each as itself, so none spends another’s limit', async () => {
    const t = await withTwo()
    t.r.asks = []
    await t.sharing.fetched()
    expect(t.r.asks).toEqual(['page deliveries'])
    // A 404 is checked against the relay's viewers: that read is the removal's too.
    t.r.ends = 404
    t.r.holds = []
    t.r.asks = []
    expect(await t.sharing.remove(t.ana)).toEqual({ ok: true, ended: true })
    expect(t.r.asks).toEqual(['removal end', 'removal deliveries'])
    t.r.asks = []
    await t.r.pairedWith?.deliveries()
    expect(t.r.asks).toEqual(['pairing deliveries'])
    await t.sharing.relayToSend()
    await t.sharing.relayToSend()
    // One client each, however often it is asked for.
    expect([...t.r.askers].sort()).toEqual(['outbox', 'page', 'pairing', 'removal'])
  })
})

describe('whose phones a pain note goes to (KV-355)', () => {
  const add = async (t: Awaited<ReturnType<typeof setUp>>, n: number, name: string, more = {}) => {
    const added = await t.viewers.add({ personId: PERSON, viewer: phone(n), name, painNote: true, ...more }, YES)
    if (!added.ok) throw new Error('not added')
    return added.viewer.shareId
  }

  it('names those given it, confirmed by the relay or not yet, and nobody else', async () => {
    const people = [PERSON]
    const t = await enrolled({ people })
    people.push(SECOND)
    await t.viewers.confirm(await add(t, 1, 'Ana'))
    await t.viewers.confirm(await add(t, 2, 'Ben', { painNote: false }))
    await t.viewers.confirm(await add(t, 3, 'Cleo', { personId: SECOND }))
    // Approved, with no answer from the relay: sent what is written now once there is one.
    await add(t, 4, 'Dee')
    expect(await t.sharing.noteReaders(PERSON)).toEqual({ known: true, over: false, names: ['Ana', 'Dee'] })
    expect(await t.sharing.noteReaders(SECOND)).toEqual({ known: true, over: false, names: ['Cleo'] })
    expect(await (await setUp()).sharing.noteReaders(PERSON)).toEqual({ known: true, over: false, names: [] })
  })

  it('does not name one being removed', async () => {
    const t = await enrolled()
    const ana = await add(t, 1, 'Ana')
    await t.viewers.confirm(ana)
    await t.viewers.confirm(await add(t, 2, 'Ben'))
    t.r.holds = null
    await t.sharing.remove(ana, () => Promise.resolve('yes'))
    expect(await t.sharing.access()).toMatchObject({ viewers: [{ name: 'Ana', ending: true }, { name: 'Ben' }] })
    expect(await t.sharing.noteReaders(PERSON)).toMatchObject({ names: ['Ben'] })
  })

  it('still names them once the relay says sharing has ended, as its word may change', async () => {
    const t = await enrolled()
    await t.viewers.confirm(await add(t, 1, 'Ana'))
    t.r.over = true
    await t.sharing.status()
    expect(await t.sharing.noteReaders(PERSON)).toEqual({ known: true, over: true, names: ['Ana'] })
  })

  it('cannot tell when the list will not open, never that nobody is', async () => {
    const t = await setUp()
    await writeFile(t.paths.viewers, 'not a list')
    expect(await t.sharing.noteReaders(PERSON)).toEqual({ known: false })
  })
})

describe('showing the person who can see their check-ins, unasked (KV-313)', () => {
  const FOUR_WEEKS = 28 * 24 * 60 * 60 * 1000

  /** Ana, let in at `approved`, on the real clock the list dates its viewers by. */
  async function withAna(sessions?: (id: string) => Promise<readonly SessionRecord[]>) {
    const t = await enrolled({ sessions })
    const added = await t.viewers.add({ personId: PERSON, viewer: phone(1), name: 'Ana', painNote: false }, YES)
    if (!added.ok) throw new Error('not added')
    const { approvedAt } = await t.viewers.confirm(added.viewer.shareId)
    const approved = Date.parse(approvedAt)
    t.clock.at = approved
    return { ...t, approved }
  }

  /** Check-ins of the person's, taken at these times. */
  const taken = (...at: number[]): SessionRecord[] =>
    at.map((a, i) => ({
      ...session({ id: `s-${String(i)}`, capturedAt: new Date(a).toISOString() }),
      personId: PERSON,
    }))

  it('is due four weeks after someone was let in, and four weeks after it was last shown', async () => {
    let records: SessionRecord[] = []
    const t = await withAna(() => Promise.resolve(records))
    const offer = async () => {
      const access = await t.sharing.access()
      return access.known ? access.offers : null
    }
    const from = t.approved + FOUR_WEEKS
    expect(await offer()).toEqual([
      { personId: PERSON, last: null, next: new Date(from).toISOString(), due: false, show: false },
    ])
    t.clock.at = from - 1
    expect(await offer()).toMatchObject([{ due: false }])
    t.clock.at = from
    expect(await offer()).toMatchObject([{ due: true, show: false }])

    // Told of a showing before any check-in, as a page saying it on every start would tell
    // it, main keeps nothing (review of #314).
    await t.sharing.accessShown(PERSON)
    expect(await offer()).toMatchObject([{ last: null, due: true }])
    // The latest counts, wherever it is in the list.
    records = taken(from, from - FOUR_WEEKS)
    expect(await offer()).toMatchObject([{ due: true, show: true }])

    await t.sharing.accessShown(PERSON)
    const at = new Date(from).toISOString()
    expect(await offer()).toEqual([
      { personId: PERSON, last: at, next: new Date(from + FOUR_WEEKS).toISOString(), due: false, show: false },
    ])
    // Nor does saying it again, with check-ins in between, put the next one off.
    t.clock.at = from + FOUR_WEEKS - 1
    records = taken(t.clock.at)
    await t.sharing.accessShown(PERSON)
    expect(await offer()).toMatchObject([{ last: at, due: false }])
    t.clock.at = from + FOUR_WEEKS
    expect(await offer()).toMatchObject([{ last: at, due: true }])
  })

  it('reads the history only once it is due, and answers who has access when that will not open', async () => {
    const sessions = vi.fn(() => Promise.reject(new Error('will not open')))
    const t = await withAna(sessions)
    sessions.mockClear()
    await t.sharing.access()
    expect(sessions).not.toHaveBeenCalled()
    t.clock.at = t.approved + FOUR_WEEKS
    expect(await t.sharing.access()).toMatchObject({
      known: true,
      viewers: [{ name: 'Ana' }],
      offers: [{ due: true, show: false }],
    })
    await expect(t.sharing.accessShown(PERSON)).rejects.toThrow('will not open')
    expect(await exists(t.paths.shown)).toBe(false)
  })

  it('asks the relay nothing, so a check-in never waits for it', async () => {
    const t = await withAna(() => Promise.resolve(taken(Date.now() + 2 * FOUR_WEEKS)))
    t.clock.at = t.approved + FOUR_WEEKS
    t.r.asks = []
    await t.sharing.access()
    await t.sharing.accessShown(PERSON)
    expect(await exists(t.paths.shown)).toBe(true)
    expect(t.r.asks).toEqual([])
  })

  it('keeps nothing for someone nobody is listed for', async () => {
    const t = await withAna()
    await t.sharing.accessShown(SECOND)
    expect(await exists(t.paths.shown)).toBe(false)
  })

  it('throws, keeping nothing, while who is listed cannot be told', async () => {
    const t = await withAna()
    await writeFile(t.paths.viewers, 'nonsense')
    const again = await setUp({ dir: join(t.paths.viewers, '..'), os: t.os })
    await expect(again.sharing.accessShown(PERSON)).rejects.toThrow(/cannot tell who has access/)
    expect(await exists(t.paths.shown)).toBe(false)
  })
})

describe('a page asking without end (review of #312)', () => {
  /** Ana, with access, and a relay that has not answered the call now running. */
  async function busy() {
    const t = await enrolled()
    const added = await t.viewers.add({ personId: PERSON, viewer: phone(1), name: 'Ana', painNote: false }, YES)
    if (!added.ok) throw new Error('not added')
    const ana = await t.viewers.confirm(added.viewer.shareId)
    t.r.holds = [phone(1).key]
    let answer = (): void => undefined
    t.r.slow = new Promise((done) => (answer = done))
    t.r.asks = []
    const running = t.sharing.status()
    await vi.waitFor(() => expect(t.r.asks).toEqual(['page deliveries']))
    t.r.asks = []
    return { ...t, ana, running, answer: () => answer() }
  }

  it('is refused past a few waiting, and what it queued does not hold up a removal', async () => {
    const t = await busy()
    const junk = Array.from({ length: 100 }, () => t.sharing.enrol('abcdefghijklmnopqrstuv'))
    const settled = Promise.allSettled(junk)
    const removed = t.sharing.remove(t.ana.shareId)
    t.answer()
    expect(await removed).toEqual({ ok: true, ended: true })
    // Only the call already running went before it: no junk enrolment did.
    expect(t.r.asks).toEqual(['removal end'])
    const came = await settled
    expect(came.filter((c) => c.status === 'fulfilled')).toHaveLength(MOST_CALLS_WAITING)
    for (const c of came) if (c.status === 'rejected') expect(String(c.reason)).toContain(TOO_MANY_WAITING)
    await t.running
  })

  it('cannot queue the finishing of one removal ahead of another', async () => {
    const t = await busy()
    await t.viewers.end(t.ana.shareId)
    t.r.ends = null
    const finishing = Array.from({ length: 100 }, () => t.sharing.remove(t.ana.shareId))
    t.answer()
    await Promise.all([...finishing, t.running])
    // The status running settles once, and the hundred are one call.
    expect(t.r.asks.filter((a) => a === 'removal end')).toHaveLength(1)
    // Once it has answered, asked again is asked again.
    t.r.ends = 'ended'
    expect(await t.sharing.remove(t.ana.shareId)).toEqual({ ok: true, ended: true })
  })
})

describe('where sharing stands', () => {
  it('is not offered where the operating system holds no key, and makes nothing', async () => {
    const t = await setUp({ os: cipher({ holds: false }) })
    expect(await t.sharing.status()).toMatchObject({ step: 'not-offered', why: 'no-key-store' })
    expect(await t.sharing.setRelay(RELAY)).toMatchObject({ ok: false, words: expect.stringMatching(/keeps no key/) })
    expect(await exists(t.paths.keys)).toBe(false)
    expect(await exists(t.paths.relay)).toBe(false)
  })

  it('is not offered before the operating system’s key is on disk', async () => {
    const t = await setUp({ os: cipher({ landed: false }) })
    expect(await t.sharing.status()).toMatchObject({ step: 'not-offered', why: 'not-yet' })
    expect(await t.sharing.setRelay(RELAY)).toMatchObject({ ok: false })
    expect(await exists(t.paths.keys)).toBe(false)
  })

  it('is not offered on a computer more than one person takes readings on (T2), and makes nothing', async () => {
    const t = await setUp({ people: [PERSON, SECOND] })
    expect(await t.sharing.status()).toMatchObject({ step: 'not-offered', why: 'more-than-one' })
    expect(await t.sharing.setRelay(RELAY)).toMatchObject({ ok: false, words: expect.stringMatching(/More than one person/) })
    expect(await exists(t.paths.keys)).toBe(false)
    expect(await t.sharing.open()).toEqual({ ok: false, words: expect.stringMatching(/More than one person/) })
  })

  it('stops a pairing from opening once a second person is added mid-setup', async () => {
    const people = [PERSON]
    const t = await enrolled({ people })
    people.push(SECOND)
    expect(await t.sharing.status()).toMatchObject({ step: 'not-offered', why: 'more-than-one' })
    expect(await t.sharing.open()).toEqual({ ok: false, words: expect.stringMatching(/More than one person/) })
  })

  it('says the history will not open, rather than throwing, when the people cannot be read', async () => {
    const t = await setUp({ people: () => Promise.reject(new Error('not this key')) })
    expect(await t.sharing.status()).toMatchObject({ step: 'will-not-open', words: expect.stringMatching(/history will not open/) })
  })

  it('asks for a relay first, and asks the relay nothing until there is one', async () => {
    const t = await setUp()
    expect(await t.sharing.status()).toEqual({ step: 'no-relay' })
    expect(t.r.connected).toEqual([])
  })

  it('says a keys file that will not open, and sets nothing up over it', async () => {
    const t = await setUp()
    await writeFile(t.paths.keys, 'not a keys file')
    expect(await t.sharing.status()).toMatchObject({ step: 'will-not-open', words: expect.stringMatching(/sharing keys will not open/) })
    expect(await t.sharing.setRelay(RELAY)).toMatchObject({ ok: false })
    expect(await readFile(t.paths.keys, 'utf8')).toBe('not a keys file')
    expect(await exists(t.paths.relay)).toBe(false)
  })

  it('says a list of viewers that will not open as “cannot tell”, never as nobody', async () => {
    const t = await setUp()
    await writeFile(t.paths.viewers, 'not a list')
    expect(await t.sharing.status()).toMatchObject({ step: 'will-not-open', words: expect.stringMatching(/cannot tell who has access/) })
    expect(await t.sharing.access()).toMatchObject({ known: false, words: expect.stringMatching(/cannot tell who has access/) })
  })

  it('says an unreachable relay in words, and a relay that does not know this device as not enrolled', async () => {
    const t = await setUp()
    t.r.enrolled = null
    expect(await t.sharing.setRelay(RELAY)).toMatchObject({
      ok: true,
      status: { step: 'unreachable', address: RELAY, words: /did not answer/ },
    })
    t.r.enrolled = false
    expect(await t.sharing.status()).toEqual({ step: 'not-enrolled', address: RELAY })
  })
})

describe('starting again, where the keys will never open (KV-357)', () => {
  const FILES = ['device-keys.json', 'viewers.json', 'relay.json', 'outbox.json'] as const
  const names = async (dir: string): Promise<string[]> => (await readdir(dir)).sort()
  const FOLDER = 'sharing-set-aside-2026-12-27'
  const MARK = 'sharing-started-again'

  /** A computer that shared with Ana, and what each of its files held. */
  async function shared() {
    const t = await enrolled()
    await t.viewers.add({ personId: PERSON, viewer: phone(2), name: 'Ana', painNote: false }, YES)
    const [ana] = t.viewers.pending()!
    await t.viewers.confirm(ana!.shareId)
    await t.outbox.give({ shareId: ana!.shareId, key: phone(2).key }, [{ id: 'a-check-in', message: 'a message' }])
    const held = Object.fromEntries(
      await Promise.all(FILES.map(async (f) => [f, await readFile(join(t.dir, f), 'utf8')] as const)),
    )
    return { t, held }
  }
  /** The same computer started once more, after a reset lost the key they were sealed with. */
  async function afterReset(state: Parameters<typeof cipher>[0] = {}) {
    const { t, held } = await shared()
    const u = await setUp({ dir: t.dir, os: cipher({ key: 'new|', ...state }) })
    u.r.enrolled = false
    return { u, held }
  }

  it('is offered, saying what the lost keys stop, and nothing is asked of the relay', async () => {
    const { u } = await afterReset()
    expect(await u.sharing.status()).toEqual({
      step: 'will-not-open',
      startAgain: true,
      words: expect.stringMatching(/nothing is sent from here.*password is reset/),
    })
    expect(u.r.connected).toEqual([])
  })

  it('keeps every file as it was, under another name, and starts with none', async () => {
    const { u, held } = await afterReset()
    expect(await u.sharing.startAgain()).toEqual({ ok: true, status: { step: 'no-relay', startedAgain: true } })
    // Nobody's names, and no relay: neither file opens to say them.
    expect(u.asked).toEqual([{ kind: 'start-again', viewers: [], address: null }])
    expect(await names(u.dir)).toEqual([FOLDER, MARK])
    expect(await names(join(u.dir, FOLDER))).toEqual([...FILES, 'README.txt'].sort())
    for (const f of FILES) expect(await readFile(join(u.dir, FOLDER, f), 'utf8')).toBe(held[f])
    expect(await u.sharing.access()).toMatchObject({ known: true, viewers: [] })
  })

  it('is then set up as a new computer, with new keys, and says the relay may still have the old one', async () => {
    const { u, held } = await afterReset()
    await u.sharing.startAgain()
    const status = { step: 'not-enrolled', address: RELAY, startedAgain: true }
    expect(await u.sharing.setRelay(RELAY)).toEqual({ ok: true, status })
    expect(await readFile(u.paths.keys, 'utf8')).not.toBe(held['device-keys.json'])
    expect(await u.sharing.enrol('a-token')).toEqual({ ok: true, status: { step: 'ready', address: RELAY } })
    // And after a restart it is the same.
    const v = await setUp({ dir: u.dir, os: u.os })
    v.r.enrolled = true
    expect(await v.sharing.status()).toEqual({ step: 'ready', address: RELAY })
  })

  it.each(['no', 'timed-out', 'not-shown'] as const)('moves nothing on %s', async (says) => {
    const { u } = await afterReset()
    u.answer.says = says
    expect(await u.sharing.startAgain()).toEqual({ ok: false, words: notConfirmed('start-again', says) })
    expect(await names(u.dir)).toEqual([...FILES].sort())
  })

  it('names who was on the list, and the relay, where only the keys are damaged', async () => {
    const { t } = await shared()
    await writeFile(t.paths.keys, 'damaged')
    const u = await setUp({ dir: t.dir, os: t.os })
    expect(await u.sharing.startAgain()).toMatchObject({ ok: true })
    expect(u.asked).toEqual([{ kind: 'start-again', viewers: ['Ana'], address: RELAY }])
    expect(await u.sharing.access()).toMatchObject({ known: true, viewers: [] })
    expect(u.address.address()).toBeNull()
    expect(u.outbox.streams()).toEqual([])
  })

  it('refuses while the keys open, or may later, and asks nothing', async () => {
    const open = (await shared()).t
    const locked = (await afterReset({ reachable: false })).u
    const noKeyStore = (await afterReset({ holds: false })).u
    for (const t of [open, locked, noKeyStore, await setUp()]) {
      const before = await names(t.dir)
      t.asked.length = 0
      expect((await t.sharing.status()) as object).not.toHaveProperty('startAgain')
      expect(await t.sharing.startAgain()).toEqual({ ok: false, words: expect.stringMatching(/not known to be lost/) })
      expect(t.asked).toEqual([])
      expect(await names(t.dir)).toEqual(before)
    }
  })

  it.each([
    ['open again', (t: Awaited<ReturnType<typeof setUp>>) => (t.os.s.key = ''), /open again.*Close Kinvue/],
    ['are out of reach', (t: Awaited<ReturnType<typeof setUp>>) => (t.os.s.reachable = false), /not known to be lost/],
  ])('moves nothing where the keys %s by the time the person has said yes (review of #358)', async (_, turn, words) => {
    const { u, held } = await afterReset()
    // The first is the profile's own key put back, as from a backup of it.
    u.answer.onAsk = () => turn(u)
    expect(await u.sharing.startAgain()).toEqual({ ok: false, words: expect.stringMatching(words) })
    // Not one of the four: the keys could still end each share of the list they go with.
    expect(await names(u.dir)).toEqual([...FILES].sort())
    for (const f of FILES) expect(await readFile(join(u.dir, f), 'utf8')).toBe(held[f])
  })

  it('refuses while another of the files cannot be read just now', async () => {
    const { u } = await afterReset()
    await u.keys.load()
    u.os.s.reachable = false
    await u.viewers.load()
    u.os.s.reachable = true
    // Read as locked, and the key store back: read again, so it goes ahead.
    expect(await u.sharing.startAgain()).toMatchObject({ ok: true })

    const { u: v } = await afterReset()
    vi.spyOn(v.outbox, 'load').mockResolvedValue('locked')
    expect(await v.sharing.startAgain()).toEqual({ ok: false, words: expect.stringMatching(/could not be read just now/) })
    expect(v.asked).toEqual([])
    expect(await names(v.dir)).toEqual([...FILES].sort())
  })

  // POSIX only: Windows keeps no such mode.
  it.skipIf(process.platform === 'win32')('makes the folder its own user’s (KV-257)', async () => {
    const { u } = await afterReset()
    await u.sharing.startAgain()
    expect((await stat(join(u.dir, FOLDER))).mode & 0o777).toBe(0o700)
  })

  /** Only the keys' own file damaged, so the list, the outbox and the address still open. */
  async function keysDamaged() {
    const { t, held } = await shared()
    await writeFile(t.paths.keys, 'damaged')
    return { u: await setUp({ dir: t.dir, os: t.os }), held }
  }

  /** Every file where it was, as it was, and nothing else there. */
  const whole = async (dir: string, held: Record<string, string>): Promise<void> => {
    expect(await names(dir)).toEqual([...FILES].sort())
    for (const f of FILES) expect(await readFile(join(dir, f), 'utf8')).toBe(held[f])
  }

  it.each(['outbox', 'address', 'viewers', 'keys', 'finished'] as const)(
    'puts every file back when it stops part way, at the %s, and can be done again (second review of #358)',
    async (which) => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const { u, held } = await keysDamaged()
      // As main joins them: the list changed has the outbox filled for whoever is on it.
      const failed = vi.fn()
      const steps = {
        viewers: u.viewers,
        outbox: u.outbox,
        // The check-in waiting is in the history still, so no fill has cause to take it out.
        sessions: () => Promise.resolve([{ ...session({ id: 'a-check-in' }), personId: PERSON }]),
        deleted: () => Promise.resolve([]),
        failed,
      }
      for (const change of ['setAside', 'putBack'] as const) {
        const made = u.viewers[change]
        u.viewers[change] = async (folder) => {
          // One started by the list going may still be to come when the files are put back.
          if (change === 'putBack') await fillOnce(steps)
          await made(folder)
          await fillOnce(steps)
        }
      }
      if (which === 'finished') vi.spyOn(u.again, 'finished').mockRejectedValueOnce(new Error('disk'))
      else vi.spyOn(u[which], 'setAside').mockRejectedValueOnce(new Error('disk'))
      expect(await u.sharing.startAgain()).toEqual({ ok: false, words: expect.stringMatching(/Not every file.*back where they were/) })
      await whole(u.dir, { ...held, 'device-keys.json': 'damaged' })
      expect(failed).not.toHaveBeenCalled()
      expect(await u.sharing.status()).toMatchObject({ step: 'will-not-open', startAgain: true })

      expect(await u.sharing.startAgain()).toMatchObject({ ok: true })
      // Whoever it was that had access can be named each time.
      expect(u.asked.map((c) => c.kind === 'start-again' && c.viewers)).toEqual([['Ana'], ['Ana']])
      expect(await names(u.dir)).toEqual([FOLDER, MARK])
      expect(await names(join(u.dir, FOLDER))).toEqual([...FILES, 'README.txt'].sort())
    },
  )

  it('goes on as before where it stopped part way and the keys then open, as it says (second review of #358)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { u, held } = await keysDamaged()
    vi.spyOn(u.viewers, 'setAside').mockRejectedValueOnce(new Error('disk'))
    expect(await u.sharing.startAgain()).toMatchObject({ ok: false })
    u.answer.onAsk = () => writeFileSync(u.paths.keys, held['device-keys.json']!)
    expect(await u.sharing.startAgain()).toEqual({ ok: false, words: expect.stringMatching(/nothing was set aside/) })
    await whole(u.dir, held)
    u.r.enrolled = true
    expect(await u.sharing.status()).toEqual({ step: 'ready', address: RELAY })
    expect(u.outbox.streams()).toHaveLength(1)
  })

  it('says so where the files cannot be put back, begins nothing over them, and tries again (second review of #358)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { u, held } = await keysDamaged()
    vi.spyOn(u.viewers, 'setAside').mockRejectedValueOnce(new Error('disk'))
    const back = vi.spyOn(u.address, 'putBack').mockRejectedValue(new Error('disk'))
    const words = expect.stringMatching(/could not be put back.*kept on this computer/) as string
    expect(await u.sharing.startAgain()).toEqual({ ok: false, words })
    expect(await u.sharing.startAgain()).toEqual({ ok: false, words })
    expect(await u.sharing.setRelay(RELAY)).toEqual({ ok: false, words })
    expect(u.asked).toHaveLength(1)
    await u.sharing.undoUnfinished()
    back.mockRestore()
    await u.sharing.undoUnfinished()
    await whole(u.dir, { ...held, 'device-keys.json': 'damaged' })
  })

  it('puts back, as the app starts, what one ended in the middle had moved (second review of #358)', async () => {
    for (const upTo of [1, 2, 3]) {
      const { t, held } = await shared()
      const folder = await t.again.folder(new Date(NOW))
      for (const store of [t.outbox, t.address, t.viewers].slice(0, upTo)) await store.setAside(folder)
      const v = await setUp({ dir: t.dir, os: t.os })
      await v.sharing.undoUnfinished()
      await whole(t.dir, held)
      v.r.enrolled = true
      expect(await v.sharing.status()).toEqual({ step: 'ready', address: RELAY })
    }
  })

  it('leaves the files of one that finished where they are, whatever is in the folder since', async () => {
    const { u } = await afterReset()
    await u.sharing.startAgain()
    await rm(join(u.dir, FOLDER, 'device-keys.json'))
    const v = await setUp({ dir: u.dir, os: u.os })
    await v.sharing.undoUnfinished()
    expect(await names(u.dir)).toEqual([FOLDER, MARK])
  })

  it('finishes where the key store goes out of reach once the first file has moved (second review of #358)', async () => {
    const { u } = await afterReset()
    const moved = u.viewers.setAside
    u.viewers.setAside = async (folder) => {
      await moved(folder)
      u.os.s.reachable = false
    }
    expect(await u.sharing.startAgain()).toMatchObject({ ok: true })
    expect(await names(join(u.dir, FOLDER))).toEqual([...FILES, 'README.txt'].sort())
  })

  it('keeps an earlier set of files when it is done twice in a day', async () => {
    const { u, held } = await afterReset()
    await u.sharing.startAgain()
    await u.sharing.setRelay(RELAY)
    const v = await setUp({ dir: u.dir, os: cipher({ key: 'newer|' }) })
    expect(await v.sharing.startAgain()).toMatchObject({ ok: true })
    expect(await readFile(join(v.dir, FOLDER, 'device-keys.json'), 'utf8')).toBe(held['device-keys.json'])
    // Each start-again's files together, in a folder of their own (review of #358).
    expect(await names(join(v.dir, `${FOLDER}-2`))).toEqual(['README.txt', 'device-keys.json', 'relay.json'])
  })

  it('says it only until the relay has taken this computer, though the folder stays (review of #358)', async () => {
    const { u } = await afterReset()
    await u.sharing.startAgain()
    await u.sharing.setRelay(RELAY)
    // Asked again, and after a restart, for as long as the relay does not know it.
    const v = await setUp({ dir: u.dir, os: u.os })
    expect(await v.sharing.status()).toMatchObject({ step: 'not-enrolled', startedAgain: true })
    v.r.enrolled = true
    expect(await v.sharing.status()).toEqual({ step: 'ready', address: RELAY })
    // A relay that forgets it later is not put down to starting again.
    v.r.enrolled = false
    expect(await v.sharing.status()).toEqual({ step: 'not-enrolled', address: RELAY })
    const w = await setUp({ dir: u.dir, os: u.os })
    expect(await w.sharing.status()).toEqual({ step: 'not-enrolled', address: RELAY })
    expect(await names(u.dir)).toContain(FOLDER)
  })

  it('is over once the relay takes the token, whether or not it answers what is asked next', async () => {
    const { u } = await afterReset()
    await u.sharing.startAgain()
    await u.sharing.setRelay(RELAY)
    expect(await names(u.dir)).toContain(MARK)
    u.r.holds = null
    expect(await u.sharing.enrol('a-token')).toMatchObject({ ok: true, status: { step: 'unreachable' } })
    expect(await names(u.dir)).not.toContain(MARK)
  })

  it('does not say it started again of a computer that never did', async () => {
    const t = await setUp()
    expect(await t.sharing.status()).toEqual({ step: 'no-relay' })
    expect(await t.sharing.setRelay(RELAY)).toEqual({ ok: true, status: { step: 'not-enrolled', address: RELAY } })
  })

  it('moves none of the other files on its own while it cannot be read', async () => {
    const { t, held } = await shared()
    const u = await setUp({ dir: t.dir, os: cipher({ reachable: false }) })
    for (const store of [u.viewers, u.outbox, u.address]) {
      await expect(store.setAside(join(u.dir, 'aside'))).rejects.toThrow(/could not be read just now/)
    }
    expect(await names(u.dir)).toEqual([...FILES].sort())
    expect(await readFile(u.paths.viewers, 'utf8')).toBe(held['viewers.json'])
  })
})

describe('setting up', () => {
  it('makes the device’s keys when the relay is first kept, then keeps the relay sealed', async () => {
    const t = await setUp()
    expect(await exists(t.paths.keys)).toBe(false)
    expect(await t.sharing.setRelay(' https://relay.example ')).toMatchObject({ ok: true })
    expect(t.keys.status()).toBe('ready')
    expect(t.address.address()).toBe(RELAY)
    const file = JSON.parse(await readFile(t.paths.relay, 'utf8')) as { sealed: string }
    expect(await readFile(t.paths.relay, 'utf8')).not.toContain('relay.example')
    expect(await t.os.open(file.sealed)).toBe(JSON.stringify({ address: RELAY }))
  })

  it('makes no keys for an address that is not one, and says why', async () => {
    const t = await setUp()
    expect(await t.sharing.setRelay('http://relay.example')).toMatchObject({ ok: false, words: expect.stringMatching(/https:\/\//) })
    expect(await exists(t.paths.keys)).toBe(false)
    expect(await exists(t.paths.relay)).toBe(false)
  })

  it('enrols with the token, and says a refused one in the relay client’s words', async () => {
    const t = await setUp()
    await t.sharing.setRelay(RELAY)
    t.r.enrolment = { outcome: 'token-refused', status: 401, words: 'The relay refused that token.' }
    expect(await t.sharing.enrol('a-token')).toEqual({ ok: false, words: 'The relay refused that token.' })
    t.r.enrolment = { outcome: 'enrolled' }
    expect(await t.sharing.enrol('a-token')).toEqual({ ok: true, status: { step: 'ready', address: RELAY } })
  })

  it('says an address an earlier build kept and this one refuses, and lets a new one replace it', async () => {
    const t = await setUp()
    await t.sharing.setRelay(RELAY)
    // As a build with another rule for an address would have kept it, read by a fresh start.
    await writeFile(
      t.paths.relay,
      JSON.stringify({ version: 1, sealed: await t.os.seal(JSON.stringify({ address: 'http://relay.example' })) }),
    )
    const u = await setUp({ os: t.os })
    await writeFile(u.paths.keys, await readFile(t.paths.keys, 'utf8'))
    await writeFile(u.paths.relay, await readFile(t.paths.relay, 'utf8'))
    expect(await u.sharing.status()).toMatchObject({ step: 'will-not-open', words: expect.stringMatching(/https:\/\/.*Set the relay's address again/s) })
    expect(u.r.connected).toEqual([])
    expect(await u.sharing.setRelay(RELAY)).toMatchObject({ ok: true })
    expect(u.address.address()).toBe(RELAY)
  })

  it('says, once anyone has access, that a refused old address cannot change until it ends (review of #291)', async () => {
    const t = await setUp()
    await t.sharing.setRelay(RELAY)
    await t.viewers.add({ personId: PERSON, viewer: phone(2), name: 'Ben', painNote: false }, YES)
    await writeFile(
      t.paths.relay,
      JSON.stringify({ version: 1, sealed: await t.os.seal(JSON.stringify({ address: 'http://relay.example' })) }),
    )
    const u = await setUp({ os: t.os })
    for (const file of ['keys', 'viewers', 'relay'] as const) {
      await writeFile(u.paths[file], await readFile(t.paths[file], 'utf8'))
    }
    const status = await u.sharing.status()
    expect(status).toMatchObject({ step: 'will-not-open', words: expect.stringMatching(/Remove them first/) })
    expect(status).not.toMatchObject({ words: expect.stringMatching(/Set the relay's address again/) })
    expect(await u.sharing.setRelay(RELAY)).toMatchObject({ ok: false })
  })

  it('refuses to enrol before there is a relay', async () => {
    const t = await setUp()
    expect(await t.sharing.enrol('a-token')).toMatchObject({ ok: false })
    expect(t.r.connected).toEqual([])
  })

  it('changes the relay only while nobody has access from here', async () => {
    const t = await enrolled()
    await t.sharing.open()
    await t.sharing.poll()
    await t.sharing.approve({ personId: PERSON, name: 'Ana', painNote: false })
    expect(await t.sharing.setRelay('https://other.example')).toEqual({
      ok: false,
      words: expect.stringMatching(/cannot be changed while anyone has access/),
    })
    expect(t.address.address()).toBe(RELAY)
    // The same relay, typed again, is no change.
    expect(await t.sharing.setRelay('https://relay.example/')).toMatchObject({ ok: true })
  })

  it('changes no relay while a pairing is open there, and says to close it first (review of #291)', async () => {
    const t = await enrolled()
    await t.sharing.open()
    expect(await t.sharing.setRelay('https://other.example')).toEqual({
      ok: false,
      words: expect.stringMatching(/A pairing is open\. Close it/),
    })
    expect(t.address.address()).toBe(RELAY)
    expect(t.sharing.pairing()).toMatchObject({ step: 'waiting' })
    // Closed, it may move.
    await t.sharing.close('cancelled')
    expect(await t.sharing.setRelay('https://other.example')).toMatchObject({ ok: true })
  })

  it('refuses what is not text, as a call the screen would never make', async () => {
    const t = await setUp()
    await expect(t.sharing.setRelay(7)).rejects.toThrow(/needs an address/)
    await expect(t.sharing.enrol(null)).rejects.toThrow(/needs a token/)
  })
})

describe('a pairing, and the viewer it keeps (KV-286’s order)', () => {
  it('keeps the viewer before confirming, and lists them once the relay took them', async () => {
    const t = await enrolled()
    expect(await t.sharing.open()).toEqual({ ok: true, pairing: { step: 'waiting', pairing: 'p-1', expiresAt: 1 } })
    expect(await t.sharing.poll()).toEqual({
      ok: true,
      pairing: { step: 'code', pairing: 'p-1', expiresAt: 1, code: '123 456', kept: null },
    })
    // What is kept at the moment the confirmation goes out: the viewer, pending (KV-286).
    let whenSent: unknown = null
    t.p.onConfirm = () => {
      whenSent = { pending: t.viewers.pending(), list: t.viewers.list() }
    }
    const result = await t.sharing.approve({ personId: PERSON, name: 'Ana', painNote: true })
    expect(result).toEqual({ ok: true, pairing: { step: 'confirmed' }, kept: { name: 'Ana', painNote: true } })
    expect(whenSent).toMatchObject({ pending: [{ name: 'Ana', confirmed: false, viewer: phone(1) }], list: [] })
    expect(t.p.confirms).toBe(1)
    expect(t.viewers.pending()).toEqual([])
    expect(t.viewers.list()).toMatchObject([{ personId: PERSON, name: 'Ana', painNote: true, viewer: phone(1) }])
  })

  it('drops the viewer when the relay refused the confirmation', async () => {
    const t = await enrolled()
    await t.sharing.open()
    await t.sharing.poll()
    t.p.confirmed = { step: 'closed', reason: 'refused', words: 'The relay refused.' }
    expect(await t.sharing.approve({ personId: PERSON, name: 'Ana', painNote: false })).toEqual({
      ok: true,
      pairing: { step: 'closed', words: 'The relay refused.' },
      kept: { name: 'Ana', painNote: false },
    })
    expect(t.viewers.pending()).toEqual([])
    expect(t.viewers.list()).toEqual([])
  })

  it('keeps the viewer once across a confirmation asked again, and lists them when a close finds the relay took it', async () => {
    const t = await enrolled()
    await t.sharing.open()
    await t.sharing.poll()
    // No answer: the code stays, to be confirmed again.
    t.p.confirmed = { step: 'code', pairing: 'p-1', expiresAt: 1, code: '123 456' }
    await t.sharing.approve({ personId: PERSON, name: 'Ana', painNote: false })
    // Sent again, not refused as keys already held: the viewer kept is the one confirmed.
    expect(await t.sharing.approve({ personId: PERSON, name: 'Someone else', painNote: true })).toMatchObject({ ok: true })
    expect(t.p.confirms).toBe(2)
    expect(t.viewers.pending()).toMatchObject([{ name: 'Ana', painNote: false }])
    // The relay's viewers say it landed.
    t.p.closed = { step: 'confirmed', viewer: phone(1) }
    expect(await t.sharing.close('cancelled')).toEqual({ ok: true, pairing: { step: 'confirmed' } })
    expect(t.viewers.list()).toMatchObject([{ name: 'Ana' }])
    expect(t.viewers.pending()).toEqual([])
  })

  it('says a name that does not hold, and confirms nothing at the relay', async () => {
    const t = await enrolled()
    await t.sharing.open()
    await t.sharing.poll()
    const result = await t.sharing.approve({ personId: PERSON, name: '   ', painNote: false })
    expect(result).toMatchObject({ ok: false, words: expect.any(String) })
    expect(t.p.confirms).toBe(0)
    expect(t.viewers.pending()).toEqual([])
  })

  it('approves nothing before there is a code, and says so in words (review of #291)', async () => {
    const t = await enrolled()
    await t.sharing.open()
    expect(await t.sharing.approve({ personId: PERSON, name: 'Ana', painNote: false })).toEqual({
      ok: false,
      problem: null,
      words: expect.stringMatching(/no code to compare yet/),
    })
    expect(t.viewers.pending()).toEqual([])
  })

  it('refuses in words, never by throwing, whatever is in the way (review of #291)', async () => {
    const t = await setUp()
    // Not set up.
    expect(await t.sharing.open()).toEqual({ ok: false, words: expect.stringMatching(/not set up/) })
    expect(await t.sharing.approve({ personId: PERSON, name: 'Ana', painNote: false })).toEqual({
      ok: false,
      problem: null,
      words: expect.stringMatching(/not set up/),
    })
    // A pairing open already, as the pairing refuses it.
    const u = await enrolled()
    await u.sharing.open()
    u.p.openRefuses = 'A pairing is open: close it first.'
    expect(await u.sharing.open()).toEqual({ ok: false, words: 'A pairing is open: close it first.' })
  })

  it('refuses an approval or a reason that is not one', async () => {
    const t = await enrolled()
    await t.sharing.open()
    await t.sharing.poll()
    await expect(t.sharing.approve({ personId: PERSON, name: 'Ana' })).rejects.toThrow(/malformed/)
    await expect(t.sharing.approve('yes')).rejects.toThrow(/malformed/)
    await expect(t.sharing.close('whatever')).rejects.toThrow(/malformed/)
  })

  it('says on the code step who is kept for it, as kept, so a confirmation asked again cannot be read as another (review of #299)', async () => {
    const t = await enrolled()
    await t.sharing.open()
    await t.sharing.poll()
    // No answer: the code stays, and the viewer is kept, pending.
    t.p.confirmed = { step: 'code', pairing: 'p-1', expiresAt: 1, code: '123 456' }
    const kept = { name: 'Ana', painNote: true }
    expect(await t.sharing.approve({ personId: PERSON, name: '  Ana ', painNote: true })).toEqual({
      ok: true,
      pairing: { step: 'code', pairing: 'p-1', expiresAt: 1, code: '123 456', kept },
      kept,
    })
    expect(t.sharing.pairing()).toMatchObject({ step: 'code', kept })
    // Asked again with other fields: the answer names who is confirmed, the one kept.
    expect(await t.sharing.approve({ personId: PERSON, name: 'Bob', painNote: false })).toMatchObject({ ok: true, kept })
    // A poll at the code says it too.
    t.p.polled = { step: 'code', pairing: 'p-1', expiresAt: 1, code: '123 456' }
    expect(await t.sharing.poll()).toMatchObject({ ok: true, pairing: { step: 'code', kept } })
    // Closed: nobody is kept for the next pairing.
    await t.sharing.close('cancelled')
    expect(t.viewers.pending()).toEqual([])
    await t.sharing.open()
    t.p.polled = { step: 'code', pairing: 'p-2', expiresAt: 1, code: '654 321' }
    expect(await t.sharing.poll()).toMatchObject({ ok: true, pairing: { step: 'code', kept: null } })
  })

  it('shows a pairing field by field, so one added to its state does not reach the page (review of #291)', async () => {
    const t = await enrolled()
    await t.sharing.open()
    t.p.polled = { step: 'code', pairing: 'p-1', expiresAt: 1, code: '123 456', viewer: phone(1) } as PairingState
    expect(await t.sharing.poll()).toEqual({
      ok: true,
      pairing: { step: 'code', pairing: 'p-1', expiresAt: 1, code: '123 456', kept: null },
    })
    expect(t.sharing.pairing()).toEqual({ step: 'code', pairing: 'p-1', expiresAt: 1, code: '123 456', kept: null })
  })

  it('never shows the screen a viewer’s keys', async () => {
    const t = await enrolled()
    await t.sharing.open()
    await t.sharing.poll()
    const result = await t.sharing.approve({ personId: PERSON, name: 'Ana', painNote: false })
    const access = await t.sharing.access()
    const said = JSON.stringify([result, access, t.sharing.pairing()])
    expect(said).not.toContain(phone(1).key)
    expect(said).not.toContain(phone(1).receiveKey)
    expect(access).toEqual({
      known: true,
      over: false,
      viewers: [
        {
          shareId: expect.any(String),
          personId: PERSON,
          name: 'Ana',
          painNote: false,
          approvedAt: expect.any(String),
          ending: false,
        },
      ],
      offers: [{ personId: PERSON, last: null, next: expect.any(String), due: expect.any(Boolean), show: expect.any(Boolean) }],
    })
  })
})

describe('settling viewers left pending', () => {
  /** A viewer kept and never confirmed: what a crash between the two would leave. */
  async function leftPending(t: Awaited<ReturnType<typeof setUp>>, n: number, name: string) {
    const added = await t.viewers.add({ personId: PERSON, viewer: phone(n), name, painNote: false }, YES)
    if (!added.ok) throw new Error('not added')
    return added.viewer
  }

  it('confirms those the relay holds, drops those it does not, when asked where sharing stands', async () => {
    const t = await enrolled()
    await leftPending(t, 2, 'Ben')
    await leftPending(t, 3, 'Cleo')
    t.r.holds = [phone(2).key]
    expect(await t.sharing.status()).toEqual({ step: 'ready', address: RELAY })
    expect(t.viewers.list()).toMatchObject([{ name: 'Ben' }])
    expect(t.viewers.pending()).toEqual([])
  })

  it('drops nobody when one of the relay’s entries cannot be read (review of #291)', async () => {
    const t = await enrolled()
    await leftPending(t, 2, 'Ben')
    t.r.holds = [7 as unknown as string]
    await t.sharing.status()
    expect(t.viewers.pending()).toMatchObject([{ name: 'Ben' }])
  })

  it('leaves them pending when the relay gives no answer', async () => {
    const t = await enrolled()
    await leftPending(t, 2, 'Ben')
    t.r.holds = null
    await t.sharing.status()
    expect(t.viewers.pending()).toMatchObject([{ name: 'Ben' }])
  })

  it('leaves the open pairing’s own viewer to that pairing', async () => {
    const t = await enrolled()
    await t.sharing.open()
    await t.sharing.poll()
    t.p.confirmed = { step: 'code', pairing: 'p-1', expiresAt: 1, code: '123 456' }
    await t.sharing.approve({ personId: PERSON, name: 'Ana', painNote: false })
    t.r.holds = []
    await t.sharing.status()
    expect(t.viewers.pending()).toMatchObject([{ name: 'Ana' }])
  })

  it('asks the relay once for where sharing stands and whom it holds (review of #291)', async () => {
    const t = await enrolled()
    await leftPending(t, 2, 'Ben')
    t.r.holds = [phone(2).key]
    const before = t.r.deliveriesAsked
    await t.sharing.status()
    expect(t.r.deliveriesAsked - before).toBe(1)
    expect(t.viewers.list()).toMatchObject([{ name: 'Ben' }])
  })
})

/** A promise held until `release` is called. */
function held() {
  let release = (): void => undefined
  const until = new Promise<void>((r) => (release = r))
  return { until, release: () => release() }
}

describe('calls that wait on the relay (review of #291)', () => {
  it('answers a poll asked while one waits with that one, rather than queue another', async () => {
    const t = await enrolled()
    await t.sharing.open()
    const relay = held()
    t.p.slow = relay.until
    const first = t.sharing.poll()
    const second = t.sharing.poll()
    relay.release()
    expect(await second).toEqual(await first)
    expect(t.p.polls).toBe(1)
  })

  it('queues a poll afresh once another call came after the one waiting', async () => {
    const t = await enrolled()
    await t.sharing.open()
    const relay = held()
    t.p.slow = relay.until
    const first = t.sharing.poll()
    const closing = t.sharing.close('cancelled')
    const after = t.sharing.poll()
    relay.release()
    await Promise.all([first, closing, after])
    expect(t.p.polls).toBe(2)
  })

  it('answers a status asked while one waits with that one, asking the relay once', async () => {
    const t = await enrolled()
    const relay = held()
    t.r.slow = relay.until
    const before = t.r.deliveriesAsked
    const both = Promise.all([t.sharing.status(), t.sharing.status()])
    relay.release()
    const [a, b] = await both
    expect(b).toEqual(a)
    expect(t.r.deliveriesAsked - before).toBe(1)
  })

  it('says when the relay was found to disagree, until that is closed, with a slow relay too (KV-351)', async () => {
    const t = await enrolled()
    await t.viewers.disagreed.note({ card: 'works', calledOff: false, useLost: false })
    const disagreed = t.viewers.disagreed.now()
    expect(disagreed).toMatchObject({ card: 'works' })
    expect(await t.sharing.access()).toMatchObject({ disagreed })
    let answer = (): void => undefined
    t.r.slow = new Promise((resolve) => (answer = resolve))
    const waiting = t.sharing.status()
    await t.sharing.closeDisagreed()
    expect(await t.sharing.access()).toEqual({ known: true, over: false, viewers: [], offers: [] })
    answer()
    await waiting
  })

  it('says who has access, and the pairing, without waiting behind a call to the relay', async () => {
    const t = await enrolled()
    const relay = held()
    t.r.slow = relay.until
    const waiting = t.sharing.status()
    const now = await Promise.race([
      t.sharing.access(),
      new Promise((r) => setTimeout(() => r('waited'), 200)),
    ])
    expect(now).toEqual({ known: true, over: false, viewers: [], offers: [] })
    expect(t.sharing.pairing()).toEqual({ step: 'none' })
    relay.release()
    await waiting
  })

  it('reads no history to poll: the gates are asked at open and approve', async () => {
    const t = await enrolled()
    await t.sharing.open()
    const before = t.counted.people
    await t.sharing.poll()
    await t.sharing.poll()
    expect(t.counted.people).toBe(before)
    await t.sharing.approve({ personId: PERSON, name: 'Ana', painNote: false })
    expect(t.counted.people).toBeGreaterThan(before)
  })
})

describe('removing a person only while they have no viewers', () => {
  const removes = () => {
    const ran: string[] = []
    return { ran, act: (id: string) => () => Promise.resolve(ran.push(id)) }
  }

  it('runs for nobody kept, not for one confirmed or pending, and not when it cannot tell', async () => {
    const t = await enrolled()
    const { ran, act } = removes()
    expect(await t.sharing.whileNoViewers(PERSON, act(PERSON))).toEqual({ done: true, value: 1 })
    await t.viewers.add({ personId: PERSON, viewer: phone(2), name: 'Ben', painNote: false }, YES)
    expect(await t.sharing.whileNoViewers(PERSON, act(PERSON))).toEqual({ done: false, holds: true })
    expect(await t.sharing.whileNoViewers(SECOND, act(SECOND))).toEqual({ done: true, value: 2 })

    const u = await setUp()
    await writeFile(u.paths.viewers, 'not a list')
    expect(await u.sharing.whileNoViewers(PERSON, act(PERSON))).toEqual({ done: false, holds: null })
    expect(ran).toEqual([PERSON, SECOND])
  })

  it('lets no approval land between asking and removing (review of #291)', async () => {
    const people = [PERSON]
    // Read afresh on every call, so emptying it removes the person.
    const t = await enrolled({ people })
    await t.sharing.open()
    await t.sharing.poll()
    let release = (): void => undefined
    const removing = t.sharing.whileNoViewers(PERSON, async () => {
      await new Promise<void>((r) => (release = r))
      people.splice(0)
    })
    const approving = t.sharing.approve({ personId: PERSON, name: 'Ben', painNote: false })
    await new Promise((r) => setTimeout(r, 20))
    // Asked while the removal held the turn, the approval has not run.
    expect(t.p.confirms).toBe(0)
    release()
    expect(await removing).toMatchObject({ done: true })
    // After it, the person is gone, so the viewer is refused and nothing is confirmed.
    expect(await approving).toMatchObject({ ok: false })
    expect(t.p.confirms).toBe(0)
    expect(t.viewers.pending()).toEqual([])
  })
})

describe('removing a viewer (KV-300, #45)', () => {
  /** Ana, confirmed: someone with access, held at the relay. */
  async function withAna(options: Parameters<typeof setUp>[0] = {}) {
    const t = await enrolled(options)
    const added = await t.viewers.add({ personId: PERSON, viewer: phone(1), name: 'Ana', painNote: false }, YES)
    if (!added.ok) throw new Error('not added')
    const ana = await t.viewers.confirm(added.viewer.shareId)
    t.r.holds = [phone(1).key]
    return { ...t, ana }
  }

  it('asks with main’s own copy, then ends the share at the relay and takes them off the list', async () => {
    const t = await withAna()
    // Kept as being removed before the relay is asked: nothing is sent to them from then.
    let whenAsked: unknown = null
    t.r.onEnd = () => {
      whenAsked = t.viewers.list()?.map((v) => v.ending !== null)
    }
    expect(await t.sharing.remove(t.ana.shareId)).toEqual({ ok: true, ended: true })
    expect(whenAsked).toEqual([true])
    expect(t.asked.at(-1)).toEqual({ kind: 'removal', person: 'Pat', viewer: 'Ana' })
    expect(t.r.ended).toEqual([phone(1).key])
    expect(t.r.holds).toEqual([])
    // Known to be ended there: listed again later, the relay has forgotten it (review of #353).
    expect(t.viewers.removed()).toEqual([{ key: phone(1).key, ended: true }])
    expect(await t.sharing.access()).toEqual({ known: true, over: false, viewers: [], offers: [] })
  })

  it('keeps them as being removed, never sent to, when the relay does not answer, and finishes at the next status', async () => {
    const t = await withAna()
    t.r.ends = null
    expect(await t.sharing.remove(t.ana.shareId)).toEqual({ ok: true, ended: false })
    // Listed, as being removed: never shown as gone while the relay may deliver to them.
    expect(await t.sharing.access()).toMatchObject({ known: true, viewers: [{ name: 'Ana', ending: true }] })
    const [ending] = t.viewers.list() ?? []
    if (ending === undefined) throw new Error('not listed')
    expect(() => sharingWith(ending)).toThrow('being removed')
    // The relay back, and still holding them: asked again, and they go.
    t.r.ends = 'ended'
    expect(await t.sharing.status()).toEqual({ step: 'ready', address: RELAY })
    expect(t.r.ended).toEqual([phone(1).key, phone(1).key])
    expect(await t.sharing.access()).toEqual({ known: true, over: false, viewers: [], offers: [] })
  })

  it('takes one being removed off the list once the relay no longer holds them, and has the signature that they were (review of #324)', async () => {
    const t = await withAna()
    t.r.ends = 503
    expect(await t.sharing.remove(t.ana.shareId)).toEqual({ ok: true, ended: false })
    // Ended at the relay meanwhile: a lost answer, or the recovery card.
    t.r.holds = []
    // It may have ended them without the signature, so it is given once more; with no answer
    // they stay, to be asked about again.
    t.r.ends = null
    await t.sharing.status()
    expect(t.r.ended).toEqual([phone(1).key, phone(1).key])
    expect(t.viewers.list()).toMatchObject([{ name: 'Ana' }])
    // Any answer will do, and nothing is asked after it.
    t.r.ends = 503
    await t.sharing.status()
    expect(t.viewers.list()).toEqual([])
    expect(t.viewers.removed()).toEqual([{ key: phone(1).key, ended: true }])
    await t.sharing.status()
    expect(t.r.ended).toHaveLength(3)
  })

  it('takes them off when the relay ended the share and would not take its signature (review of #324)', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const t = await withAna()
    t.r.ends = 422
    // Its own list still has them: not ended, whatever it answered.
    expect(await t.sharing.remove(t.ana.shareId)).toEqual({ ok: true, ended: false })
    t.r.holds = []
    expect(await t.sharing.remove(t.ana.shareId)).toEqual({ ok: true, ended: true })
    expect(t.viewers.list()).toEqual([])
    expect(error).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('did not take the signature'))
    error.mockRestore()
  })

  it('keeps one being removed when the relay’s viewers cannot be read', async () => {
    const t = await withAna()
    t.r.ends = null
    await t.sharing.remove(t.ana.shareId)
    t.r.holds = [7 as unknown as string]
    await t.sharing.status()
    expect(t.viewers.list()).toMatchObject([{ name: 'Ana' }])
  })

  it('takes them off the list when the relay holds no such viewer', async () => {
    const t = await withAna()
    t.r.holds = []
    expect(await t.sharing.remove(t.ana.shareId)).toEqual({ ok: true, ended: true })
    expect(t.viewers.list()).toEqual([])
  })

  it('keeps them being removed on a 404 the relay’s own list does not bear out (review of #301)', async () => {
    // A route it does not have, or a proxy in front of it: not the relay saying it holds nobody.
    const t = await withAna()
    t.r.ends = 404
    const asked = t.r.deliveriesAsked
    expect(await t.sharing.remove(t.ana.shareId)).toEqual({ ok: true, ended: false })
    expect(t.r.deliveriesAsked).toBe(asked + 1)
    expect(t.viewers.list()).toMatchObject([{ name: 'Ana', ending: expect.any(String) }])
    // Nor when that list cannot be read.
    t.r.holds = null
    expect(await t.sharing.remove(t.ana.shareId)).toEqual({ ok: true, ended: false })
    expect(t.viewers.list()).toMatchObject([{ name: 'Ana' }])
  })

  it('says a failure after the mark as being removed, never as nobody removed (review of #301)', async () => {
    // The signer failing, as a locked key would make it.
    const t = await withAna()
    t.r.onEnd = () => {
      throw new Error('The key is locked.')
    }
    expect(await t.sharing.remove(t.ana.shareId)).toEqual({ ok: true, ended: false })
    expect(t.viewers.list()).toMatchObject([{ name: 'Ana', ending: expect.any(String) }])
    // The list not written after the relay ended the share: still being removed, and the
    // next status finds the relay no longer holds them.
    t.r.onEnd = () => undefined
    const forget = vi.spyOn(t.viewers, 'forget').mockRejectedValueOnce(new Error('The disk is full.'))
    expect(await t.sharing.remove(t.ana.shareId)).toEqual({ ok: true, ended: false })
    expect(t.r.holds).toEqual([])
    forget.mockRestore()
    await t.sharing.status()
    expect(t.viewers.list()).toEqual([])
  })

  it('removes nobody, and asks the relay nothing, on anything but yes', async () => {
    for (const says of ['no', 'timed-out', 'not-shown'] as const) {
      const t = await withAna()
      t.answer.says = says
      const result = await t.sharing.remove(t.ana.shareId)
      expect(result).toEqual({ ok: false, words: notConfirmed('removal', says) })
      expect(t.r.ended).toEqual([])
      expect(t.viewers.list()).toMatchObject([{ name: 'Ana', ending: null }])
    }
  })

  it('asks once: a removal the relay did not answer is asked again of it with no second question', async () => {
    const t = await withAna()
    t.r.ends = null
    await t.sharing.remove(t.ana.shareId)
    const questions = t.asked.length
    t.r.ends = 'ended'
    expect(await t.sharing.remove(t.ana.shareId)).toEqual({ ok: true, ended: true })
    expect(t.asked).toHaveLength(questions)
    expect(t.viewers.list()).toEqual([])
  })

  it('starts a removal while the relay cannot be reached, kept as being removed', async () => {
    const t = await withAna()
    t.r.enrolled = null
    t.r.ends = null
    expect(await t.sharing.status()).toMatchObject({ step: 'unreachable' })
    expect(await t.sharing.remove(t.ana.shareId)).toEqual({ ok: true, ended: false })
    expect(t.viewers.list()).toMatchObject([{ name: 'Ana', ending: expect.any(String) }])
  })

  it('says, and removes nobody, for someone not on the list, a pending viewer, or sharing not set up', async () => {
    const t = await withAna()
    const pending = await t.viewers.add({ personId: PERSON, viewer: phone(2), name: 'Ben', painNote: false }, YES)
    if (!pending.ok) throw new Error('not added')
    for (const id of ['no-such-share', pending.viewer.shareId]) {
      expect(await t.sharing.remove(id)).toEqual({ ok: false, words: expect.stringMatching(/not someone on the list/) })
    }
    expect(t.asked.filter((c) => c.kind === 'removal')).toEqual([])
    await expect(t.sharing.remove(7)).rejects.toThrow('share id')
    const u = await setUp()
    expect(await u.sharing.remove(t.ana.shareId)).toMatchObject({ ok: false })
    expect(t.r.ended).toEqual([])
  })

  describe('gated on what removing needs, not on everything setting up does (review of #301)', () => {
    it('removes with a second person added since sharing was set up', async () => {
      const people = [PERSON]
      const t = await withAna({ people })
      people.push(SECOND)
      expect(await t.sharing.status()).toMatchObject({ step: 'not-offered', why: 'more-than-one' })
      expect(await t.sharing.remove(t.ana.shareId)).toEqual({ ok: true, ended: true })
      expect(t.asked.at(-1)).toEqual({ kind: 'removal', person: 'Pat', viewer: 'Ana' })
      expect(t.viewers.list()).toEqual([])
    })

    it('removes when the history will not open, naming nobody in the dialog', async () => {
      let opens = true
      const people = (() =>
        opens
          ? Promise.resolve([{ id: PERSON, name: 'Pat' }])
          : Promise.reject(new Error('not this key'))) as unknown as () => Promise<never>
      const t = await withAna({ people })
      opens = false
      expect(await t.sharing.remove(t.ana.shareId)).toEqual({ ok: true, ended: true })
      expect(t.asked.at(-1)).toEqual({ kind: 'removal', person: null, viewer: 'Ana' })
    })

    it('marks one at a relay whose address this build refuses, asking it nothing', async () => {
      const t = await withAna()
      await writeFile(
        t.paths.relay,
        JSON.stringify({ version: 1, sealed: await t.os.seal(JSON.stringify({ address: 'http://relay.example' })) }),
      )
      const u = await setUp({ os: t.os })
      for (const file of ['keys', 'viewers', 'relay'] as const) {
        await writeFile(u.paths[file], await readFile(t.paths[file], 'utf8'))
      }
      expect(await u.sharing.status()).toMatchObject({ step: 'will-not-open' })
      expect(await u.sharing.remove(t.ana.shareId)).toEqual({ ok: true, ended: false })
      expect(u.r.ended).toEqual([])
      await u.viewers.load()
      expect(u.viewers.list()).toMatchObject([{ name: 'Ana', ending: expect.any(String) }])
    })

    it('says why, and removes nobody, when the list will not open', async () => {
      const t = await withAna()
      await writeFile(t.paths.viewers, 'not a list')
      const u = await setUp({ os: t.os })
      for (const file of ['keys', 'relay'] as const) {
        await writeFile(u.paths[file], await readFile(t.paths[file], 'utf8'))
      }
      await writeFile(u.paths.viewers, 'not a list')
      expect(await u.sharing.remove(t.ana.shareId)).toMatchObject({ ok: false })
      expect(u.asked).toEqual([])
    })
  })

  describe('taken off without the relay, when it is gone for good (review of #301)', () => {
    it('asks, naming the relay and the day, then takes them off, so a new relay can be kept', async () => {
      const t = await withAna()
      t.r.ends = null
      await t.sharing.remove(t.ana.shareId)
      expect(await t.sharing.setRelay('https://other.example')).toMatchObject({ ok: false })
      const asked = t.asked.length
      expect(await t.sharing.forget(t.ana.shareId)).toEqual({ ok: true })
      expect(t.asked.slice(asked)).toEqual([
        { kind: 'forget', viewer: 'Ana', relay: RELAY, since: expect.stringMatching(/\d{4}/) },
      ])
      // The relay is asked nothing more of them.
      expect(t.r.ended).toEqual([phone(1).key])
      expect(t.viewers.list()).toEqual([])
      // Remembered as never known to be ended there, and past a new address: it is often the
      // same relay, moved, which would still have them (review of #353).
      const gone = [{ key: phone(1).key, ended: false }]
      expect(t.viewers.removed()).toEqual(gone)
      expect(await t.sharing.setRelay('https://other.example')).toMatchObject({ ok: true })
      expect(t.viewers.removed()).toEqual(gone)
    })

    it('takes nobody off on anything but yes', async () => {
      for (const says of ['no', 'timed-out', 'not-shown'] as const) {
        const t = await withAna()
        t.r.ends = null
        await t.sharing.remove(t.ana.shareId)
        t.answer.says = says
        expect(await t.sharing.forget(t.ana.shareId)).toEqual({ ok: false, words: notConfirmed('forget', says) })
        expect(t.viewers.list()).toMatchObject([{ name: 'Ana', ending: expect.any(String) }])
      }
    })

    it('is only for someone being removed, and asks nothing otherwise', async () => {
      const t = await withAna()
      expect(await t.sharing.forget(t.ana.shareId)).toEqual({ ok: false, words: expect.stringMatching(/Remove them first/) })
      expect(await t.sharing.forget('no-such-share')).toMatchObject({ ok: false })
      expect(t.asked.filter((c) => c.kind === 'forget')).toEqual([])
      await expect(t.sharing.forget(7)).rejects.toThrow('share id')
      expect(t.viewers.list()).toMatchObject([{ name: 'Ana', ending: null }])
    })
  })

  it('still holds the person while one of their viewers is being removed', async () => {
    const t = await withAna()
    t.r.ends = null
    await t.sharing.remove(t.ana.shareId)
    expect(await t.sharing.whileNoViewers(PERSON, () => Promise.resolve(1))).toEqual({ done: false, holds: true })
    t.r.ends = 'ended'
    await t.sharing.status()
    expect(await t.sharing.whileNoViewers(PERSON, () => Promise.resolve(1))).toEqual({ done: true, value: 1 })
  })
})

describe('confirmed where the page cannot answer (KV-296)', () => {
  describe('keeping a relay', () => {
    it('asks with the origin it will keep, before the keys or the address are kept', async () => {
      const t = await setUp()
      t.r.enrolled = true
      let keptWhenAsked: unknown = null
      t.answer.onAsk = () => {
        keptWhenAsked = { keys: t.keys.status(), relay: t.address.address() }
      }
      expect(await t.sharing.setRelay(`  ${RELAY}/  `)).toMatchObject({ ok: true })
      // The origin parsed here, never the text the page sent.
      expect(t.asked).toEqual([{ kind: 'relay', address: RELAY }])
      expect(keptWhenAsked).toEqual({ keys: 'none', relay: null })
      expect(t.address.address()).toBe(RELAY)
    })

    it.each([
      ['no', notConfirmed('relay', 'no')],
      ['timed-out', notConfirmed('relay', 'timed-out')],
      ['not-shown', notConfirmed('relay', 'not-shown')],
    ] as const)('keeps nothing when the answer is %s, and says which', async (says, words) => {
      const t = await setUp()
      t.answer.says = says
      expect(await t.sharing.setRelay(RELAY)).toEqual({ ok: false, words })
      expect(await exists(t.paths.keys)).toBe(false)
      expect(await exists(t.paths.relay)).toBe(false)
      expect(await t.sharing.status()).toEqual({ step: 'no-relay' })
    })

    it('asks nothing for the relay kept, typed again', async () => {
      const t = await enrolled()
      expect(t.asked).toHaveLength(1)
      expect(await t.sharing.setRelay(RELAY)).toMatchObject({ ok: true })
      expect(t.asked).toHaveLength(1)
    })

    it('asks nothing for what is refused anyway: an address that is not one, or one that cannot be moved to', async () => {
      const t = await enrolled()
      await t.sharing.open()
      expect(await t.sharing.setRelay('not an address')).toMatchObject({ ok: false })
      expect(await t.sharing.setRelay('https://other.example')).toMatchObject({ ok: false })
      expect(t.asked).toHaveLength(1)
    })
  })

  describe('approving a viewer', () => {
    it('asks with main’s own copy: the person’s name from the history, the name as kept, the pain note and the pairing’s code', async () => {
      const t = await enrolled()
      await t.sharing.open()
      await t.sharing.poll()
      let keptWhenAsked: unknown = null
      t.answer.onAsk = () => {
        keptWhenAsked = { pending: t.viewers.pending(), confirms: t.p.confirms }
      }
      expect(await t.sharing.approve({ personId: PERSON, name: '  Ana ', painNote: true })).toMatchObject({ ok: true })
      expect(t.asked.slice(1)).toEqual([
        { kind: 'viewer', person: 'Pat', viewer: 'Ana', painNote: true, from: null, code: '123 456', expiresAt: 1 },
      ])
      // Asked before the viewer is kept or the relay told.
      expect(keptWhenAsked).toEqual({ pending: [], confirms: 0 })
      // No check-in to send yet: kept as from their approval onward.
      expect(t.viewers.list()).toMatchObject([{ name: 'Ana', from: null }])
    })

    it('asks with the day their history would begin, from main’s own reading of the history (review of #299)', async () => {
      const days = Array.from({ length: 20 }, (_, i) => ({
        ...session({
          id: `d-${String(i)}`,
          capturedAt: new Date(Date.UTC(2026, 7, 1, 23, 30) + i * 86_400_000).toISOString(),
          timeZone: 'Asia/Tokyo',
        }),
        personId: PERSON,
      }))
      const read: string[] = []
      const t = await enrolled({
        sessions: (id) => {
          read.push(id)
          return Promise.resolve(days)
        },
      })
      await t.sharing.open()
      await t.sharing.poll()
      await t.sharing.approve({ personId: PERSON, name: 'Ana', painNote: false })
      const start = shareSetStart(days, PERSON)
      expect(start).not.toBeNull()
      expect(t.asked.at(-1)).toMatchObject({ kind: 'viewer', from: dayOf(start!) })
      expect(read).toEqual([PERSON])
      // And kept with the viewer, as shown, in the same write (review of #303): what is sent
      // later begins here, whatever the history does meanwhile.
      expect(t.viewers.list()).toMatchObject([{ name: 'Ana', from: start!.capturedAt }])
    })

    it('keeps the start the person was shown, not one worked out after a change to the history (review of #303)', async () => {
      // Twenty check-ins: the start shown is the sixth. Taken out of the usual while the
      // question is open, one more would move it back a day; what is kept is what was shown.
      const days = Array.from({ length: 20 }, (_, i) => ({
        ...session({ id: `d-${String(i)}`, capturedAt: new Date(Date.UTC(2026, 7, 1, 9) + i * 86_400_000).toISOString() }),
        personId: PERSON,
      }))
      const history = [...days]
      const t = await enrolled({ sessions: () => Promise.resolve([...history]) })
      await t.sharing.open()
      await t.sharing.poll()
      const shown = shareSetStart(history, PERSON)!.capturedAt
      t.answer.onAsk = () => {
        history.splice(10, 1)
      }
      await t.sharing.approve({ personId: PERSON, name: 'Ana', painNote: false })
      expect(shareSetStart(history, PERSON)!.capturedAt < shown).toBe(true)
      expect(t.viewers.list()).toMatchObject([{ from: shown }])
    })

    it('keeps nobody, and asks nothing, when the history cannot be read for the day it would begin', async () => {
      const t = await enrolled({ sessions: () => Promise.reject(new Error('locked')) })
      await t.sharing.open()
      await t.sharing.poll()
      expect(await t.sharing.approve({ personId: PERSON, name: 'Ana', painNote: false })).toEqual({
        ok: false,
        problem: null,
        words: 'Where their history would begin could not be worked out just now, so nobody was added.',
      })
      expect(t.asked.filter((c) => c.kind === 'viewer')).toEqual([])
      expect(t.viewers.pending()).toEqual([])
      expect(t.viewers.list()).toEqual([])
    })

    it('asks with no name for someone kept from before names, as “this person”', async () => {
      const t = await enrolled({ names: {} })
      await t.sharing.open()
      await t.sharing.poll()
      await t.sharing.approve({ personId: PERSON, name: 'Ana', painNote: false })
      expect(t.asked.at(-1)).toMatchObject({ kind: 'viewer', person: null })
    })

    // Review of #297: a no that left the pairing at its code let the page ask about the same
    // phone again, and again, until a yes came by reflex.
    it.each([
      ['no', 'cancelled', ''],
      ['codes-differ', 'codes-differ', ''],
      ['timed-out', 'cancelled', `${notConfirmed('viewer', 'timed-out')} `],
      ['not-shown', 'cancelled', `${notConfirmed('viewer', 'not-shown')} `],
    ] as const)('keeps nobody, confirms nothing and closes the pairing when the answer is %s', async (says, closes, first) => {
      const t = await enrolled()
      await t.sharing.open()
      await t.sharing.poll()
      t.answer.says = says
      t.p.closed = { step: 'closed', reason: closes, words: closedWords(closes, RELAY, null) }
      expect(await t.sharing.approve({ personId: PERSON, name: 'Ana', painNote: false })).toEqual({
        ok: false,
        problem: null,
        words: first + closedWords(closes, RELAY, null),
      })
      expect(t.p.closedBy).toEqual([closes])
      expect(t.viewers.pending()).toEqual([])
      expect(t.viewers.list()).toEqual([])
      expect(t.p.confirms).toBe(0)
      expect(t.sharing.pairing()).toEqual({ step: 'closed', words: closedWords(closes, RELAY, null) })
      // Nothing left to ask about: approving again finds no code, and asks nothing.
      expect(await t.sharing.approve({ personId: PERSON, name: 'Ana', painNote: false })).toMatchObject({ ok: false })
      expect(t.asked.filter((c) => c.kind === 'viewer')).toHaveLength(1)
    })

    it('closes nothing on a yes', async () => {
      const t = await enrolled()
      await t.sharing.open()
      await t.sharing.poll()
      expect(await t.sharing.approve({ personId: PERSON, name: 'Ana', painNote: false })).toMatchObject({ ok: true })
      expect(t.p.closedBy).toEqual([])
    })

    it('asks once for a pairing: a confirmation asked again keeps nothing new and asks nothing', async () => {
      const t = await enrolled()
      await t.sharing.open()
      await t.sharing.poll()
      t.p.confirmed = { step: 'code', pairing: 'p-1', expiresAt: 1, code: '123 456' }
      await t.sharing.approve({ personId: PERSON, name: 'Ana', painNote: false })
      await t.sharing.approve({ personId: PERSON, name: 'Someone else', painNote: true })
      expect(t.asked.filter((c) => c.kind === 'viewer')).toHaveLength(1)
      expect(t.p.confirms).toBe(2)
    })

    it('asks nothing for a name that does not hold, or before there is a code', async () => {
      const t = await enrolled()
      await t.sharing.open()
      expect(await t.sharing.approve({ personId: PERSON, name: 'Ana', painNote: false })).toMatchObject({ ok: false })
      await t.sharing.poll()
      expect(await t.sharing.approve({ personId: PERSON, name: '\u0000', painNote: false })).toMatchObject({
        ok: false,
        problem: 'invisible',
      })
      expect(t.asked.filter((c) => c.kind === 'viewer')).toEqual([])
    })

    it('uses the confirm the call was given, not another', async () => {
      const t = await enrolled()
      await t.sharing.open()
      await t.sharing.poll()
      const mine: Confirmation[] = []
      const result = await t.sharing.approve({ personId: PERSON, name: 'Ana', painNote: false }, (c) => {
        mine.push(c)
        return Promise.resolve('no')
      })
      expect(result).toMatchObject({ ok: false, words: 'Closed.' })
      expect(mine).toHaveLength(1)
      expect(t.asked.filter((c) => c.kind === 'viewer')).toEqual([])
    })
  })
})

describe('the recovery card (KV-340)', () => {
  const CARD = keyOf(200)
  const HOUR = 60 * 60 * 1000
  const USE = { at: NOW - HOUR, endsAt: NOW + 71 * HOUR, signature: null }
  const standing = (card: string | null, use: CardStanding['use'] = null): RelayAnswer => ({
    status: 200,
    body: { card, use, viewers: [] },
  })

  describe('where it stands', () => {
    it('says none, one made, and one used with when sharing ends', async () => {
      const t = await enrolled()
      expect(await t.sharing.card()).toEqual({ step: 'none', unfinished: null })
      t.r.card = standing(CARD)
      expect(await t.sharing.card()).toEqual({ step: 'made', unfinished: null })
      t.r.card = standing(CARD, USE)
      expect(await t.sharing.card()).toEqual({ step: 'used', at: USE.at, endsAt: USE.endsAt })
    })

    it.each([
      ['no answer', null],
      ['a failure', { status: 503, body: null }],
      ['an answer that is not one', { status: 200, body: { card: 7 } }],
      ['a refusal that is not of this computer', { status: 401, body: { error: REFUSED.clock } }],
    ])('is not known with %s, and never said to be none', async (_what, answer) => {
      const t = await enrolled()
      t.r.card = answer
      expect(await t.sharing.card()).toMatchObject({ step: 'unknown', words: expect.any(String) })
    })

    it('has nothing to say with no relay, or one that does not know this computer', async () => {
      const t = await setUp()
      expect(await t.sharing.card()).toEqual({ step: 'not-set-up' })
      expect(t.r.asks).toEqual([])
      const u = await enrolled()
      u.r.card = { status: 401, body: { error: REFUSED.notEnrolled } }
      expect(await u.sharing.card()).toEqual({ step: 'not-set-up' })
    })

    // Review of #341: said as nothing set up, a used card went unsaid for an hour of its 72.
    it('is not known while the address or the keys are locked, and set up all the same', async () => {
      const t = await enrolled()
      const os = cipher({ reachable: false })
      const u = await setUp({ os, dir: dirname(t.paths.relay) })
      u.r.enrolled = true
      expect(await u.sharing.card()).toMatchObject({ step: 'unknown', words: expect.stringMatching(/cannot ask the relay/) })
      expect(u.r.asks).toEqual([])
      os.s.reachable = true
      expect(await u.sharing.card()).toMatchObject({ step: 'none' })
    })

    // Review of #341: said as "just now", it was asked again every five minutes for ever.
    it('cannot be asked, and says why, while the address or the keys will never open', async () => {
      for (const which of ['relay', 'keys'] as const) {
        const t = await enrolled()
        await writeFile(t.paths[which], 'not what this app wrote')
        const u = await setUp({ dir: dirname(t.paths.relay) })
        expect(await u.sharing.card()).toMatchObject({
          step: 'cannot-ask',
          words: expect.stringMatching(/will not open (here|any more)\..*not known here/),
        })
        expect(await u.sharing.relayToSend()).toBeNull()
        expect(u.r.asks).toEqual([])
      }
    })

    // Review of #341: a cancel whose answer was lost landed all the same.
    it.each([
      ['as main reads it', (t: Awaited<ReturnType<typeof enrolled>>) => (t.r.card = standing(null))],
      ['as it is cancelled', (t: Awaited<ReturnType<typeof enrolled>>) => (t.r.cancels = { outcome: 'not-used' })],
      ['as sharing has ended', (t: Awaited<ReturnType<typeof enrolled>>) => (t.r.card = { status: 410, body: { error: REFUSED.retired } })],
    ])('stops saying one was used once cancelling hears that none is: %s', async (_when, says) => {
      const t = await enrolled()
      t.r.card = standing(CARD, USE)
      await t.sharing.card()
      says(t)
      expect(await t.sharing.cancelCard()).toMatchObject({ ok: false })
      t.r.card = null
      expect(await t.sharing.card()).toMatchObject({ step: 'unknown' })
    })

    it('goes on saying one was used until the relay says otherwise', async () => {
      const t = await enrolled()
      t.r.card = standing(CARD, USE)
      const used = await t.sharing.card()
      for (const silent of [null, { status: 502, body: null }]) {
        t.r.card = silent
        expect(await t.sharing.card()).toEqual(used)
      }
      t.r.card = standing(null)
      expect(await t.sharing.card()).toMatchObject({ step: 'none' })
      t.r.card = null
      expect(await t.sharing.card()).toMatchObject({ step: 'unknown' })
    })

    it('is one relay’s word, dropped with that relay and not by keeping it again', async () => {
      const t = await enrolled()
      t.r.card = standing(CARD, USE)
      await t.sharing.card()
      t.r.card = null
      const at = new URL(RELAY).origin
      expect(await t.sharing.setRelay(at)).toMatchObject({ ok: true })
      expect(await t.sharing.card()).toMatchObject({ step: 'used' })
      expect(await t.sharing.setRelay('https://another.example')).toMatchObject({ ok: true })
      expect(await t.sharing.card()).toMatchObject({ step: 'unknown' })
    })

    it('answers nobody after a change with what was asked before it', async () => {
      const t = await enrolled()
      t.r.card = standing(CARD, USE)
      await t.sharing.card()
      let go = (): void => undefined
      // Asked before the cancel, and answered after it, as it stood then.
      t.answer.onAsk = () => {
        t.r.slow = new Promise((done) => (go = done))
        before = t.sharing.card()
      }
      let before: Promise<unknown> = Promise.resolve()
      expect(await t.sharing.cancelCard()).toMatchObject({ ok: true })
      t.r.slow = null
      const old = t.r.card
      t.r.card = null
      expect(await t.sharing.card()).toMatchObject({ step: 'unknown' })
      t.r.card = old
      go()
      await before
      t.r.card = null
      expect(await t.sharing.card()).toMatchObject({ step: 'unknown' })
    })

    it('says a card ended sharing, once this computer’s place at the relay went with it', async () => {
      const t = await enrolled()
      t.r.card = { status: 410, body: { error: REFUSED.retired } }
      expect(await t.sharing.card()).toEqual({ step: 'ended' })
    })

    it('asks the relay once for everyone who asks meanwhile', async () => {
      const t = await enrolled()
      let go = (): void => undefined
      t.r.slow = new Promise((done) => (go = done))
      const both = [t.sharing.card(), t.sharing.card()]
      go()
      await Promise.all(both)
      expect(t.r.asks.filter((a) => a === 'page card')).toHaveLength(1)
      await t.sharing.card()
      expect(t.r.asks.filter((a) => a === 'page card')).toHaveLength(2)
    })
  })

  describe('making one', () => {
    it('asks first, then shows the code in main’s window and never answers with it', async () => {
      const t = await enrolled()
      const result = await t.sharing.makeCard()
      expect(t.asked.at(-1)).toEqual({ kind: 'card', address: RELAY, replacing: false })
      expect(t.r.cardsSent).toEqual([{ key: expect.any(String), replaces: null }])
      expect(t.window.shown).toEqual([
        { code: expect.any(String), address: RELAY, madeOn: dayOf({ capturedAt: new Date(NOW).toISOString() }) },
      ])
      expect(result).toEqual({ ok: true, words: expect.any(String) })
      const { code } = t.window.shown[0] as CardShown
      expect(code).toHaveLength(34)
      for (const group of code.split('-')) expect(JSON.stringify(result)).not.toContain(group)
      expect(JSON.stringify(t.asked)).not.toContain(code)
    })

    it('says it replaces one, and replaces the one the relay had when it was asked', async () => {
      const t = await enrolled()
      t.r.card = standing(CARD)
      t.answer.onAsk = () => {
        t.r.card = standing(keyOf(201))
      }
      await t.sharing.makeCard()
      expect(t.asked.at(-1)).toEqual({ kind: 'card', address: RELAY, replacing: true })
      expect(t.r.cardsSent).toMatchObject([{ replaces: CARD }])
    })

    it.each(['no', 'timed-out', 'not-shown'] as const)('sends nothing on %s', async (says) => {
      const t = await enrolled()
      t.answer.says = says
      expect(await t.sharing.makeCard()).toEqual({ ok: false, words: notConfirmed('card', says) })
      expect(t.r.cardsSent).toEqual([])
      expect(t.window.shown).toEqual([])
    })

    it('asks nothing while a card is in use, or when the relay cannot say', async () => {
      const t = await enrolled()
      t.r.card = standing(CARD, USE)
      expect(await t.sharing.makeCard()).toMatchObject({ ok: false, words: expect.stringMatching(/has been used/) })
      t.r.card = null
      expect(await t.sharing.makeCard()).toMatchObject({ ok: false, words: expect.stringMatching(/could not say/) })
      const u = await setUp()
      expect(await u.sharing.makeCard()).toMatchObject({ ok: false })
      expect([...t.asked, ...u.asked].filter((a) => a.kind === 'card')).toEqual([])
      expect(t.r.cardsSent).toEqual([])
    })

    it.each([
      [REFUSED.cardInUse, /has been used/],
      [REFUSED.cardChanged, /Another recovery card was made/],
      ['something else', /refused the card/],
    ])('shows no card when the relay refuses it: %s', async (error, words) => {
      const t = await enrolled()
      t.r.takesCard = { status: 409, body: { error } }
      expect(await t.sharing.makeCard()).toEqual({ ok: false, words: expect.stringMatching(words) })
      expect(t.window.shown).toEqual([])
      expect(await t.sharing.card()).toMatchObject({ unfinished: null })
    })

    it('offers the same card again after no answer, asking nothing more, and shows it once taken', async () => {
      const t = await enrolled()
      t.r.takesCard = null
      expect(await t.sharing.makeCard()).toMatchObject({ ok: false })
      expect(t.window.shown).toEqual([])
      // The relay did take it: made, by its account, with nobody holding its code.
      t.r.card = standing(t.r.cardsSent[0]?.key ?? null)
      expect(await t.sharing.card()).toEqual({ step: 'made', unfinished: NOW + UNFINISHED_MS })
      expect(await t.sharing.makeCard()).toMatchObject({ ok: false })
      t.r.takesCard = { status: 204, body: null }
      expect(await t.sharing.makeCard()).toMatchObject({ ok: true })
      expect(new Set(t.r.cardsSent.map((c) => JSON.stringify(c))).size).toBe(1)
      expect(t.r.cardsSent).toHaveLength(3)
      expect(t.asked.filter((a) => a.kind === 'card')).toHaveLength(1)
      expect(t.window.shown).toHaveLength(1)
      // Let go of: the next is a new card, asked about again.
      expect(await t.sharing.card()).toEqual({ step: 'made', unfinished: null })
      await t.sharing.makeCard()
      expect(t.asked.filter((a) => a.kind === 'card')).toHaveLength(2)
      expect(t.r.cardsSent[3]?.key).not.toBe(t.r.cardsSent[0]?.key)
    })

    // Review of #341: its code would otherwise be in memory until the app was closed.
    it('lets go of an unfinished card nobody comes back to', async () => {
      const t = await enrolled()
      vi.useFakeTimers()
      try {
        t.r.takesCard = null
        await t.sharing.makeCard()
        vi.advanceTimersByTime(UNFINISHED_MS - 1)
        expect(await t.sharing.card()).toMatchObject({ unfinished: NOW + UNFINISHED_MS })
        vi.advanceTimersByTime(1)
        expect(await t.sharing.card()).toMatchObject({ unfinished: null })
        await t.sharing.makeCard()
        expect(t.asked.filter((a) => a.kind === 'card')).toHaveLength(2)
      } finally {
        vi.useRealTimers()
      }
    })

    it('lets go of it by the clock, when the computer slept past the time', async () => {
      const t = await enrolled()
      t.r.takesCard = null
      await t.sharing.makeCard()
      t.clock.at = NOW + UNFINISHED_MS
      expect(await t.sharing.card()).toMatchObject({ unfinished: null })
    })

    // Review of #341: left, its code stayed in memory for a relay nobody would ask again.
    it('lets go of it with the relay it was for', async () => {
      const t = await enrolled()
      t.r.takesCard = null
      await t.sharing.makeCard()
      expect(await t.sharing.setRelay('https://another.example')).toMatchObject({ ok: true })
      expect(await t.sharing.setRelay(RELAY)).toMatchObject({ ok: true })
      expect(await t.sharing.card()).toMatchObject({ unfinished: null })
    })

    it('lets go of an unfinished card the relay then refuses', async () => {
      const t = await enrolled()
      t.r.takesCard = null
      await t.sharing.makeCard()
      t.r.takesCard = { status: 409, body: { error: REFUSED.cardChanged } }
      expect(await t.sharing.makeCard()).toMatchObject({ ok: false })
      expect(await t.sharing.card()).toMatchObject({ unfinished: null })
    })

    // Review of #341: made first, a window that would not open left nobody with a card.
    it('opens its window before the relay is asked, and makes none when it will not open', async () => {
      const t = await enrolled()
      await t.sharing.makeCard()
      expect(t.r.asks.slice(-2)).toEqual(['open', 'page setCard'])
      t.window.opens = false
      expect(await t.sharing.makeCard()).toMatchObject({ ok: false, words: expect.stringMatching(/so none was made/) })
      expect(t.r.cardsSent).toHaveLength(1)
      // One being finished may be the relay's already: not said to have left the one before.
      t.window.opens = true
      t.r.takesCard = null
      await t.sharing.makeCard()
      t.window.opens = false
      expect(await t.sharing.makeCard()).toMatchObject({ ok: false, words: expect.stringMatching(/nobody has its code yet/) })
      expect(await t.sharing.card()).toMatchObject({ unfinished: NOW + UNFINISHED_MS })
    })

    // Review of #341: left open, the card before could be printed once it was void.
    it('gives back a card shown before only when the relay refused outright', async () => {
      const t = await enrolled()
      const comesTo = async (answer: RelayAnswer | null): Promise<boolean[]> => {
        t.r.takesCard = answer
        t.window.dropped = []
        await t.sharing.makeCard()
        return t.window.dropped
      }
      expect(await comesTo({ status: 422, body: { error: 'no' } })).toEqual([true])
      expect(await comesTo({ status: 409, body: { error: REFUSED.cardChanged } })).toEqual([false])
      expect(await comesTo({ status: 409, body: { error: REFUSED.cardInUse } })).toEqual([false])
      expect(await comesTo(null)).toEqual([false])
      expect(await comesTo({ status: 204, body: null })).toEqual([])
      // Sharing has ended: a card that does nothing is not offered to print again.
      expect(await comesTo({ status: 410, body: { error: REFUSED.retired } })).toEqual([false])
    })

    // Review of #341: finished later, that dialog would put a void card on paper.
    it('makes none while the card before is still being printed', async () => {
      const t = await enrolled()
      t.window.printing = true
      expect(await t.sharing.makeCard()).toEqual({ ok: false, words: expect.stringMatching(/still being printed.*still works/) })
      expect(t.r.cardsSent).toEqual([])
    })

    it('says nobody has the code when the window could not be drawn', async () => {
      const t = await enrolled()
      t.window.draws = false
      expect(await t.sharing.makeCard()).toEqual({
        ok: false,
        words: expect.stringMatching(/could not be shown, so nobody has its code/),
      })
    })
  })

  describe('cancelling one that was used', () => {
    it('asks with when it was used and when sharing ends, then cancels that use', async () => {
      const t = await enrolled()
      t.r.card = standing(CARD, USE)
      expect(await t.sharing.cancelCard()).toMatchObject({ ok: true })
      expect(t.asked.at(-1)).toEqual({
        kind: 'card-cancel',
        used: momentOf(USE.at),
        ends: momentOf(USE.endsAt),
      })
      expect(t.r.cancelled).toEqual([{ card: CARD, use: USE, viewers: [] }])
    })

    it.each(['no', 'timed-out', 'not-shown'] as const)('sends nothing on %s', async (says) => {
      const t = await enrolled()
      t.r.card = standing(CARD, USE)
      t.answer.says = says
      expect(await t.sharing.cancelCard()).toEqual({ ok: false, words: notConfirmed('card-cancel', says) })
      expect(t.r.cancelled).toEqual([])
    })

    it('asks nothing with none in use, or when the relay cannot say', async () => {
      const t = await enrolled()
      t.r.card = standing(CARD)
      expect(await t.sharing.cancelCard()).toMatchObject({ ok: false, words: expect.stringMatching(/No recovery card is in use/) })
      t.r.card = null
      expect(await t.sharing.cancelCard()).toMatchObject({ ok: false, words: expect.stringMatching(/could not say/) })
      expect(t.asked.filter((a) => a.kind === 'card-cancel')).toEqual([])
      expect(t.r.cancelled).toEqual([])
    })

    it('is said to have worked only when it did, each other way in words of its own', async () => {
      const others: CancelledCard[] = [
        { outcome: 'not-used' },
        { outcome: 'changed' },
        { outcome: 'unproven' },
        { outcome: 'unreachable' },
        { outcome: 'refused', status: 409 },
      ]
      const t = await enrolled()
      t.r.card = standing(CARD, USE)
      const said = new Set<string>()
      for (const cancels of others) {
        t.r.cancels = cancels
        const { ok, words } = await t.sharing.cancelCard()
        expect(ok).toBe(false)
        said.add(words)
      }
      expect(said.size).toBe(others.length)
    })
  })

  describe('what is kept of it, for a relay restored from a backup (KV-352)', () => {
    const cards = (t: Awaited<ReturnType<typeof enrolled>>) => t.viewers.cards.now()

    it('is its key and the relay it is for, and the one before it as void', async () => {
      const t = await enrolled()
      t.r.card = standing(CARD)
      await t.sharing.makeCard()
      await vi.waitFor(() =>
        expect(cards(t)).toEqual({
          current: { key: t.r.cardsSent[0]?.key, address: RELAY, usedAt: null },
          making: null,
          void: [{ key: CARD, address: RELAY, told: true }],
        }),
      )
      expect(await readFile(t.paths.viewers, 'utf8')).not.toContain(t.window.shown[0]?.code)
    })

    // Second review of #354: closed before the answer, the app would go by the card before.
    it('is that one is being made from before the relay is asked, and until it is known', async () => {
      const t = await enrolled()
      t.r.card = standing(CARD)
      t.r.takesCard = null
      let then: ReturnType<typeof cards> = null
      t.r.onCard = () => (then = cards(t))
      expect(await t.sharing.makeCard()).toMatchObject({ ok: false })
      const making = { key: t.r.cardsSent[0]?.key, address: RELAY, replaces: CARD, at: expect.any(Number) }
      expect(then).toEqual({ current: null, making, void: [] })
      expect(cards(t)).toEqual(then)
      // Not let go of for a refusal, which says nothing of the ask before it.
      t.r.takesCard = { status: 422, body: { error: 'no' } }
      await t.sharing.makeCard()
      // Past anything that was waiting to be written.
      await t.viewers.disagreed.clear()
      expect(cards(t)?.making).toEqual(making)
    })

    it('is nothing of one the relay says it has another than', async () => {
      for (const error of [REFUSED.cardChanged, REFUSED.cardInUse]) {
        const t = await enrolled()
        t.r.takesCard = { status: 409, body: { error } }
        await t.sharing.makeCard()
        await vi.waitFor(() => expect(cards(t)).toEqual({ current: null, making: null, void: [] }))
        // Nor when asked again for one with no answer: it says which it has.
        t.r.takesCard = null
        await t.sharing.makeCard()
        expect(cards(t)?.making).not.toBeNull()
        t.r.takesCard = { status: 409, body: { error } }
        await t.sharing.makeCard()
        await vi.waitFor(() => expect(cards(t)?.making).toBeNull())
      }
    })

    // Third review of #354: for a day, the good card was neither given back nor seen used.
    it('is that the one before is still good, once the relay refuses another outright', async () => {
      const t = await enrolled()
      await t.viewers.cards.made({ key: CARD, address: RELAY, replaces: null })
      const before = cards(t)
      t.r.card = standing(CARD)
      for (const [status, error] of [[401, REFUSED.notEnrolled], [409, REFUSED.keyInUse], [422, 'no']] as const) {
        t.r.takesCard = { status, body: { error } }
        expect(await t.sharing.makeCard()).toMatchObject({ ok: false })
        await vi.waitFor(() => expect(cards(t)).toEqual(before))
      }
      expect(t.r.cardsSent).toHaveLength(3)
    })

    it('is written first, or no card is asked for, and the one shown before is back', async () => {
      const t = await enrolled()
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const making = vi.spyOn(t.viewers.cards, 'making').mockRejectedValue(new Error('disk full'))
      expect(await t.sharing.makeCard()).toEqual({ ok: false, words: expect.stringMatching(/could not write down/) })
      expect(t.r.cardsSent).toEqual([])
      expect(t.window.dropped).toEqual([true])
      // One being finished may be the relay's already, so the one before is not.
      making.mockRestore()
      t.r.takesCard = null
      await t.sharing.makeCard()
      vi.spyOn(t.viewers.cards, 'making').mockRejectedValue(new Error('disk full'))
      t.window.dropped = []
      expect(await t.sharing.makeCard()).toMatchObject({ ok: false, words: expect.stringMatching(/could not write down/) })
      expect(t.window.dropped).toEqual([false])
      expect(await t.sharing.card()).toMatchObject({ unfinished: NOW + UNFINISHED_MS })
    })

    it('stops no card being made with a list that will not open, which gives none back', async () => {
      const t = await enrolled()
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      vi.spyOn(t.viewers.cards, 'making').mockRejectedValue(new Error('will not open'))
      vi.spyOn(t.viewers, 'status').mockReturnValue('unreadable')
      expect(await t.sharing.makeCard()).toMatchObject({ ok: true })
    })

    it('is that it is void once called off, though no answer came, and not when it was not', async () => {
      for (const [cancels, voids] of [
        [{ outcome: 'cancelled' }, [{ key: CARD, address: RELAY, told: true }]],
        [{ outcome: 'unreachable' }, [{ key: CARD, address: RELAY, told: false }]],
        // Called off by an ask whose answer was lost, or by a pass while the dialog was open.
        [{ outcome: 'not-used' }, [{ key: CARD, address: RELAY, told: true }]],
        [{ outcome: 'changed' }, [{ key: CARD, address: RELAY, told: false }]],
        [{ outcome: 'refused', status: 409 }, [{ key: CARD, address: RELAY, told: false }]],
        // Not shown to have been used by its own signature: nothing was asked, and it stays good.
        [{ outcome: 'unproven' }, []],
      ] as const) {
        const t = await enrolled()
        t.r.card = standing(CARD, USE)
        t.r.cancels = cancels
        await t.sharing.cancelCard()
        await vi.waitFor(() => expect(cards(t)).toEqual({ current: null, making: null, void: voids }))
      }
    })

    it('is when it was used, by its own signature, however main comes to ask', async () => {
      const pair = generateKeyPairSync('ed25519')
      const key = pair.publicKey.export({ format: 'jwk' }).x ?? ''
      const signature = sign(null, Buffer.from(cardUseBytes(USE.at), 'utf8'), pair.privateKey).toString('base64url')
      for (const ask of ['card', 'cancelCard'] as const) {
        const t = await enrolled()
        await t.viewers.cards.made({ key, address: RELAY, replaces: null })
        t.answer.says = 'no'
        t.r.card = standing(key, { ...USE, signature })
        await t.sharing[ask]()
        await vi.waitFor(() => expect(cards(t)?.current?.usedAt).toBe(USE.at))
      }
    })

    // Third review of #354: on paper by then, a restored relay could have it taken for never made.
    it('is that it was made from before its code is shown, which it is not when that is not written', async () => {
      const t = await enrolled()
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const made = vi.spyOn(t.viewers.cards, 'made').mockRejectedValue(new Error('disk full'))
      t.window.dropped = []
      expect(await t.sharing.makeCard()).toEqual({ ok: false, words: expect.stringMatching(/its code is not shown/) })
      expect(t.window.shown).toEqual([])
      expect(t.window.dropped).toEqual([false])
      // Still being made here, for the pass to settle from the relay, which has it.
      expect(cards(t)?.making?.key).toBe(t.r.cardsSent[0]?.key)
      // With a list that will not open, which gives no card back, it is shown.
      const status = vi.spyOn(t.viewers, 'status').mockReturnValue('unreadable')
      expect(await t.sharing.makeCard()).toMatchObject({ ok: true })
      expect(t.window.shown).toHaveLength(1)
      status.mockRestore()
      made.mockRestore()
      expect(await t.sharing.makeCard()).toMatchObject({ ok: true })
      expect(cards(t)).toMatchObject({ current: { key: t.r.cardsSent[2]?.key }, making: null })
    })

    it('is that it is void from before the relay is asked, and is cancelled all the same if not', async () => {
      const t = await enrolled()
      t.r.card = standing(CARD, USE)
      let then: ReturnType<typeof cards> = null
      t.r.onCard = () => (then = cards(t))
      expect(await t.sharing.cancelCard()).toMatchObject({ ok: true })
      expect(then).toMatchObject({ void: [{ key: CARD, address: RELAY, told: false }] })
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      vi.spyOn(t.viewers.cards, 'voided').mockRejectedValue(new Error('disk full'))
      expect(await t.sharing.cancelCard()).toMatchObject({ ok: true })
      expect(t.r.cancelled).toHaveLength(2)
    })

    // Third review of #354.
    it('is cancelled at the relay soon, though the write of it takes long', async () => {
      const t = await enrolled()
      t.r.card = standing(CARD, USE)
      vi.spyOn(t.viewers.cards, 'voided').mockReturnValueOnce(new Promise(() => undefined))
      vi.useFakeTimers()
      try {
        const cancelling = t.sharing.cancelCard()
        await vi.advanceTimersByTimeAsync(WRITE_FIRST_MS - 1)
        expect(t.r.cancelled).toEqual([])
        await vi.advanceTimersByTimeAsync(1)
        expect(await cancelling).toMatchObject({ ok: true })
        expect(t.r.cancelled).toHaveLength(1)
        // Written in time, it leaves no timer behind.
        await t.sharing.cancelCard()
        expect(vi.getTimerCount()).toBe(0)
      } finally {
        vi.useRealTimers()
      }
    })

    it('is used up before enrolling again, so the card that ended sharing is not given back', async () => {
      const t = await enrolled()
      await t.sharing.makeCard()
      await vi.waitFor(() => expect(cards(t)?.current).not.toBeNull())
      const key = t.r.cardsSent[0]?.key
      // The relay not answering, nothing is known of it: neither enrolled nor let go of.
      t.r.enrolled = null
      expect(await t.sharing.enrol('token')).toMatchObject({ ok: false })
      expect(cards(t)?.current?.key).toBe(key)
      t.r.over = true
      expect(await t.sharing.enrol('token')).toMatchObject({ ok: true })
      expect(cards(t)).toEqual({ current: null, making: null, void: [{ key, address: RELAY, told: true }] })
    })

    it('says nothing of how sharing ended with one card ever made', async () => {
      const t = await enrolled()
      const added = await t.viewers.add({ personId: PERSON, viewer: phone(1), name: 'Ana', painNote: false }, YES)
      if (!added.ok) throw new Error('not added')
      await t.viewers.confirm(added.viewer.shareId)
      t.r.over = true
      await t.sharing.status()
      expect(await t.sharing.access()).not.toHaveProperty('noGoodCard')
      await t.viewers.cards.made({ key: CARD, address: RELAY, replaces: null })
      expect(await t.sharing.access()).not.toHaveProperty('noGoodCard')
    })

    it('says that no card known here was good, once sharing is over, of someone still listed', async () => {
      const t = await enrolled()
      const approval = { personId: PERSON, viewer: phone(1), name: 'Ana', painNote: false }
      const added = await t.viewers.add(approval, YES)
      if (!added.ok) throw new Error('not added')
      await t.viewers.confirm(added.viewer.shareId)
      await t.viewers.cards.made({ key: CARD, address: RELAY, replaces: keyOf(201) })
      t.r.over = true
      await t.sharing.status()
      // A good one, and no use of it seen: it may have been, with this computer off (review of #354).
      expect(await t.sharing.access()).toMatchObject({ over: true, noGoodCard: 'not-seen' })
      // The card in the person's hand: they, or whoever has it, used it.
      await t.viewers.cards.used(CARD, USE.at)
      expect(await t.sharing.access()).not.toHaveProperty('noGoodCard')
      // Called off here, and the relay may never have heard (review of #354).
      await t.viewers.cards.voided(CARD, RELAY, false)
      expect(await t.sharing.access()).toMatchObject({ noGoodCard: 'unheard' })
      await t.viewers.cards.voided(CARD, RELAY, true)
      expect(await t.sharing.access()).toMatchObject({ over: true, noGoodCard: 'heard' })
      // Another relay's cards did nothing at this one (second review of #354).
      const elsewhere = 'https://before.example'
      await t.viewers.cards.voided(keyOf(202), elsewhere, false)
      await t.viewers.cards.made({ key: keyOf(203), address: elsewhere, replaces: null })
      expect(await t.sharing.access()).toMatchObject({ noGoodCard: 'heard' })
      // One the relay may have taken may be the one that was used.
      await t.viewers.cards.making({ key: keyOf(204), address: RELAY, replaces: null })
      expect(await t.sharing.access()).not.toHaveProperty('noGoodCard')
      await t.viewers.cards.settled(keyOf(204), 'not-made')
      expect(await t.sharing.access()).toMatchObject({ noGoodCard: 'heard' })
      // Not one left unfinished at another (third review of #354).
      await t.viewers.cards.making({ key: keyOf(205), address: elsewhere, replaces: null })
      expect(await t.sharing.access()).toMatchObject({ noGoodCard: 'heard' })
      await t.viewers.clear()
      expect(await t.sharing.access()).not.toHaveProperty('noGoodCard')
    })
  })

  // Review of #341: pressed on a line an hour old, just after the 72 hours.
  it('says sharing has ended, when it has, to a card made or cancelled too late', async () => {
    const t = await enrolled()
    const ENDED = { ok: false, words: expect.stringMatching(/has ended sharing with everyone/) }
    const retired = { status: 410, body: { error: REFUSED.retired } }
    t.r.card = retired
    expect(await t.sharing.makeCard()).toEqual(ENDED)
    expect(await t.sharing.cancelCard()).toEqual(ENDED)
    // Or as the question was open.
    t.r.card = standing(CARD, USE)
    t.r.cancels = { outcome: 'refused', status: 410 }
    expect(await t.sharing.cancelCard()).toEqual(ENDED)
    t.r.card = standing(CARD)
    t.r.takesCard = retired
    expect(await t.sharing.makeCard()).toEqual(ENDED)
  })

  // As removing someone is (review of #301): each of these is about ending shares.
  it('is made and cancelled with a second person here, and with a history that will not open', async () => {
    const people = [PERSON]
    const t = await enrolled({ people })
    people.push(SECOND)
    expect(await t.sharing.status()).toMatchObject({ step: 'not-offered', why: 'more-than-one' })
    expect(await t.sharing.makeCard()).toMatchObject({ ok: true })
    t.r.card = standing(CARD, USE)
    expect(await t.sharing.card()).toMatchObject({ step: 'used' })
    expect(await t.sharing.cancelCard()).toMatchObject({ ok: true })

    let opens = true
    const u = await enrolled({
      people: (() =>
        opens
          ? Promise.resolve([{ id: PERSON, name: 'Pat' }])
          : Promise.reject(new Error('not this key'))) as unknown as () => Promise<never>,
    })
    opens = false
    expect(await u.sharing.makeCard()).toMatchObject({ ok: true })
  })
})

describe('once a recovery card has ended every share (KV-342)', () => {
  /** Ana let in, Ben never confirmed, and then the relay says a card ended it all. */
  async function over() {
    const t = await enrolled()
    const ana = await t.viewers.add({ personId: PERSON, viewer: phone(1), name: 'Ana', painNote: false }, YES)
    if (!ana.ok) throw new Error('not added')
    await t.viewers.confirm(ana.viewer.shareId)
    await t.viewers.add({ personId: PERSON, viewer: phone(2), name: 'Ben', painNote: false }, YES)
    t.r.over = true
    return t
  }
  const names = (t: Awaited<ReturnType<typeof setUp>>) => t.viewers.list()?.map((v) => v.name)

  it('says so, and takes nobody off the list on the relay’s word', async () => {
    const t = await over()
    expect(await t.sharing.status()).toEqual({ step: 'ended', address: RELAY })
    expect(names(t)).toEqual(['Ana'])
    // Nor are the offers to show the person that list stopped by it (review of #343).
    const offers = [{ personId: PERSON }]
    expect(await t.sharing.access()).toMatchObject({ known: true, over: true, offers, viewers: [{ name: 'Ana' }] })
    t.r.over = false
    await t.sharing.status()
    expect(await t.sharing.access()).toMatchObject({ over: false, offers })
  })

  it('goes on offering the list while the relay does not answer, having last said it was not over', async () => {
    const t = await over()
    t.r.over = false
    t.r.enrolled = null
    expect(await t.sharing.status()).toMatchObject({ step: 'unreachable' })
    expect(await t.sharing.access()).toMatchObject({ over: false, offers: [{ personId: PERSON }] })
  })

  it('enrols nobody while anyone from before is listed, then starts with nobody', async () => {
    const t = await over()
    await t.sharing.status()
    expect(await t.sharing.enrol('token')).toEqual({ ok: false, words: expect.stringMatching(/Clear the list/) })
    expect(t.r.asks).not.toContain('page enrol')
    expect(await t.sharing.clearEnded()).toEqual({ ok: true })
    expect(t.asked.at(-1)).toEqual({ kind: 'clear', viewers: ['Ana'], address: RELAY })
    expect(await t.sharing.access()).toMatchObject({ known: true, viewers: [] })
    expect(await t.sharing.enrol('token')).toEqual({ ok: true, status: { step: 'ready', address: RELAY } })
  })

  it('asks the relay itself before enrolling over a list, whatever was last asked (review of #343)', async () => {
    const t = await over()
    // Nothing has asked where sharing stands since the card ended it.
    expect(await t.sharing.enrol('token')).toEqual({ ok: false, words: expect.stringMatching(/Clear the list/) })
    t.r.over = false
    t.r.enrolled = null
    expect(await t.sharing.enrol('token')).toEqual({ ok: false, words: expect.stringMatching(/did not answer/) })
    expect(t.r.asks).not.toContain('page enrol')
    // Not enrolled, and no card ended it: as before.
    t.r.enrolled = false
    expect(await t.sharing.enrol('token')).toMatchObject({ ok: true })
  })

  // The screen lists only those confirmed: held to anyone else, nothing on it would let go.
  it('is not held up by someone never confirmed, who is on no list to clear', async () => {
    const t = await enrolled()
    await t.viewers.add({ personId: PERSON, viewer: phone(2), name: 'Ben', painNote: false }, YES)
    t.r.over = true
    await t.sharing.status()
    expect(await t.sharing.enrol('token')).toMatchObject({ ok: true })
    expect(t.viewers.pending()).toEqual([])
  })

  it.each(['no', 'timed-out', 'not-shown'] as const)('clears nothing on %s', async (says) => {
    const t = await over()
    t.answer.says = says
    expect(await t.sharing.clearEnded()).toEqual({ ok: false, words: notConfirmed('clear', says) })
    expect(names(t)).toEqual(['Ana'])
  })

  it('clears nothing, and asks nobody, unless the relay says it again now', async () => {
    const t = await over()
    await t.sharing.status()
    const asked = t.asked.length
    t.r.over = false
    for (const enrolledNow of [true, false]) {
      t.r.enrolled = enrolledNow
      expect(await t.sharing.clearEnded()).toEqual({ ok: false, words: expect.stringMatching(/does not say now/) })
    }
    // Silence is said as that, with the way there is if it never answers again (review of #343).
    t.r.enrolled = null
    expect(await t.sharing.clearEnded()).toEqual({
      ok: false,
      words: expect.stringMatching(/^The relay did not answer, .+ Try again\. .+ gone for good, remove people one at a time/),
    })
    expect(t.asked).toHaveLength(asked)
    expect(names(t)).toEqual(['Ana'])
  })
})
