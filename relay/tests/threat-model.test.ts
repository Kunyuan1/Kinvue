import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  DELIVERY_RETENTION_MS,
  ENROL_TOKEN_TTL_MS,
  ENVELOPE_RETENTION_MS,
  PAIRING_TTL_MS,
  ROUTES,
  isPairingId,
  type Envelope,
} from '@kinvue/core/sync/protocol'
import { KEEP_BACKUPS_MS } from '../backup'
import { configFrom } from '../main'
import {
  ATTEMPT_WINDOW_MS,
  createRelayServer,
  MAX_ADDRESSES_COUNTED,
  MAX_FAILED_ATTEMPTS,
} from '../server'
import { createRelayStore, RELAY_FILE_MODE, type RelayStore } from '../store'
import { call, identity, listening, receiveKey, sealed, type Answer, type Identity } from './helpers'

/** A commitment in its shape, for a join nothing will reveal (KV-276). */
const ANY_COMMITMENT = 'c'.repeat(64)

/**
 * The threat model's rows for the relay as built (KV-233), held to the relay. A row
 * states the relay's numbers and quotes its refusals as #40's screens will meet them, so
 * a constant changed, or a refusal reworded, without the row is caught here rather than
 * in a review of #40. A quoted refusal is held to its row's scenario, run against a real
 * relay, and not only to its words being somewhere in `relay/server.ts`: T17 once quoted
 * a refusal the relay sends, but never in T17's case (review of #267). And the model's own
 * rule — "a mitigation counts only when a ticket owns it" — is checked for every row.
 *
 * Not held here: the check-in device's rules that T2, T8 and T22 state (KV-292) are the
 * desktop app's, which this workspace does not import. They quote no number and no
 * refusal, and each is held where it is made (review of #293): the more-than-one gate,
 * the relay kept only while nobody has access and no pairing is open, an `http://` address
 * refused, and a viewer kept only at the code step, in `app/tests/sharing.test.ts`; the
 * address read only from a seal under the operating system's own key, in
 * `app/tests/relay-address.test.ts`; `https://` or loopback by number, in
 * `app/tests/relay-client.test.ts`. A row changed without its rule is for review to catch.
 * Likewise the rules KV-308 added to T4, T8, T12 and T13: the device's own asking intervals,
 * a deletion taken out only before it was offered, and nothing offered changed, in
 * `app/tests/outbox-send.test.ts` and `app/tests/outbox.test.ts`; the screen's pairing poll
 * (`POLL_MS`), in `app/tests/sharing-screen.test.tsx`; the sender given its relay client and
 * seals in main, in `app/tests/outbox-fill.test.ts`, which pins the wiring.
 */

const ROOT = join(__dirname, '..', '..')
const architecture = readFileSync(join(ROOT, 'ARCHITECTURE.md'), 'utf8')

const start = architecture.indexOf('### Threat model (KV-36)')
const section = architecture.slice(start, architecture.indexOf('\n---\n', start))

/** A row's cells: id, threat, from whom, mitigation, owner, status. */
const cellsOf = (line: string): string[] =>
  line.split(' | ').map((cell) => cell.replace(/^\| |\s*\|$/g, ''))

const rowLines = section.split('\n').filter((line) => /^\| T\d+ \|/.test(line))
/** Every row's id, in order, duplicates kept: the map below would keep only the last. */
const ids = rowLines.map((line) => cellsOf(line)[0] ?? '')
/** Each row's cells after its id, by its id. */
const rows = new Map(rowLines.map((line) => [cellsOf(line)[0] ?? '', cellsOf(line).slice(1)]))
const row = (id: string): string => (rows.get(id) ?? []).join(' | ')

/** The refusals a row quotes, as the relay would answer them. */
const quotedIn = (id: string): Answer[] =>
  [...row(id).matchAll(/refused \((\d{3}), "([^"]+)"\)/g)].map(([, status, words]) => ({
    status: Number(status),
    json: { error: words },
  }))

const MINUTE_MS = 60 * 1000
const DAY_MS = 24 * 60 * MINUTE_MS

