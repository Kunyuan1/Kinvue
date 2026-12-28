import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PAIRING_TTL_MS, REQUEST_WINDOW_MS } from '@kinvue/core/sync/protocol'
import { closedWords, createViewerPairing, pairingIdOf, type ViewerPairing } from '../pairing'
import { newSecrets, publicKeys, random32 } from '../crypto'
import { createViewerRelay, standingOf } from '../relay-client'
import { createShareStore } from '../shares'
import { type Household, household, phone } from './helpers'

/**
 * The phone's half of a pairing against the check-in device's own half, through the real
 * relay (KV-315). What a relay in the middle would do is played by altering answers on
 * their way to the phone.
 */

let home: Household
beforeEach(async () => {
  home = await household()
})
afterEach(() => home.close())

/** What happens to one request: undefined lets it through. */
type Meddle = (path: string, answer: () => Promise<Response>) => Promise<Response> | undefined

/** A phone ready to pair. `restart` is the app killed and opened again over what it kept. */
function aPhone(meddle: { with: Meddle } = { with: () => undefined }) {
  const kept = phone()
  const paths: string[] = []
  const send: typeof fetch = (input, init) => {
    const { pathname } = new URL(String(input))
    paths.push(pathname)
    const through = () => fetch(input, init)
    return meddle.with(pathname, through) ?? through()
  }
  const shares = createShareStore(kept.secrets)
  const open = (): ViewerPairing =>
    createViewerPairing({
      secrets: kept.secrets,
      shares,
      fetch: send,
      now: () => home.clock.at,
      thisMachine: true,
    })
  const it = { kept, paths, shares, pairing: open(), restart: () => void (it.pairing = open()) }
  return it
}

const opened = async (): Promise<string> => {
  const state = await home.pairing.open()
  if (state.step !== 'waiting') throw new Error(`not waiting: ${state.step}`)
  return state.pairing
}
const reason = (state: { step: string }): string | undefined =>
  'reason' in state ? String(state.reason) : undefined
const lost = async (): Promise<Response> => {
  throw new TypeError('network')
}
const json = (status: number, body: unknown): Promise<Response> =>
  Promise.resolve(new Response(JSON.stringify(body), { status }))

/** Both sides as far as the code on each screen. */
async function toCodes(p: ReturnType<typeof aPhone>) {
  const id = await opened()
  expect(await p.pairing.start(home.base, id)).toEqual({
    ok: true,
    state: { step: 'joining', pairing: id, heard: true },
  })
  expect((await home.pairing.poll()).step).toBe('joined')
  const here = await p.pairing.poll()
  const there = await home.pairing.poll()
  return { id, here, there }
}

