import { describe, expect, it } from 'vitest'
import {
  ANSWER_WAIT_MS,
  JOIN_POLL_MS,
  PAIRING_TTL_MS,
  REFUSED,
  REQUEST_WINDOW_MS,
  type Keys,
} from '@kinvue/core/sync/protocol'
import { DEVICE, PAIRING, VIEWER } from '@kinvue/core/sync/vectors'
import {
  type ClosedReason,
  closedWords,
  createDevicePairing,
  type DevicePairing,
  REVEAL_WAIT_MS,
  viewersAtRelay,
} from '../main/device-pairing'
import type { RelayAnswer, RelayClient } from '../main/relay-client'

/**
 * The check-in device's half of a pairing (KV-283), against a stand-in relay client: what
 * it keeps, what it checks, the code it derives, and every way it closes. The keys, values
 * and code are core's vectors, so the code here is the one every app derives.
 * `device-pairing-relay.test.ts` runs it against the real relay with a viewer's side.
 */

const ID = PAIRING.pairing
const ADDRESS = 'https://relay.example'
const T0 = 1_000_000
const EXPIRES = T0 + PAIRING_TTL_MS

const keysOf = (v: { key: string; receiveKey: string }): Keys => ({
  key: v.key,
  receiveKey: v.receiveKey,
})

/** The viewer the relay reports: the vector viewer, with its commitment and value. */
const joined = (value: string | null = null, changes: Record<string, unknown> = {}) => ({
  pairing: ID,
  expiresAt: EXPIRES,
  viewer: { ...keysOf(VIEWER), commitment: PAIRING.commitment, value, ...changes },
})

type Script = (RelayAnswer | null)[]
const ok = (status: number, body: unknown = null): RelayAnswer => ({ status, body })

/** A relay client whose every call answers from its own script, recording what was asked. */
function standIn(scripts: Partial<Record<keyof RelayClient, Script>> = {}) {
  const asked: string[] = []
  const answer = (name: keyof RelayClient, detail = '') => {
    asked.push(detail === '' ? name : `${name} ${detail}`)
    const script = scripts[name]
    if (script === undefined || script.length === 0) {
      throw new Error(`${name} asked more than the test answers`)
    }
    return Promise.resolve(script.shift() ?? null)
  }
  const client: RelayClient = {
    address: ADDRESS,
    keys: () => Promise.resolve(keysOf(DEVICE)),
    enrolled: () => Promise.reject(new Error('not asked here')),
    enrol: () => Promise.reject(new Error('not asked here')),
    deliveries: () => answer('deliveries'),
    openPairing: () => answer('openPairing'),
    pairing: (id) => answer('pairing', id),
    addPairingValue: (id, value) => answer('addPairingValue', `${id} ${value}`),
    confirmPairing: (id) => answer('confirmPairing', id),
    closePairing: (id) => answer('closePairing', id),
    endViewer: () => Promise.reject(new Error('not asked here')),
    postEnvelopes: () => Promise.reject(new Error('not asked here')),
    putBack: () => Promise.reject(new Error('the outbox does this')),
    setCard: () => Promise.reject(new Error('not asked here')),
    dropCard: () => Promise.reject(new Error('the outbox does this')),
    card: () => Promise.reject(new Error('not asked here')),
    cancelCard: () => Promise.reject(new Error('not asked here')),
  }
  return { client, asked }
}

const opened = ok(201, { pairing: ID, expiresAt: EXPIRES })

/** A pairing over `client`, with its clock at `clock.at` and the vector device value. */
function pairingOver(client: RelayClient, clock = { at: T0 }) {
  let made = 0
  const pairing = createDevicePairing({
    client,
    now: () => clock.at,
    random: () => {
      made += 1
      return PAIRING.deviceValue
    },
  })
  return { pairing, clock, made: () => made }
}

const closedAs = async (p: DevicePairing, reason: ClosedReason): Promise<void> => {
  expect(p.state()).toMatchObject({ step: 'closed', reason })
  await expect(p.confirm()).rejects.toThrow('no code')
}