describe('the threat model (KV-36), revisited against the relay (KV-233)', () => {
  it('numbers its rows from T1 with none missing or twice, and gives each an owner and a status', () => {
    expect(start).toBeGreaterThan(-1)
    expect(ids).toEqual(ids.map((_, i) => `T${String(i + 1)}`))
    expect(new Set(ids).size, 'a row id used twice').toBe(ids.length)
    expect(ids).toContain('T22')
    for (const [id, cells] of rows) {
      expect(cells, id).toHaveLength(5)
      const [, , , owner = '', status = ''] = cells
      expect(owner, id).toMatch(/^#\d+(, #\d+)*$/)
      expect(status.trim(), id).not.toBe('')
    }
  })

  it('says when it was last revisited, and before what it is revisited next', () => {
    expect(section).toMatch(/\*\*Revisited\s+\d{4}-\d{2}-\d{2}\s+\(KV-233\)\s+against\s+the\s+relay\s+as\s+built\*\*/)
    // And against the check-in device's half, before #40's screen pairs a real viewer (KV-292).
    expect(section).toMatch(
      /\*\*Revisited\s+again\s+\d{4}-\d{2}-\d{2}\s+\(KV-292\)\s+against\s+the\s+check-in\s+device's\s+half\s+as\s+built\*\*/,
    )
    // And against #40's screen and #41's outbox, before sharing ships (KV-308).
    expect(section).toMatch(
      /\*\*Revisited\s+a\s+third\s+time\s+\d{4}-\d{2}-\d{2}\s+\(KV-308\)\s+against\s+#40's\s+screen\s+and\s+#41's\s+outbox\s+as\s+built\*\*/,
    )
    expect(section).toMatch(/\*\*Revisit\s+it\s+next\s+once\s+#42's\s+caregiver\s+client\s+is\s+built,\s+before\s+it\s+ships\*\*/)
    // The trigger it replaces, met by KV-308, is not left standing beside it.
    expect(section).not.toMatch(/Revisit\s+it\s+next\s+once\s+#40's\s+screen/)
  })

  it("states the relay's own numbers", () => {
    expect(row('T17')).toContain(`${String(ENROL_TOKEN_TTL_MS / MINUTE_MS)} minutes`)
    expect(row('T17')).toContain(`\`0o${RELAY_FILE_MODE.toString(8)}\``)
    // Crockford's base32 carries five bits a character.
    const idLength = Array.from({ length: 32 }, (_, n) => n).find((n) => isPairingId('0'.repeat(n)))
    expect(row('T18')).toContain(`${String((idLength ?? 0) * 5)} random bits`)
    expect(row('T18')).toContain(`${String(PAIRING_TTL_MS / MINUTE_MS)} minutes`)
    expect(row('T19')).toContain(
      `${String(MAX_FAILED_ATTEMPTS)} failed attempts from one address inside ` +
        `${String(ATTEMPT_WINDOW_MS / MINUTE_MS)} minutes`,
    )
    expect(row('T19')).toContain(`past ${String(MAX_ADDRESSES_COUNTED)} addresses`)
    expect(row('T20')).toContain(
      `at most ${String(ENVELOPE_RETENTION_MS / DAY_MS)} days of arrivals and ` +
        `${String(DELIVERY_RETENTION_MS / DAY_MS)} of fetches`,
    )
    expect(row('T20')).toContain(`kept ${String(KEEP_BACKUPS_MS / DAY_MS)} days past`)
    // The device seals again a day before the relay would drop it (KV-304, review of #309).
    expect(row('T13')).toContain(`One waiting ${String(ENVELOPE_RETENTION_MS / DAY_MS - 1)} days is sealed again`)
  })
})

describe('the rows, held to a running relay', () => {
  let dir: string
  let store: RelayStore
  let relay: Server
  let base: string
  let clock: number
  const device = identity()

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kinvue-relay-threat-model-'))
    store = createRelayStore(join(dir, 'relay.json'))
    clock = Date.now()
    relay = createRelayServer({ store, now: () => clock })
    base = await listening(relay)
  })

  afterEach(async () => {
    await new Promise((resolve) => relay.close(resolve))
    await rm(dir, { recursive: true, force: true })
  })

  const enrol = (who: Identity, token: string, headers?: Record<string, string>) =>
    call(base, who, {
      method: 'POST',
      path: ROUTES.enrol,
      body: { token, receiveKey: receiveKey() },
      at: clock,
      headers,
    })

  const joinAs = (who: Identity, pairing: string, headers?: Record<string, string>) =>
    call(base, who, {
      method: 'POST',
      path: `${ROUTES.pairings}/${pairing}/viewer`,
      body: { receiveKey: receiveKey(), commitment: ANY_COMMITMENT },
      at: clock,
      headers,
    })

  const open = async (): Promise<string> => {
    const opened = await call(base, device, { method: 'POST', path: ROUTES.pairings, at: clock })
    expect(opened.status).toBe(201)
    return (opened.json as { pairing: string }).pairing
  }

  const post = (envelopes: Envelope[]) =>
    call(base, device, { method: 'POST', path: ROUTES.envelopes, body: { envelopes }, at: clock })

  /** The case each quoting row describes, ending in the answer the row quotes. */
  const scenarios: Record<string, () => Promise<Answer>> = {
    // Someone else redeems the household's token first; then the real device brings it.
    T17: async () => {
      const token = await store.issueToken(clock)
      expect((await enrol(identity(), token)).status).toBe(204)
      return enrol(device, token)
    },
    // Someone else joins the pairing first; then the viewer who was meant to.
    T18: async () => {
      await store.enrolDevice(device.key, receiveKey(), clock)
      const pairing = await open()
      expect((await joinAs(identity(), pairing)).status).toBe(200)
      return joinAs(identity(), pairing)
    },
    // A restore forgot a viewer, and the device posts to them beside one it remembers.
    T21: async () => {
      await store.enrolDevice(device.key, receiveKey(), clock)
      const known = identity()
      await store.enrolViewer(known.key, receiveKey(), clock)
      const answer = await post([
        { viewer: known.key, stream: 1, sealed: sealed('kept') },
        { viewer: identity().key, stream: 1, sealed: sealed('forgotten') },
      ])
      // The row's claim: such a post delivers nothing to anyone.
      expect(await store.fetch(known.key, clock)).toEqual([])
      return answer
    },
  }

  it('quotes refusals only in the rows it has a scenario for', () => {
    expect(ids.filter((id) => quotedIn(id).length > 0)).toEqual(Object.keys(scenarios))
  })

  it.each(Object.keys(scenarios))('%s quotes the refusal its case meets', async (id) => {
    expect(quotedIn(id)).toEqual([await scenarios[id]?.()])
  })

  /** Ten strangers' guesses at the token, through a proxy, each from its own address. */
  async function strangersVia(url: string): Promise<void> {
    for (let i = 0; i < MAX_FAILED_ATTEMPTS; i += 1) {
      const refused = await call(url, identity(), {
        method: 'POST',
        path: ROUTES.enrol,
        body: { token: randomBytes(16).toString('base64url'), receiveKey: receiveKey() },
        at: clock,
        headers: { 'x-forwarded-for': `198.51.100.${String(i)}` },
      })
      expect(refused.status).toBe(401)
    }
  }

  it('T19: not told the proxy, counts every stranger behind it as one, whatever they forward', async () => {
    await store.enrolDevice(device.key, receiveKey(), clock)
    const pairing = await open()
    await strangersVia(base)
    const household = await joinAs(identity(), pairing, { 'x-forwarded-for': '203.0.113.7' })
    expect(household).toEqual({ status: 429, json: { error: 'too many attempts' } })
  })

  it('T19: told the proxy by the setting the row names, counts each stranger apart (#268)', async () => {
    const [setting] = /`(KINVUE_RELAY_\w+)`/.exec(row('T19'))?.slice(1) ?? []
    // The tests' requests come from 127.0.0.1, which plays the proxy.
    const config = configFrom({
      KINVUE_RELAY_DATA: join(dir, 'relay.json'),
      [setting ?? '']: '127.0.0.1',
    })
    if (typeof config === 'string' || config.trustedProxy === null) {
      throw new Error(`T19 names ${String(setting)}, which the relay does not read as its proxy`)
    }
    const proxied = createRelayServer({ store, now: () => clock, trustedProxy: config.trustedProxy })
    const url = await listening(proxied)
    try {
      await store.enrolDevice(device.key, receiveKey(), clock)
      const pairing = await open()
      await strangersVia(url)
      const household = await call(url, identity(), {
        method: 'POST',
        path: `${ROUTES.pairings}/${pairing}/viewer`,
        body: { receiveKey: receiveKey(), commitment: ANY_COMMITMENT },
        at: clock,
        headers: { 'x-forwarded-for': '203.0.113.7' },
      })
      expect(household.status).toBe(200)
    } finally {
      await new Promise((resolve) => proxied.close(resolve))
    }
  })
})

describe('the rows, held to the relay’s file', () => {
  const T0 = 1_800_000_000_000
  let dir: string
  let file: string
  const device = identity()

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kinvue-relay-threat-model-'))
    file = join(dir, 'relay.json')
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  async function withViewer(): Promise<{ store: RelayStore; viewer: string }> {
    const store = createRelayStore(file)
    const viewer = identity().key
    await store.enrolDevice(device.key, receiveKey(), T0)
    await store.enrolViewer(viewer, receiveKey(), T0)
    await store.post([{ viewer, stream: 1, sealed: sealed('one') }], T0)
    // The fetch that is captured: recorded, and what it handed over is kept in the file.
    await store.fetch(viewer, T0 + 1)
    return { store, viewer }
  }

  const fetchedAt = async (store: RelayStore, at: number) =>
    (await store.deliveries(at)).viewers[0]?.fetchedAt

  it('T1: a fetch replayed after a restart, with nothing new, records nothing', async () => {
    const { viewer } = await withViewer()
    // The relay restarts: the same file, its nonces forgotten.
    const after = createRelayStore(file)
    await after.fetch(viewer, T0 + 2)
    expect(await fetchedAt(after, T0 + 3)).toEqual([T0 + 1])
  })

  it('T1: with something new, it records a fetch at the wrong time, and not the real one', async () => {
    const { viewer } = await withViewer()
    const after = createRelayStore(file)
    await after.post([{ viewer, stream: 2, sealed: sealed('two') }], T0 + 2)
    await after.fetch(viewer, T0 + 3) // the replay
    await after.fetch(viewer, T0 + 4) // the viewer's own
    expect(await fetchedAt(after, T0 + 5)).toEqual([T0 + 1, T0 + 3])
  })

  it('T20: keeps an ended viewer, and when they were ended, past every retention', async () => {
    const { store, viewer } = await withViewer()
    await store.revoke(viewer, T0 + 2)
    await store.expire(T0 + 10 * DELIVERY_RETENTION_MS)
    expect(await store.roleOf(viewer)).toBe('ended')
    const kept = JSON.parse(await readFile(file, 'utf8')) as { ended: unknown }
    expect(kept.ended).toEqual({ [viewer]: { at: T0 + 2, ending: null, card: null } })
  })
})