describe('pairing with the check-in device (KV-315)', () => {
  it('shows the code the device shows, and is paired once both have said yes', async () => {
    const p = aPhone()
    const { id, here, there } = await toCodes(p)
    expect(there.step).toBe('code')
    const { code } = there as { code: string }
    expect(here).toEqual({ step: 'code', pairing: id, code })
    expect(code).toMatch(/^\d{3} \d{3}$/)

    expect(await p.pairing.compared(true)).toEqual({ step: 'matched', pairing: id, code })
    expect((await p.pairing.poll()).step).toBe('matched')
    expect(await p.shares.list()).toEqual([])

    const approved = await home.pairing.confirm()
    const done = await p.pairing.poll()
    expect(done.step).toBe('paired')
    const [share] = await p.shares.list()
    expect(share).toMatchObject({
      id: (done as { share: string }).share,
      ended: false,
      address: home.base,
      device: home.keys,
      name: null,
      pairedAt: new Date(home.clock.at).toISOString(),
    })
    // The keys the device approved are this share's, and the pairing keeps nothing after.
    if (share === undefined || share.ended) throw new Error('no share')
    expect(approved).toEqual({ step: 'confirmed', viewer: await publicKeys(share.secrets) })
    expect([...p.kept.secrets.kept.keys()]).toEqual(['shares'])
    // Its check-ins are sealed under a key made for that, never one of the phone's others.
    expect(Object.values(share.secrets)).not.toContain(share.filesKey)
    expect(Object.values(await publicKeys(share.secrets))).not.toContain(share.filesKey)
  })

  it('is not paired by the person’s yes alone: the caregiver compares too', async () => {
    const p = aPhone()
    await toCodes(p)
    await home.pairing.confirm()
    expect((await p.pairing.poll()).step).toBe('code')
    expect(await p.shares.list()).toEqual([])
    // Nor has it fetched anything, which the person would be shown (KV-311).
    expect(p.paths).not.toContain('/v1/envelopes')
    expect((await p.pairing.compared(true)).step).toBe('paired')
    expect(await p.shares.list()).toHaveLength(1)
  })

  it('has keys of its own for each pairing', async () => {
    const p = aPhone()
    for (let i = 0; i < 2; i += 1) {
      await toCodes(p)
      await p.pairing.compared(true)
      await home.pairing.confirm()
      expect((await p.pairing.poll()).step).toBe('paired')
    }
    const keys = await Promise.all(
      (await p.shares.list()).map((s) => (s.ended ? null : publicKeys(s.secrets))),
    )
    expect(new Set(keys.map((k) => k?.key)).size).toBe(2)
    expect(new Set(keys.map((k) => k?.receiveKey)).size).toBe(2)
  })

  it('survives being killed at every step, the code included', async () => {
    const p = aPhone()
    const id = await opened()
    await p.pairing.start(home.base, id)
    p.restart()
    await home.pairing.poll()
    const { code } = (await p.pairing.poll()) as { code: string }
    p.restart()
    expect(await p.pairing.state()).toEqual({ step: 'code', pairing: id, code })
    expect(await home.pairing.poll()).toMatchObject({ step: 'code', code })
    await p.pairing.compared(true)
    p.restart()
    await home.pairing.confirm()
    expect((await p.pairing.poll()).step).toBe('paired')
  })

  it('keeps the share before it lets the pairing go, so a kill between them loses nothing', async () => {
    const p = aPhone()
    await toCodes(p)
    await p.pairing.compared(true)
    await home.pairing.confirm()
    // Killed as the share is written, and then as the pairing is let go.
    for (const at of ['shares', 'pairing']) {
      p.kept.secrets.before = (what, name) => {
        if (name === at && (at === 'shares' || what === 'remove')) throw new Error('killed')
      }
      await expect(p.pairing.poll()).rejects.toThrow('killed')
      expect(p.kept.secrets.kept.has('pairing')).toBe(true)
    }
    p.kept.secrets.before = () => undefined
    p.restart()
    expect((await p.pairing.poll()).step).toBe('paired')
    expect(await p.shares.list()).toHaveLength(1)
  })

  it('takes answers that were lost again, with the same commitment and value', async () => {
    // Each answer lost once after the relay acted on it.
    const dropped = new Set<string>()
    const p = aPhone({
      with: (path, through) => {
        const step = path.split('/').at(-1) ?? ''
        if (dropped.has(step)) return undefined
        dropped.add(step)
        return through().then(lost)
      },
    })
    const id = await opened()
    expect(await p.pairing.start(home.base, id)).toMatchObject({ state: { heard: false } })
    expect(await p.pairing.poll()).toMatchObject({ step: 'joining', heard: true })
    await home.pairing.poll()
    // The reveal landed and its answer did not: no code yet here, and the device has one.
    expect((await p.pairing.poll()).step).toBe('joining')
    expect((await home.pairing.poll()).step).toBe('code')
    expect((await p.pairing.poll()).step).toBe('code')
    expect([...dropped]).toEqual(['viewer', 'reveal'])
  })
})