describe('opening', () => {
  it('opens a pairing, waiting for a viewer', async () => {
    const { client } = standIn({ openPairing: [opened] })
    const { pairing } = pairingOver(client)
    expect(pairing.state()).toEqual({ step: 'none' })
    expect(await pairing.open()).toEqual({ step: 'waiting', pairing: ID, expiresAt: EXPIRES })
  })

  it('is unreachable with no answer, and refused with any other', async () => {
    const none = pairingOver(standIn({ openPairing: [null] }).client).pairing
    expect(await none.open()).toMatchObject({ step: 'closed', reason: 'unreachable' })
    for (const answer of [ok(500), ok(201, { pairing: 'nope', expiresAt: 1 }), ok(201, null)]) {
      const p = pairingOver(standIn({ openPairing: [answer] }).client).pairing
      expect(await p.open()).toMatchObject({ step: 'closed', reason: 'refused' })
    }
  })

  it('reads the relay’s refusal: a drifted clock, and a device it does not know (review of #285)', async () => {
    const clock = pairingOver(standIn({ openPairing: [ok(401, { error: REFUSED.clock })] }).client).pairing
    expect(await clock.open()).toMatchObject({ step: 'closed', reason: 'clock' })
    const unknown = pairingOver(standIn({ openPairing: [ok(401, { error: REFUSED.notEnrolled })] }).client).pairing
    expect(await unknown.open()).toMatchObject({ step: 'closed', reason: 'not-enrolled' })
    // KV-340: said for what it is, since cancelling the card is what lets anyone be added.
    const card = pairingOver(standIn({ openPairing: [ok(409, { error: REFUSED.cardInUse })] }).client).pairing
    expect(await card.open()).toMatchObject({ step: 'closed', reason: 'card-in-use' })
    // Review of #341: with what to do about it, not a status.
    const full = pairingOver(standIn({ openPairing: [ok(409, { error: REFUSED.full })] }).client).pairing
    expect(await full.open()).toMatchObject({ reason: 'full', words: expect.stringMatching(/400 people at most.*Remove someone/) })
    const other = pairingOver(standIn({ openPairing: [ok(403, { error: 'for the check-in device' })] }).client).pairing
    const state = await other.open()
    expect(state).toMatchObject({ step: 'closed', reason: 'refused' })
    // Nothing was opened, so nothing is said to have been closed.
    expect('words' in state ? state.words : '').not.toMatch(/closed/)
  })

  it('takes an end up to its time, and the relay clock’s allowance, from now', async () => {
    const latest = T0 + PAIRING_TTL_MS + REQUEST_WINDOW_MS
    const { client } = standIn({ openPairing: [ok(201, { pairing: ID, expiresAt: latest })] })
    expect(await pairingOver(client).pairing.open()).toMatchObject({ step: 'waiting', expiresAt: latest })
  })

  it('refuses an end past that, and closes the pairing it was given (review of #285)', async () => {
    const { client, asked } = standIn({
      openPairing: [ok(201, { pairing: ID, expiresAt: T0 + PAIRING_TTL_MS + REQUEST_WINDOW_MS + 1 })],
      closePairing: [ok(204)],
    })
    expect(await pairingOver(client).pairing.open()).toMatchObject({ step: 'closed', reason: 'refused' })
    expect(asked).toEqual(['openPairing', `closePairing ${ID}`])
  })

  it('opens no second while one is open', async () => {
    const { client, asked } = standIn({ openPairing: [opened] })
    const { pairing } = pairingOver(client)
    await pairing.open()
    await expect(pairing.open()).rejects.toThrow('close it first')
    expect(asked).toEqual(['openPairing'])
  })
})

