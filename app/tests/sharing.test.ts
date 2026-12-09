import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Keys } from '@kinvue/core/sync/protocol'
import type { TrustCipher } from '../main/cipher'
import { createDeviceKeyStore } from '../main/device-keys'
import type { DevicePairing, PairingState } from '../main/device-pairing'
import { createViewerStore } from '../main/device-viewers'
import { createRelayAddressStore } from '../main/relay-address'
import type { Enrolment, RelayAnswer, RelayClient } from '../main/relay-client'
import { createSharing } from '../main/sharing'

/**
 * The check-in device's sharing, joined up (KV-290): the real keys, viewer and address
 * stores, with a stand-in for the operating system's cipher, and stand-ins for the relay
 * client and the pairing, whose answers each test scripts.
 */

function cipher(state: { holds?: boolean; landed?: boolean } = {}) {
  const s = { holds: true, landed: true, ...state }
  const c: TrustCipher & { s: typeof s } = {
    s,
    get holdsKey() {
      return s.holds
    },
    get encrypts() {
      return s.holds && s.landed
    },
    available: () => true,
    lockedLooksLikeForeign: false,
    seal: (text) => Buffer.from(`v11:${text}`).toString('base64'),
    open: (sealed) => Buffer.from(sealed, 'base64').toString().replace(/^v11:/, ''),
    keyed: (sealed) => Buffer.from(sealed, 'base64').toString().startsWith('v11:'),
  }
  return c
}

const keyOf = (n: number): string => Buffer.alloc(32, n).toString('base64url')
const phone = (n: number): Keys => ({ key: keyOf(2 * n), receiveKey: keyOf(2 * n + 1) })

const PERSON = '4f1c2a7e-9b3d-4e5f-8a6b-1c2d3e4f5a6b'
const SECOND = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d'
const RELAY = 'https://relay.example'