describe('a reveal whose answer was lost (review of #316)', () => {
  /** The relay took the reveal, this phone was not told, and the device has its code. */
  async function lostReveal() {
    const meddle = { with: (() => undefined) as Meddle }
    const p = aPhone(meddle)
    await p.pairing.start(home.base, await opened())
    await home.pairing.poll()
    meddle.with = (path, through) => (path.endsWith('/reveal') ? through().then(lost) : undefined)
    expect((await p.pairing.poll()).step).toBe('joining')
    expect((await home.pairing.poll()).step).toBe('code')
    meddle.with = () => undefined
    return p
  }

  it.each([
    ['the relay says the pairing closed', 0],
    ['its time ran out', PAIRING_TTL_MS],
  ])('still shows the code when %s, if the person has approved it', async (_how, later) => {
    const p = await lostReveal()
    const { code } = home.pairing.state() as { code: string }
    await home.pairing.confirm()
    home.clock.at += later
    expect(await p.pairing.poll()).toMatchObject({ step: 'code', code })
    expect((await p.pairing.compared(true)).step).toBe('paired')
  })

  it('closes when it was not approved, saying what to do if it was', async () => {
    const p = await lostReveal()
    home.clock.at += PAIRING_TTL_MS
    const state = await p.pairing.poll()
    expect(reason(state)).toBe('not-approved')
    expect((state as { words: string }).words).toContain('ask them to remove it')
  })

  it.each([
    ['this phone’s clock', () => json(401, { error: 'clock' })],
    ['too many tries', () => json(429, { error: 'too many' })],
  ])('is sent again after a refusal for %s, which says nothing of the first', async (_why, no) => {
    const meddle = { with: (() => undefined) as Meddle }
    const p = aPhone(meddle)
    await p.pairing.start(home.base, await opened())
    await home.pairing.poll()
    meddle.with = (path, through) => (path.endsWith('/reveal') ? through().then(lost) : undefined)
    await p.pairing.poll()
    await home.pairing.poll()
    await home.pairing.confirm()
    meddle.with = (path) => (path.endsWith('/reveal') ? no() : undefined)
    expect((await p.pairing.poll()).step).toBe('joining')
    meddle.with = () => undefined
    expect((await p.pairing.poll()).step).toBe('code')
  })

  it('waits when the relay cannot say', async () => {
    const down = await lostReveal()
    await home.pairing.confirm()
    const kept = down.kept.secrets.kept.get('pairing')
    const cut = createViewerPairing({
      thisMachine: true,
      secrets: down.kept.secrets,
      shares: down.shares,
      now: () => home.clock.at + PAIRING_TTL_MS,
      fetch: lost,
    })
    expect((await cut.poll()).step).toBe('joining')
    expect(JSON.parse(kept ?? '')).toMatchObject({ revealed: false })
    expect((await down.pairing.poll()).step).toBe('code')
  })
})