describe('a viewer joining', () => {
  it('waits, and makes no value, while nobody has joined', async () => {
    const { client } = standIn({ openPairing: [opened], pairing: [ok(200, { pairing: ID, expiresAt: EXPIRES, viewer: null })] })
    const { pairing, made } = pairingOver(client)
    await pairing.open()
    expect(await pairing.poll()).toMatchObject({ step: 'waiting' })
    expect(made()).toBe(0)
  })

  it('keeps who joined, then makes its value and sends it', async () => {
    const { client, asked } = standIn({
      openPairing: [opened],
      pairing: [ok(200, joined())],
      addPairingValue: [ok(204)],
    })
    const { pairing, made } = pairingOver(client)
    await pairing.open()
    expect(await pairing.poll()).toEqual({ step: 'joined', pairing: ID, expiresAt: EXPIRES })
    expect(made()).toBe(1)
    expect(asked).toEqual(['openPairing', `pairing ${ID}`, `addPairingValue ${ID} ${PAIRING.deviceValue}`])
  })

  it('sends the same value again until the relay has it, and makes no other', async () => {
    const { client, asked } = standIn({
      openPairing: [opened],
      pairing: [ok(200, joined()), ok(200, joined())],
      addPairingValue: [null, ok(204)],
    })
    const { pairing, made } = pairingOver(client)
    await pairing.open()
    expect(await pairing.poll()).toMatchObject({ step: 'joined' })
    expect(await pairing.poll()).toMatchObject({ step: 'joined' })
    expect(made()).toBe(1)
    expect(asked.filter((a) => a.startsWith('addPairingValue'))).toEqual([
      `addPairingValue ${ID} ${PAIRING.deviceValue}`,
      `addPairingValue ${ID} ${PAIRING.deviceValue}`,
    ])
  })

  it('closes as refused when the first it hears of a viewer has them revealed (review of #285)', async () => {
    const { client, asked } = standIn({
      openPairing: [opened],
      pairing: [ok(200, joined(PAIRING.viewerValue))],
      closePairing: [ok(204)],
    })
    const { pairing, made } = pairingOver(client)
    await pairing.open()
    expect(await pairing.poll()).toMatchObject({ step: 'closed', reason: 'refused' })
    expect(made()).toBe(0)
    expect(asked.some((a) => a.startsWith('addPairingValue'))).toBe(false)
  })

  it.each([
    [400, { error: 'bad' }, 'refused'],
    [401, { error: REFUSED.clock }, 'clock'],
    [401, { error: REFUSED.notEnrolled }, 'not-enrolled'],
    [403, { error: 'for the check-in device' }, 'refused'],
    [409, { error: 'conflict' }, 'refused'],
    [429, { error: 'too many attempts' }, 'refused'],
  ] as const)('closes on a %i to its read, not waiting it out (review of #285)', async (status, body, reason) => {
    const { client, asked } = standIn({
      openPairing: [opened],
      pairing: [ok(status, body)],
      closePairing: [ok(204)],
    })
    const { pairing } = pairingOver(client)
    await pairing.open()
    expect(await pairing.poll()).toMatchObject({ step: 'closed', reason })
    expect(asked.at(-1)).toBe(`closePairing ${ID}`)
  })

  it('closes as refused when the relay refuses its value', async () => {
    const { client, asked } = standIn({
      openPairing: [opened],
      pairing: [ok(200, joined())],
      addPairingValue: [ok(409, { error: 'its value is added already' })],
      closePairing: [ok(204)],
    })
    const { pairing } = pairingOver(client)
    await pairing.open()
    expect(await pairing.poll()).toMatchObject({ step: 'closed', reason: 'refused' })
    expect(asked).toContain(`closePairing ${ID}`)
  })

  it.each([
    ['not an object', 'x'],
    ['another pairing', { pairing: 'ABCDEFGHJK', expiresAt: EXPIRES, viewer: null }],
    ['a viewer with no commitment', joined(null, { commitment: 'nope' })],
    ['a viewer with a key that is not one', joined(null, { key: 'short' })],
    ['a value that is not one', joined('short')],
  ])('closes as refused on an answer that is %s', async (_, body) => {
    const { client } = standIn({
      openPairing: [opened],
      pairing: [ok(200, body)],
      closePairing: [ok(204)],
    })
    const { pairing } = pairingOver(client)
    await pairing.open()
    expect(await pairing.poll()).toMatchObject({ step: 'closed', reason: 'refused' })
  })
})