/** The relay, as each test scripts it. */
function relay() {
  const r = {
    enrolled: false as boolean | null,
    enrolment: { outcome: 'enrolled' } as Enrolment,
    /** The viewers it holds, by signing key; null for no answer. */
    holds: [] as string[] | null,
    deliveriesAsked: 0,
    connected: [] as string[],
  }
  const client = (address: string): RelayClient => ({
    address,
    keys: () => Promise.resolve(phone(50)),
    enrolled: () => Promise.resolve(r.enrolled),
    enrol: () => {
      if (r.enrolment.outcome === 'enrolled') r.enrolled = true
      return Promise.resolve(r.enrolment)
    },
    deliveries: (): Promise<RelayAnswer | null> => {
      r.deliveriesAsked += 1
      return Promise.resolve(
        r.holds === null
          ? null
          : { status: 200, body: { viewers: r.holds.map((viewer) => ({ viewer })) } },
      )
    },
    openPairing: () => Promise.reject(new Error('the stand-in pairing does this')),
    pairing: () => Promise.reject(new Error('the stand-in pairing does this')),
    addPairingValue: () => Promise.reject(new Error('the stand-in pairing does this')),
    confirmPairing: () => Promise.reject(new Error('the stand-in pairing does this')),
    closePairing: () => Promise.reject(new Error('the stand-in pairing does this')),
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
    polled: code,
    confirmed: { step: 'confirmed', viewer: phone(1) } as PairingState,
    closed: { step: 'closed', reason: 'cancelled', words: 'Closed.' } as PairingState,
    confirms: 0,
    /** Called as the confirmation is sent, to see what is kept at that moment. */
    onConfirm: (): void => undefined,
  }
  const pair: DevicePairing = {
    state: () => p.state,
    viewer: () => (p.state.step === 'code' ? p.viewer : null),
    open: () => Promise.resolve((p.state = open)),
    poll: () => Promise.resolve((p.state = p.polled)),
    confirm: () => {
      p.confirms += 1
      p.onConfirm()
      return Promise.resolve((p.state = p.confirmed))
    },
    close: () => Promise.resolve((p.state = p.closed)),
  }
  return { p, pair }
}

const dirs: string[] = []
async function setUp(
  options: {
    os?: ReturnType<typeof cipher>
    people?: string[] | (() => Promise<never>)
  } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'kinvue-sharing-'))
  dirs.push(dir)
  const os = options.os ?? cipher()
  const people = options.people ?? [PERSON]
  const peopleNow = (): Promise<Array<{ id: string }>> =>
    typeof people === 'function' ? people() : Promise.resolve(people.map((id) => ({ id })))
  const paths = {
    keys: join(dir, 'device-keys.json'),
    viewers: join(dir, 'viewers.json'),
    relay: join(dir, 'relay.json'),
  }
  const keys = createDeviceKeyStore(paths.keys, os)
  const viewers = createViewerStore(paths.viewers, os, {
    isPerson: async (id) => (await peopleNow()).some((p) => p.id === id),
  })
  const address = createRelayAddressStore(paths.relay, os)
  const { r, client } = relay()
  const { p, pair } = pairing()
  const sharing = createSharing({
    keys,
    viewers,
    relay: address,
    people: peopleNow,
    connect: (to) => {
      r.connected.push(to)
      return client(to)
    },
    pair: () => pair,
  })
  return { sharing, keys, viewers, address, r, p, paths, os }
}
afterEach(async () => {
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

describe('where sharing stands', () => {
  it('is not offered where the operating system holds no key, and makes nothing', async () => {
    const t = await setUp({ os: cipher({ holds: false }) })
    expect(await t.sharing.status()).toMatchObject({ step: 'not-offered', why: 'no-key-store' })
    expect(await t.sharing.setRelay(RELAY)).toMatchObject({ ok: false, words: /keeps no key/ })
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
    expect(await t.sharing.setRelay(RELAY)).toMatchObject({ ok: false, words: /More than one person/ })
    expect(await exists(t.paths.keys)).toBe(false)
    await expect(t.sharing.open()).rejects.toThrow(/More than one person/)
  })

  it('stops a pairing from opening once a second person is added mid-setup', async () => {
    const people = [PERSON]
    const t = await enrolled({ people })
    people.push(SECOND)
    expect(await t.sharing.status()).toMatchObject({ step: 'not-offered', why: 'more-than-one' })
    await expect(t.sharing.open()).rejects.toThrow(/More than one person/)
  })

  it('says the history will not open, rather than throwing, when the people cannot be read', async () => {
    const t = await setUp({ people: () => Promise.reject(new Error('not this key')) })
    expect(await t.sharing.status()).toMatchObject({ step: 'will-not-open', words: /history will not open/ })
  })

  it('asks for a relay first, and asks the relay nothing until there is one', async () => {
    const t = await setUp()
    expect(await t.sharing.status()).toEqual({ step: 'no-relay' })
    expect(t.r.connected).toEqual([])
  })

  it('says a keys file that will not open, and sets nothing up over it', async () => {
    const t = await setUp()
    await writeFile(t.paths.keys, 'not a keys file')
    expect(await t.sharing.status()).toMatchObject({ step: 'will-not-open', words: /sharing keys will not open/ })
    expect(await t.sharing.setRelay(RELAY)).toMatchObject({ ok: false })
    expect(await readFile(t.paths.keys, 'utf8')).toBe('not a keys file')
    expect(await exists(t.paths.relay)).toBe(false)
  })

  it('says a list of viewers that will not open as “cannot tell”, never as nobody', async () => {
    const t = await setUp()
    await writeFile(t.paths.viewers, 'not a list')
    expect(await t.sharing.status()).toMatchObject({ step: 'will-not-open', words: /cannot tell who has access/ })
    expect(await t.sharing.access()).toMatchObject({ known: false, words: /cannot tell who has access/ })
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

describe('setting up', () => {
  it('makes the device’s keys when the relay is first kept, then keeps the relay sealed', async () => {
    const t = await setUp()
    expect(await exists(t.paths.keys)).toBe(false)
    expect(await t.sharing.setRelay(' https://relay.example ')).toMatchObject({ ok: true })
    expect(t.keys.status()).toBe('ready')
    expect(t.address.address()).toBe(RELAY)
    const file = JSON.parse(await readFile(t.paths.relay, 'utf8')) as { sealed: string }
    expect(await readFile(t.paths.relay, 'utf8')).not.toContain('relay.example')
    expect(t.os.open(file.sealed)).toBe(JSON.stringify({ address: RELAY }))
  })

  it('makes no keys for an address that is not one, and says why', async () => {
    const t = await setUp()
    expect(await t.sharing.setRelay('http://relay.example')).toMatchObject({ ok: false, words: /https:\/\// })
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
      JSON.stringify({ version: 1, sealed: t.os.seal(JSON.stringify({ address: 'http://relay.example' })) }),
    )
    const u = await setUp({ os: t.os })
    await writeFile(u.paths.keys, await readFile(t.paths.keys, 'utf8'))
    await writeFile(u.paths.relay, await readFile(t.paths.relay, 'utf8'))
    expect(await u.sharing.status()).toMatchObject({ step: 'will-not-open', words: /https:\/\/.*Set the relay's address again/s })
    expect(u.r.connected).toEqual([])
    expect(await u.sharing.setRelay(RELAY)).toMatchObject({ ok: true })
    expect(u.address.address()).toBe(RELAY)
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

  it('refuses what is not text, as a call the screen would never make', async () => {
    const t = await setUp()
    await expect(t.sharing.setRelay(7)).rejects.toThrow(/needs an address/)
    await expect(t.sharing.enrol(null)).rejects.toThrow(/needs a token/)
  })
})

describe('a pairing, and the viewer it keeps (KV-286’s order)', () => {
  it('keeps the viewer before confirming, and lists them once the relay took them', async () => {
    const t = await enrolled()
    expect(await t.sharing.open()).toEqual({ step: 'waiting', pairing: 'p-1', expiresAt: 1 })
    expect(await t.sharing.poll()).toMatchObject({ step: 'code', code: '123 456' })
    // What is kept at the moment the confirmation goes out: the viewer, pending (KV-286).
    let whenSent: unknown = null
    t.p.onConfirm = () => {
      whenSent = { pending: t.viewers.pending(), list: t.viewers.list() }
    }
    const result = await t.sharing.approve({ personId: PERSON, name: 'Ana', painNote: true })
    expect(result).toEqual({ ok: true, pairing: { step: 'confirmed' } })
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
    expect(await t.sharing.close('cancelled')).toEqual({ step: 'confirmed' })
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

  it('approves nothing before there is a code', async () => {
    const t = await enrolled()
    await t.sharing.open()
    await expect(t.sharing.approve({ personId: PERSON, name: 'Ana', painNote: false })).rejects.toThrow(/no code yet/)
  })

  it('refuses an approval or a reason that is not one', async () => {
    const t = await enrolled()
    await t.sharing.open()
    await t.sharing.poll()
    await expect(t.sharing.approve({ personId: PERSON, name: 'Ana' })).rejects.toThrow(/malformed/)
    await expect(t.sharing.approve('yes')).rejects.toThrow(/malformed/)
    await expect(t.sharing.close('whatever')).rejects.toThrow(/malformed/)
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
      viewers: [
        {
          shareId: expect.any(String),
          personId: PERSON,
          name: 'Ana',
          painNote: false,
          approvedAt: expect.any(String),
        },
      ],
    })
  })
})

describe('settling viewers left pending', () => {
  /** A viewer kept and never confirmed: what a crash between the two would leave. */
  async function leftPending(t: Awaited<ReturnType<typeof setUp>>, n: number, name: string) {
    const added = await t.viewers.add({ personId: PERSON, viewer: phone(n), name, painNote: false })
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

  it('asks the relay nothing when nobody is pending', async () => {
    const t = await enrolled()
    const before = t.r.deliveriesAsked
    await t.sharing.status()
    expect(t.r.deliveriesAsked).toBe(before)
  })
})

describe('whether a person has viewers (for removing them)', () => {
  it('says yes for one confirmed or pending, no for anyone else, and null when it cannot tell', async () => {
    const t = await enrolled()
    expect(await t.sharing.holdsViewersFor(PERSON)).toBe(false)
    await t.viewers.add({ personId: PERSON, viewer: phone(2), name: 'Ben', painNote: false })
    expect(await t.sharing.holdsViewersFor(PERSON)).toBe(true)
    expect(await t.sharing.holdsViewersFor(SECOND)).toBe(false)

    const u = await setUp()
    await writeFile(u.paths.viewers, 'not a list')
    expect(await u.sharing.holdsViewersFor(PERSON)).toBeNull()
  })
})