describe('a pairing that ends without this phone', () => {
  it('says not to approve when someone else joined first (T18), and does not ask again', async () => {
    const id = await opened()
    const stranger = aPhone()
    await stranger.pairing.start(home.base, id)
    const p = aPhone()
    const started = await p.pairing.start(home.base, id)
    const words = closedWords('joined-already')
    expect(started).toEqual({ ok: true, state: { step: 'closed', reason: 'joined-already', words } })
    expect(words).toContain('not to approve it')
    await p.pairing.poll()
    expect(p.paths).toHaveLength(1)
    expect(p.kept.secrets.kept.size).toBe(0)
  })

  it('never asks a 404 again by itself (T19)', async () => {
    const p = aPhone()
    const started = await p.pairing.start(home.base, '0123456789')
    expect(started.ok && reason(started.state)).toBe('no-such-pairing')
    await p.pairing.poll()
    await p.pairing.poll()
    expect(p.paths).toHaveLength(1)
  })

  it('says it ended when the household closed it before there was a code', async () => {
    const p = aPhone()
    await p.pairing.start(home.base, await opened())
    await home.pairing.close('cancelled')
    expect(reason(await p.pairing.poll())).toBe('ended')
  })

  it('says it was not approved when the person said the codes differ', async () => {
    const p = aPhone()
    await toCodes(p)
    await p.pairing.compared(true)
    await home.pairing.close('codes-differ')
    expect(reason(await p.pairing.poll())).toBe('not-approved')
    expect(await p.shares.list()).toEqual([])
    expect(p.kept.secrets.kept.size).toBe(0)
  })

  it('keeps nothing when the caregiver says the codes differ, whatever the relay says', async () => {
    const p = aPhone()
    await toCodes(p)
    await home.pairing.confirm()
    expect(reason(await p.pairing.compared(false))).toBe('codes-differ')
    expect((await p.pairing.poll()).step).toBe('closed')
    expect(await p.shares.list()).toEqual([])
    expect(p.kept.secrets.kept.size).toBe(0)
  })

  it('ends by time: with a code, only once the relay says it was never approved', async () => {
    const p = aPhone()
    await toCodes(p)
    await p.pairing.compared(true)
    home.clock.at += PAIRING_TTL_MS
    const asked = p.paths.length
    expect(reason(await p.pairing.poll())).toBe('not-approved')
    // The pairing itself is not asked about: past its time the relay would count that (T19).
    expect(p.paths.slice(asked)).toEqual(['/v1/standing'])
  })

  it('is still paired when the approval came in the last moment and this phone asks later', async () => {
    const p = aPhone()
    await toCodes(p)
    await p.pairing.compared(true)
    await home.pairing.confirm()
    home.clock.at += 2 * PAIRING_TTL_MS
    expect((await p.pairing.poll()).step).toBe('paired')
  })

  it('waits through no answer, and says so if none ever comes', async () => {
    const p = aPhone({ with: () => lost() })
    const id = await opened()
    expect(await p.pairing.start(home.base, id)).toMatchObject({ state: { step: 'joining', heard: false } })
    home.clock.at += PAIRING_TTL_MS - 1
    expect((await p.pairing.poll()).step).toBe('joining')
    home.clock.at += 1
    expect(reason(await p.pairing.poll())).toBe('unreachable')
  })

  it('does not drop its keys on a guess once there is a code', async () => {
    const down = { with: (() => undefined) as Meddle }
    const p = aPhone(down)
    await toCodes(p)
    await p.pairing.compared(true)
    await home.pairing.confirm()
    for (const answer of [lost, () => json(500, {}), () => json(401, { error: 'outside the time window' }), () => json(403, {})]) {
      down.with = (path) => (path === '/v1/standing' ? answer() : undefined)
      expect((await p.pairing.poll()).step).toBe('matched')
    }
    down.with = () => undefined
    expect((await p.pairing.poll()).step).toBe('paired')
  })

  it.each([
    ['clock', 401, 'outside the time window'],
    ['too-many', 429, 'too many attempts'],
    ['refused', 409, 'joined already, with another commitment'],
    ['refused', 200, 'not a join'],
  ])('says %s for a %i', async (why, status, error) => {
    const p = aPhone({ with: () => json(status, { error }) })
    const started = await p.pairing.start(home.base, await opened())
    expect(started.ok && reason(started.state)).toBe(why)
  })

  it('reads the relay’s own words for a clock that has drifted', async () => {
    const kept = phone()
    const drifted = createViewerPairing({
      thisMachine: true,
      secrets: kept.secrets,
      shares: createShareStore(kept.secrets),
      now: () => home.clock.at + REQUEST_WINDOW_MS + 1,
    })
    const started = await drifted.start(home.base, await opened())
    expect(started.ok && reason(started.state)).toBe('clock')
  })
})

describe('a relay in the middle (T3, T13)', () => {
  /** Answers a join as the relay did, with `change` made to it. */
  const altered = (change: (joined: { device: { key: string; receiveKey: string }; deviceValue: string | null }) => unknown): Meddle =>
    (path, through) =>
      path.endsWith('/viewer') ? through().then(async (res) => json(200, change(await res.json()))) : undefined

  it.each(['key', 'receiveKey'] as const)('shows a different code when it swaps the device’s %s', async (which) => {
    const { key: swapped } = await publicKeys(await newSecrets())
    const p = aPhone({
      with: altered((j) => ({ ...j, device: { ...j.device, [which]: swapped } })),
    })
    const { here, there } = await toCodes(p)
    expect(here.step).toBe('code')
    expect((here as { code: string }).code).not.toBe((there as { code: string }).code)
  })

  it('stops when the device’s keys change between two answers', async () => {
    const { key: swapped } = await publicKeys(await newSecrets())
    const meddle = { with: (() => undefined) as Meddle }
    const p = aPhone(meddle)
    await p.pairing.start(home.base, await opened())
    await home.pairing.poll()
    meddle.with = altered((j) => ({ ...j, device: { ...j.device, key: swapped } }))
    expect(reason(await p.pairing.poll())).toBe('refused')
    // And never revealed its value to it.
    expect(p.paths.some((path) => path.endsWith('/reveal'))).toBe(false)
  })

  it('derives the code from the value given before it revealed, not one given later', async () => {
    const other = await random32()
    const meddle = { with: (() => undefined) as Meddle }
    const p = aPhone(meddle)
    await p.pairing.start(home.base, await opened())
    await home.pairing.poll()
    // The first reveal is lost, so the phone asks again; its join must not be read again.
    meddle.with = (path) => (path.endsWith('/reveal') ? lost() : undefined)
    await p.pairing.poll()
    meddle.with = altered((j) => ({ ...j, deviceValue: other }))
    const here = await p.pairing.poll()
    expect(await home.pairing.poll()).toMatchObject({ step: 'code', code: (here as { code: string }).code })
  })

  it('keeps the code before it reveals, so what rests on it is never only in memory', async () => {
    const seen: (string | null)[] = []
    const p = aPhone({
      with: (path) => {
        if (path.endsWith('/reveal')) {
          const kept = JSON.parse(p.kept.secrets.kept.get('pairing') ?? '{}') as { code: string | null }
          seen.push(kept.code)
        }
        return undefined
      },
    })
    const { here } = await toCodes(p)
    expect(seen).toEqual([(here as { code: string }).code.replace(' ', '')])
  })
})