describe('the reveal and the code', () => {
  /** A pairing a viewer has joined and the device has sent its value to. */
  async function sent(more: Partial<Record<keyof RelayClient, Script>> = {}) {
    const { client, asked } = standIn({
      openPairing: [opened],
      addPairingValue: [ok(204)],
      closePairing: [ok(204)],
      ...more,
      pairing: [ok(200, joined()), ...(more.pairing ?? [])],
    })
    const p = pairingOver(client)
    await p.pairing.open()
    expect(await p.pairing.poll()).toMatchObject({ step: 'joined' })
    return { ...p, asked }
  }

  it('derives the code from all four keys and both values: the vectors’ code', async () => {
    const { pairing } = await sent({ pairing: [ok(200, joined(PAIRING.viewerValue))] })
    expect(await pairing.poll()).toEqual({
      step: 'code',
      pairing: ID,
      expiresAt: EXPIRES,
      code: PAIRING.shown,
    })
  })

  it('derives it from its own value, whatever value the relay hands back', async () => {
    const lying = { ...joined(PAIRING.viewerValue), deviceValue: PAIRING.viewerValue }
    const { pairing } = await sent({ pairing: [ok(200, lying)] })
    expect(await pairing.poll()).toMatchObject({ step: 'code', code: PAIRING.shown })
  })

  it('closes on a reveal that does not open the kept commitment', async () => {
    const { pairing, asked } = await sent({ pairing: [ok(200, joined(PAIRING.deviceValue))] })
    await pairing.poll()
    await closedAs(pairing, 'reveal-mismatch')
    expect(asked).toContain(`closePairing ${ID}`)
  })

  it.each([
    ['another commitment', joined(PAIRING.viewerValue, { commitment: 'a'.repeat(64) })],
    ['another signing key', joined(PAIRING.viewerValue, { key: DEVICE.key })],
    ['another receiving key', joined(PAIRING.viewerValue, { receiveKey: DEVICE.receiveKey })],
    ['nobody', { pairing: ID, expiresAt: EXPIRES, viewer: null }],
  ])('closes when the relay then reports %s', async (_, body) => {
    // Checked against what was kept before the value went, never against what is read now:
    // the reveal here opens the commitment it comes with.
    const { pairing } = await sent({ pairing: [ok(200, body)] })
    await pairing.poll()
    await closedAs(pairing, 'changed')
  })

  it('sends its value again while no reveal has come', async () => {
    const { pairing, asked, made } = await sent({
      pairing: [ok(200, joined())],
      addPairingValue: [ok(204), ok(204)],
    })
    expect(await pairing.poll()).toMatchObject({ step: 'joined' })
    expect(made()).toBe(1)
    expect(asked.filter((a) => a.startsWith('addPairingValue'))).toHaveLength(2)
  })

  it('waits through no answer, and through a server error', async () => {
    const { pairing } = await sent({ pairing: [null, ok(503)] })
    expect(await pairing.poll()).toMatchObject({ step: 'joined' })
    expect(await pairing.poll()).toMatchObject({ step: 'joined' })
  })
})

describe('a stall, handled as a mismatch (KV-276)', () => {
  async function sentAt(clock: { at: number }, more: Script = []) {
    const { client, asked } = standIn({
      openPairing: [opened],
      pairing: [ok(200, joined()), ...more],
      addPairingValue: [ok(204), ok(204), ok(204)],
      closePairing: [ok(204)],
    })
    const p = pairingOver(client, clock)
    await p.pairing.open()
    await p.pairing.poll()
    return { ...p, asked }
  }

  it('waits three requests and a viewer’s poll for the reveal, inside the pairing’s time (review of #285)', () => {
    expect(REVEAL_WAIT_MS).toBe(3 * ANSWER_WAIT_MS + JOIN_POLL_MS)
    expect(REVEAL_WAIT_MS).toBeLessThan(PAIRING_TTL_MS)
  })

  it('reads a 404 to the first send of its value as expired: the viewer cannot have a code (review of #285)', async () => {
    const { client } = standIn({
      openPairing: [opened],
      pairing: [ok(200, joined())],
      addPairingValue: [ok(404, { error: 'no such pairing' })],
      closePairing: [ok(404)],
    })
    const { pairing } = pairingOver(client)
    await pairing.open()
    await pairing.poll()
    await closedAs(pairing, 'expired')
  })

  it('reads a 404 after a send with no answer as a stall: the relay may have taken it', async () => {
    const { client } = standIn({
      openPairing: [opened],
      pairing: [ok(200, joined()), ok(200, joined())],
      addPairingValue: [null, ok(404, { error: 'no such pairing' })],
      closePairing: [ok(404)],
    })
    const { pairing } = pairingOver(client)
    await pairing.open()
    await pairing.poll()
    await pairing.poll()
    await closedAs(pairing, 'stalled')
  })

  it('starts the stall clock at a send a server error answered: the relay may have taken it', async () => {
    const clock = { at: T0 }
    const { client } = standIn({
      openPairing: [opened],
      pairing: [ok(200, joined()), ok(200, joined())],
      addPairingValue: [ok(503), ok(204)],
      closePairing: [ok(204)],
    })
    const { pairing } = pairingOver(client, clock)
    await pairing.open()
    // A server error may have taken it: the clock starts at this first send.
    await pairing.poll()
    clock.at = T0 + REVEAL_WAIT_MS
    expect(await pairing.poll()).toMatchObject({ step: 'closed', reason: 'stalled' })
  })

  it('closes once no reveal has come in REVEAL_WAIT_MS, and says so', async () => {
    const clock = { at: T0 }
    const { pairing, asked } = await sentAt(clock, [ok(200, joined())])
    clock.at = T0 + REVEAL_WAIT_MS - 1
    expect(await pairing.poll()).toMatchObject({ step: 'joined' })
    clock.at = T0 + REVEAL_WAIT_MS
    expect(await pairing.poll()).toMatchObject({ step: 'closed', reason: 'stalled' })
    expect(asked.at(-1)).toBe(`closePairing ${ID}`)
  })

  it('counts from when the value was first sent, not from the last time', async () => {
    const clock = { at: T0 }
    const { client } = standIn({
      openPairing: [opened],
      pairing: [ok(200, joined()), ok(200, joined())],
      addPairingValue: [null, ok(204)],
      closePairing: [ok(204)],
    })
    const { pairing } = pairingOver(client, clock)
    await pairing.open()
    await pairing.poll()
    clock.at = T0 + REVEAL_WAIT_MS / 2
    await pairing.poll()
    clock.at = T0 + REVEAL_WAIT_MS
    expect(await pairing.poll()).toMatchObject({ step: 'closed', reason: 'stalled' })
  })

  it('reads a pairing that ended after the value went as a stall', async () => {
    const { pairing } = await sentAt({ at: T0 }, [ok(404, { error: 'no such pairing' })])
    await pairing.poll()
    await closedAs(pairing, 'stalled')
  })

  it('reads one that ended before anyone joined as expired', async () => {
    const { client } = standIn({
      openPairing: [opened],
      pairing: [ok(404, { error: 'no such pairing' })],
      closePairing: [ok(404)],
    })
    const { pairing } = pairingOver(client)
    await pairing.open()
    await pairing.poll()
    await closedAs(pairing, 'expired')
  })

  it('reads its own clock past the pairing’s end as expired, before anyone joined', async () => {
    const clock = { at: T0 }
    const { client, asked } = standIn({ openPairing: [opened], closePairing: [ok(204)] })
    const { pairing } = pairingOver(client, clock)
    await pairing.open()
    clock.at = EXPIRES
    await pairing.poll()
    await closedAs(pairing, 'expired')
    expect(asked).toEqual(['openPairing', `closePairing ${ID}`])
  })

  it('never opens another by itself', async () => {
    const clock = { at: T0 }
    const { pairing, asked } = await sentAt(clock)
    clock.at = T0 + REVEAL_WAIT_MS
    await pairing.poll()
    await pairing.poll()
    expect(asked.filter((a) => a === 'openPairing')).toHaveLength(1)
    expect(pairing.state()).toMatchObject({ step: 'closed', reason: 'stalled' })
  })
})