describe('starting', () => {
  it.each([
    ['7km3q-xr9d2', '7KM3QXR9D2'],
    [' 7KM3 QXR9 D2 ', '7KM3QXR9D2'],
    ['oOiIlL2345', '0011112345'],
    ['7KM3QXR9D', null],
    ['7KM3QXR9DU', null],
    ['', null],
  ])('reads %j as %j', (typed, id) => {
    expect(pairingIdOf(typed)).toBe(id)
  })

  it('refuses what cannot be a pairing or a relay before anything is sent or kept', async () => {
    const p = aPhone()
    expect(await p.pairing.start(home.base, 'ABC')).toMatchObject({ ok: false })
    expect(await p.pairing.start('http://relay.example', await opened())).toMatchObject({ ok: false })
    expect(p.paths).toEqual([])
    expect(p.kept.secrets.writes).toEqual([])
  })

  it('refuses a second pairing while one is open, and leaves the first as it was', async () => {
    const p = aPhone()
    await toCodes(p)
    const before = await p.pairing.state()
    expect(await p.pairing.start(home.base, '0123456789')).toMatchObject({ ok: false })
    expect(await p.pairing.state()).toEqual(before)
  })

  it('has nothing to compare before there is a code', async () => {
    const p = aPhone()
    await p.pairing.start(home.base, await opened())
    await expect(p.pairing.compared(true)).rejects.toThrow('no code')
  })

  it.each([
    ['unreadable', '{"version":1}'],
    ['from a newer version', '{"version":2}'],
  ])('can stop a kept pairing that is %s, so the next can start', async (_what, text) => {
    const p = aPhone()
    p.kept.secrets.kept.set('pairing', text)
    const id = await opened()
    // Said, not thrown, so a screen has something to show and a way on (review of #316).
    const said = { step: 'unreadable', words: expect.stringContaining('Stop it') }
    expect(await p.pairing.state()).toEqual(said)
    expect(await p.pairing.poll()).toEqual(said)
    expect(await p.pairing.start(home.base, id)).toEqual({ ok: false, words: said.words })
    expect(p.kept.secrets.kept.get('pairing')).toBe(text)
    expect(reason(await p.pairing.cancel())).toBe('cancelled')
    expect(await p.pairing.start(home.base, id)).toMatchObject({ ok: true })
  })

  it('does not let a pairing go because the phone’s storage could not be read', async () => {
    const p = aPhone()
    await toCodes(p)
    const read = p.kept.secrets.read
    p.kept.secrets.read = async () => {
      throw new Error('locked')
    }
    await expect(p.pairing.cancel()).rejects.toThrow('locked')
    await expect(p.pairing.state()).rejects.toThrow('locked')
    p.kept.secrets.read = read
    expect((await p.pairing.state()).step).toBe('code')
  })
})

describe('what the relay takes a phone for', () => {
  it('is asked at a route of its own, before, while and after it is a viewer', async () => {
    const secrets = await newSecrets()
    const relay = createViewerRelay({ address: home.base, secrets, now: () => home.clock.at, thisMachine: true })
    expect(standingOf(await relay.standing())).toBe('not-enrolled')
    const { key, receiveKey } = await publicKeys(secrets)
    await home.relay.enrolViewer(key, receiveKey, home.clock.at)
    expect(standingOf(await relay.standing())).toBe('viewer')
    await home.client.endViewer(key)
    expect(standingOf(await relay.standing())).toBe('ended')
  })
})