describe('confirming', () => {
  async function coded(more: Partial<Record<keyof RelayClient, Script>> = {}) {
    const { client, asked } = standIn({
      openPairing: [opened],
      pairing: [ok(200, joined()), ok(200, joined(PAIRING.viewerValue))],
      addPairingValue: [ok(204)],
      closePairing: [ok(204)],
      ...more,
    })
    const p = pairingOver(client)
    await p.pairing.open()
    await p.pairing.poll()
    expect(await p.pairing.poll()).toMatchObject({ step: 'code' })
    return { ...p, asked }
  }

  it('is refused until there is a code, and asks the relay nothing', async () => {
    const { client, asked } = standIn({
      openPairing: [opened],
      pairing: [ok(200, joined())],
      addPairingValue: [ok(204)],
    })
    const { pairing } = pairingOver(client)
    await expect(pairing.confirm()).rejects.toThrow('no code')
    await pairing.open()
    await expect(pairing.confirm()).rejects.toThrow('no code')
    // Joined, the value sent, and no reveal yet: still nothing to compare.
    expect(await pairing.poll()).toMatchObject({ step: 'joined' })
    await expect(pairing.confirm()).rejects.toThrow('no code')
    expect(asked.filter((a) => a.startsWith('confirmPairing'))).toEqual([])
  })

  it('gives the joined viewer’s keys only once there is a code, for the list to keep (KV-290)', async () => {
    const { client } = standIn({
      openPairing: [opened],
      pairing: [ok(200, joined()), ok(200, joined(PAIRING.viewerValue))],
      addPairingValue: [ok(204)],
      confirmPairing: [ok(204)],
    })
    const { pairing } = pairingOver(client)
    expect(pairing.viewer()).toBeNull()
    await pairing.open()
    expect(pairing.viewer()).toBeNull()
    // Joined, the value sent, no reveal yet: nothing for the person to approve.
    expect(await pairing.poll()).toMatchObject({ step: 'joined' })
    expect(pairing.viewer()).toBeNull()
    expect(await pairing.poll()).toMatchObject({ step: 'code' })
    expect(pairing.viewer()).toEqual(keysOf(VIEWER))
    // A copy of the keys alone: neither the commitment nor the value.
    expect(Object.keys(pairing.viewer() ?? {})).toEqual(['key', 'receiveKey'])
    await pairing.confirm()
    expect(pairing.viewer()).toBeNull()
  })

  it('confirms the viewer that joined once the person says the codes match', async () => {
    const { pairing, asked } = await coded({ confirmPairing: [ok(204)] })
    expect(await pairing.confirm()).toEqual({ step: 'confirmed', viewer: keysOf(VIEWER) })
    expect(asked.at(-1)).toBe(`confirmPairing ${ID}`)
  })

  it('keeps the code when the confirmation has no answer, to be asked again', async () => {
    const { pairing } = await coded({ confirmPairing: [null, ok(204)] })
    expect(await pairing.confirm()).toMatchObject({ step: 'code' })
    expect(await pairing.confirm()).toMatchObject({ step: 'confirmed' })
  })

  it('reads a lost confirmation from the viewers the relay holds', async () => {
    const { pairing } = await coded({
      confirmPairing: [ok(404, { error: 'no such pairing' })],
      deliveries: [ok(200, { viewers: [{ viewer: VIEWER.key, fetchedAt: [], ackedThrough: 0, highestWaiting: null }] })],
    })
    expect(await pairing.confirm()).toEqual({ step: 'confirmed', viewer: keysOf(VIEWER) })
  })

  it.each([
    ['no viewers', []],
    ['only another viewer', [{ viewer: DEVICE.key, fetchedAt: [], ackedThrough: 0, highestWaiting: null }]],
  ])('reads a pairing that ended unconfirmed as expired: the relay holds %s', async (_, viewers) => {
    const { pairing } = await coded({
      confirmPairing: [ok(404, { error: 'no such pairing' })],
      deliveries: [ok(200, { viewers })],
    })
    expect(await pairing.confirm()).toMatchObject({ step: 'closed', reason: 'expired' })
  })

  it('keeps the code when the relay will not say which', async () => {
    const { pairing } = await coded({
      confirmPairing: [ok(404, { error: 'no such pairing' })],
      deliveries: [null],
    })
    expect(await pairing.confirm()).toMatchObject({ step: 'code' })
  })

  it('closes as refused on any other refusal', async () => {
    const { pairing } = await coded({
      confirmPairing: [ok(409, { error: 'that key is in use here' })],
    })
    expect(await pairing.confirm()).toMatchObject({ step: 'closed', reason: 'refused', words: expect.stringContaining('(409)') })
  })

  it('reads its own clock past the pairing’s end, while the person compares, as expired', async () => {
    const clock = { at: T0 }
    const { client } = standIn({
      openPairing: [opened],
      pairing: [ok(200, joined()), ok(200, joined(PAIRING.viewerValue))],
      addPairingValue: [ok(204)],
      closePairing: [ok(204)],
    })
    const { pairing } = pairingOver(client, clock)
    await pairing.open()
    await pairing.poll()
    await pairing.poll()
    clock.at = EXPIRES
    await pairing.poll()
    await closedAs(pairing, 'expired')
  })
})

describe('after a confirmation went out (review of #285)', () => {
  const listed = (key: string) =>
    ok(200, { viewers: [{ viewer: key, fetchedAt: [], ackedThrough: 0, highestWaiting: null }] })
  const gone = ok(404, { error: 'that pairing has closed' })

  /** A pairing with a code, whose confirmation got no answer; `then` scripts what follows. */
  async function lost(then: Partial<Record<keyof RelayClient, Script>> = {}, clock = { at: T0 }) {
    const { client, asked } = standIn({
      openPairing: [opened],
      addPairingValue: [ok(204)],
      closePairing: [ok(204)],
      deliveries: [],
      ...then,
      pairing: [ok(200, joined()), ok(200, joined(PAIRING.viewerValue)), ...(then.pairing ?? [])],
      confirmPairing: [null, ...(then.confirmPairing ?? [])],
    })
    const p = pairingOver(client, clock)
    await p.pairing.open()
    await p.pairing.poll()
    await p.pairing.poll()
    expect(await p.pairing.confirm()).toMatchObject({ step: 'code' })
    return { ...p, asked }
  }

  it('is confirmed when a poll finds the pairing gone and the viewer listed', async () => {
    const { pairing, asked } = await lost({ pairing: [gone], deliveries: [listed(VIEWER.key)] })
    expect(await pairing.poll()).toEqual({ step: 'confirmed', viewer: keysOf(VIEWER) })
    expect(asked).not.toContain(`closePairing ${ID}`)
    await expect(pairing.confirm()).rejects.toThrow('no code')
  })

  it('is expired when the viewer is not listed', async () => {
    const { pairing } = await lost({ pairing: [gone], deliveries: [listed(DEVICE.key)] })
    expect(await pairing.poll()).toMatchObject({ step: 'closed', reason: 'expired' })
  })

  it('stays as it was while the relay will not say, and is asked again', async () => {
    const { pairing } = await lost({
      pairing: [gone, gone],
      deliveries: [null, listed(VIEWER.key)],
    })
    expect(await pairing.poll()).toMatchObject({ step: 'code' })
    expect(await pairing.poll()).toMatchObject({ step: 'confirmed' })
  })

  it('stays at its code while the pairing is still open: the confirmation did not land', async () => {
    const { pairing, asked } = await lost({ pairing: [ok(200, joined(PAIRING.viewerValue))] })
    expect(await pairing.poll()).toMatchObject({ step: 'code' })
    expect(asked).not.toContain('deliveries')
  })

  it('asks before calling its own clock’s end an expiry', async () => {
    const clock = { at: T0 }
    const { pairing } = await lost({ deliveries: [listed(VIEWER.key)] }, clock)
    clock.at = EXPIRES
    expect(await pairing.poll()).toMatchObject({ step: 'confirmed' })
  })

  it.each(['cancelled', 'codes-differ', 'other-code'] as const)(
    'asks before closing it as %s: a viewer listed is confirmed, not said to be added by nobody',
    async (reason) => {
      const { pairing, asked } = await lost({ deliveries: [listed(VIEWER.key)] })
      expect(await pairing.close(reason)).toMatchObject({ step: 'confirmed' })
      expect(asked).not.toContain(`closePairing ${ID}`)
    },
  )

  it('closes as the person said when the viewer is not listed', async () => {
    const { pairing, asked } = await lost({ deliveries: [ok(200, { viewers: [] })] })
    expect(await pairing.close('codes-differ')).toMatchObject({ step: 'closed', reason: 'codes-differ' })
    expect(asked.at(-1)).toBe(`closePairing ${ID}`)
  })

  it('reads a refusal of a second confirmation as not landed, without asking', async () => {
    const { pairing, asked } = await lost({ confirmPairing: [ok(409, { error: REFUSED.keyInUse })] })
    expect(await pairing.confirm()).toMatchObject({ step: 'closed', reason: 'refused' })
    expect(asked).not.toContain('deliveries')
  })
})

describe('the person closing it', () => {
  it.each(['cancelled', 'codes-differ', 'other-code'] as const)(
    'closes it as %s, at the relay too, with nobody added',
    async (reason) => {
      const { client, asked } = standIn({
        openPairing: [opened],
        pairing: [ok(200, joined()), ok(200, joined(PAIRING.viewerValue))],
        addPairingValue: [ok(204)],
        closePairing: [ok(204)],
      })
      const { pairing } = pairingOver(client)
      await pairing.open()
      await pairing.poll()
      await pairing.poll()
      expect(await pairing.close(reason)).toMatchObject({ step: 'closed', reason })
      expect(asked.at(-1)).toBe(`closePairing ${ID}`)
      await closedAs(pairing, reason)
    },
  )

  it('does not wait for the relay to close it (review of #285)', async () => {
    const { client, asked } = standIn({ openPairing: [opened, opened] })
    client.closePairing = (id) => {
      asked.push(`closePairing ${id}`)
      return new Promise(() => undefined)
    }
    const { pairing } = pairingOver(client)
    await pairing.open()
    expect(await pairing.close('cancelled')).toMatchObject({ step: 'closed', reason: 'cancelled' })
    expect(await pairing.open()).toMatchObject({ step: 'waiting' })
    expect(asked).toEqual(['openPairing', `closePairing ${ID}`, 'openPairing'])
  })

  it('does nothing when none is open', async () => {
    const { client, asked } = standIn()
    const { pairing } = pairingOver(client)
    expect(await pairing.close('cancelled')).toEqual({ step: 'none' })
    expect(asked).toEqual([])
  })
})

describe('the words', () => {
  const reasons: ClosedReason[] = [
    'cancelled',
    'codes-differ',
    'other-code',
    'stalled',
    'reveal-mismatch',
    'changed',
    'expired',
    'unreachable',
    'clock',
    'not-enrolled',
    'refused',
  ]

  it.each(reasons)('%s says what happened, in sentences', (reason) => {
    const words = closedWords(reason, ADDRESS, 500)
    expect(words.length).toBeGreaterThan(30)
    expect(words).toMatch(/\.$/)
  })

  it.each(['codes-differ', 'other-code', 'stalled', 'reveal-mismatch', 'changed'] as const)(
    '%s says nobody was added, asks for a check, and invites no try on the spot',
    (reason) => {
      const words = closedWords(reason, ADDRESS, null)
      expect(words).toContain('nobody was added')
      expect(words).toContain('check that the phone is the one you meant to add')
      expect(words).not.toMatch(/try again/i)
    },
  )

  it('says no length for an expiry, which may come early (review of #285)', () => {
    expect(closedWords('expired', ADDRESS, null)).not.toMatch(/minute/)
  })

  it('says how far apart the clocks may be', () => {
    expect(closedWords('clock', ADDRESS, 401)).toContain(`${REQUEST_WINDOW_MS / 60_000} minutes apart`)
  })

  it('says a stall is to be taken as codes that did not match', () => {
    expect(closedWords('stalled', ADDRESS, null)).toContain('treat it as codes that did not match')
    expect(closedWords('other-code', ADDRESS, null)).toContain('treated as codes that did not match')
  })

  it('names the relay that did not answer, and the status refused', () => {
    expect(closedWords('unreachable', ADDRESS, null)).toContain(ADDRESS)
    expect(closedWords('refused', ADDRESS, 409)).toContain('(409)')
  })
})

describe('the viewers the relay holds (KV-290)', () => {
  const standing = (viewer: unknown) => ({ viewer, fetchedAt: [], ackedThrough: 0, highestWaiting: null })

  it('reads each viewer’s signing key from GET /v1/deliveries', () => {
    expect(viewersAtRelay(ok(200, { viewers: [standing(VIEWER.key), standing(DEVICE.key)] }))).toEqual([
      VIEWER.key,
      DEVICE.key,
    ])
    expect(viewersAtRelay(ok(200, { viewers: [] }))).toEqual([])
  })

  // One it cannot read may be the viewer asked about: never read as not held (review of #291).
  it.each([
    ['a viewer that is not text', [standing(7), standing(VIEWER.key)]],
    ['an entry that is not an object', ['x', standing(VIEWER.key)]],
  ])('gives null when one entry is %s: it cannot tell', (_, viewers) => {
    expect(viewersAtRelay(ok(200, { viewers }))).toBeNull()
  })

  it('keeps the code, rather than closing, when a lost confirmation meets a relay entry it cannot read', async () => {
    const { client } = standIn({
      openPairing: [opened],
      pairing: [ok(200, joined()), ok(200, joined(PAIRING.viewerValue))],
      addPairingValue: [ok(204)],
      confirmPairing: [ok(404, { error: 'no such pairing' })],
      deliveries: [ok(200, { viewers: [standing(7)] })],
    })
    const { pairing } = pairingOver(client)
    await pairing.open()
    await pairing.poll()
    await pairing.poll()
    expect(await pairing.confirm()).toMatchObject({ step: 'code' })
  })

  it.each([
    ['no answer', null],
    ['a refusal', ok(401, { error: 'x' })],
    ['a body that is not an object', ok(200, 'viewers')],
    ['no list of viewers', ok(200, { viewers: 'all' })],
  ])('gives null, not an empty list, for %s: the relay did not say', (_, answer) => {
    expect(viewersAtRelay(answer)).toBeNull()
  })
})
