import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MARKER } from '../backup'
import { ROUTES } from '@kinvue/core/sync/protocol'
import { bootedAt, DEFAULT_HOST, type RelayConfig, type Running, runCommand, startRelay } from '../main'
import { createRelayServer, EXPIRE_EVERY_MS, expireEvery } from '../server'
import { CERTIFICATE_SOON_MS, freeAt, relayStatus } from '../status'
import { createRelayStore, type RelayStore, TRY_AGAIN_MS } from '../store'
import { BACKUP_LATE_MS, backedUpAt, noteBackup, troublesFrom } from '../troubles'
import { call, type Identity, identity, listening, receiveKey } from './helpers'

/** What is wrong at the relay, as the check-in device and `status` are told of it (KV-361). */

let dir: string
let data: string
let clock: number
let told: string[]
let device: Identity
let viewer: Identity
let store: RelayStore
let server: Server | null
let relay: Running | null

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kinvue-relay-troubles-'))
  data = join(dir, 'relay.json')
  clock = Date.UTC(2026, 11, 30, 9)
  told = []
  device = identity()
  viewer = identity()
  store = createRelayStore(data)
  server = null
  relay = null
  await store.enrolDevice(device.key, receiveKey(), clock)
  await store.enrolViewer(viewer.key, receiveKey(), clock)
})
afterEach(async () => {
  vi.useRealTimers()
  if (server !== null) await new Promise((resolve) => server?.close(resolve))
  await relay?.close()
  await rm(dir, { recursive: true, force: true })
})

/** A file in the way of every write: the relay writes to `<data>.tmp` first. */
const fill = () => mkdir(`${data}.tmp/there`, { recursive: true })
const clear = () => rm(`${data}.tmp`, { recursive: true, force: true })

async function deliveries(backed: (() => Promise<number | null>) | undefined = () => backedUpAt(data), viewers = 1) {
  server ??= createRelayServer({ store, now: () => clock, tell: (l) => told.push(l), backedUpAt: backed })
  const base = server.listening ? `http://127.0.0.1:${(server.address() as { port: number }).port}` : await listening(server)
  const { status, json } = await call(base, device, { method: 'GET', path: ROUTES.deliveries, at: clock })
  expect(status).toBe(200)
  const body = json as { viewers: unknown[]; troubles?: unknown }
  expect(body.viewers).toHaveLength(viewers)
  return body.troubles
}

describe('what the check-in device is told with its deliveries', () => {
  it('is nothing at all while nothing is wrong', async () => {
    await noteBackup(data, clock)
    expect(await deliveries()).toBeUndefined()
  })

  it('is that no backup was ever made, once somebody has been here long enough', async () => {
    clock += BACKUP_LATE_MS - 1
    expect(await deliveries()).toBeUndefined()
    clock += 1
    expect(await deliveries()).toEqual([{ kind: 'backup', last: null }])
  })

  it('counts that from the first of them, and says nothing of backups when not told where it is kept', async () => {
    clock += BACKUP_LATE_MS
    const later = identity()
    await store.enrolViewer(later.key, receiveKey(), clock)
    expect(await store.firstViewerAt()).toBe(clock - BACKUP_LATE_MS)
    server = createRelayServer({ store, now: () => clock })
    expect(await deliveries(undefined, 2)).toBeUndefined()
  })

  it('is when the last one was made, until there is another', async () => {
    const last = clock
    await noteBackup(data, last)
    clock += BACKUP_LATE_MS - 1
    expect(await deliveries()).toBeUndefined()
    clock += 1
    expect(await deliveries()).toEqual([{ kind: 'backup', last }])
    await noteBackup(data, clock)
    expect(await deliveries()).toBeUndefined()
  })

  it('is that its file cannot be written, since the first time, until it can: found out as it is asked', async () => {
    await noteBackup(data, clock)
    await fill()
    const since = (clock += 1000)
    await expect(store.enrolViewer(identity().key, receiveKey(), clock)).rejects.toThrow()
    clock += 60_000
    expect(await deliveries()).toEqual([{ kind: 'saving', since }])
    clock += 60_000
    expect(await deliveries()).toEqual([{ kind: 'saving', since }])
    await clear()
    // The disk is not tried again at every ask (review of #362).
    clock += TRY_AGAIN_MS - 1
    expect(await deliveries()).toEqual([{ kind: 'saving', since }])
    clock += 1
    // Nothing else is written meanwhile: a relay may be asked nothing more all day.
    expect(await deliveries()).toBeUndefined()
    expect(JSON.parse(await readFile(data, 'utf8'))).toHaveProperty(['viewers', viewer.key])
  })

  it('never costs the deliveries themselves, and is said to whoever runs the relay', async () => {
    let readable = false
    const backed = () => (readable ? Promise.resolve(clock) : Promise.reject(new Error('EACCES: permission denied')))
    const line = 'When the relay was last backed up could not be found out: EACCES: permission denied.'
    expect(await deliveries(backed)).toBeUndefined()
    // Once, and not at every ask; and again if it fails again after it worked.
    expect(await deliveries(backed)).toBeUndefined()
    expect(told).toEqual([line])
    readable = true
    await deliveries(backed)
    readable = false
    await deliveries(backed)
    expect(told).toEqual([line, line])
  })

  // Review of #362: a note left by another account hid that the disk was full.
  it('does not lose one trouble to another that cannot be looked into', async () => {
    await mkdir(`${data}.backup`)
    await fill()
    const since = (clock += 1000)
    await expect(store.enrolViewer(identity().key, receiveKey(), clock)).rejects.toThrow()
    expect(await deliveries()).toEqual([{ kind: 'saving', since }])
    expect(told).toEqual([expect.stringMatching(/^When the relay was last backed up could not be found out: EISDIR/)])
    vi.spyOn(store, 'savingSince').mockRejectedValue(new TypeError('no'))
    vi.spyOn(store, 'firstViewerAt').mockResolvedValue(1)
    await rm(`${data}.backup`, { recursive: true })
    expect(await deliveries()).toEqual([{ kind: 'backup', last: null }])
    const [, , note] = await relayStatus(data, false, '', clock)
    expect(note?.line).toMatch(/No backup of it is known: .*relay\.json\.backup/)
    await mkdir(`${data}.backup`)
    const [, file, unread] = await relayStatus(data, false, '', clock)
    expect([file?.line, unread?.ok]).toEqual([expect.stringMatching(/read|written/), false])
    expect(unread?.line).toMatch(/When it was last backed up cannot be read: EISDIR/)
  })

  it('is told to no phone', async () => {
    clock += BACKUP_LATE_MS
    expect(await deliveries()).toBeDefined()
    const base = `http://127.0.0.1:${(server!.address() as { port: number }).port}`
    for (const path of [ROUTES.standing, ROUTES.envelopes]) {
      const { status, json } = await call(base, viewer, { method: 'GET', path, at: clock })
      expect(status).toBe(200)
      expect(JSON.stringify(json)).not.toMatch(/trouble|backup/)
    }
  })
})

describe('what is said of old data the relay could not delete', () => {
  const found = { backupAt: 1, firstViewerAt: 1, savingSince: null, retentionSince: null }

  it('is said beside a late backup, and not beside a file that cannot be written, which is why', () => {
    expect(troublesFrom({ ...found, retentionSince: 5 }, 10)).toEqual([{ kind: 'retention', since: 5 }])
    expect(troublesFrom({ ...found, retentionSince: 5, savingSince: 4 }, 10)).toEqual([{ kind: 'saving', since: 4 }])
    expect(troublesFrom({ ...found, retentionSince: 5 }, 1 + BACKUP_LATE_MS)).toHaveLength(2)
    // With nobody here there is nobody to lose, whenever the last was.
    expect(troublesFrom({ ...found, firstViewerAt: null }, 1 + BACKUP_LATE_MS)).toEqual([])
  })

  it('counts from the first failure, is said from the second, and ends with a run that works', async () => {
    vi.useFakeTimers()
    const runs = [false, true, false, false, false, true]
    const expire = () => (runs.shift() === true ? Promise.resolve() : Promise.reject(new Error('EIO')))
    const since: (number | null)[] = []
    const stop = expireEvery({ expire } as unknown as RelayStore, EXPIRE_EVERY_MS, Date.now, undefined, (s) => since.push(s))
    const start = Date.now()
    await vi.advanceTimersByTimeAsync(6 * EXPIRE_EVERY_MS)
    stop()
    const third = start + 3 * EXPIRE_EVERY_MS
    expect(since).toEqual([null, third, third, null])
  })

  it('reaches the check-in device from the relay’s own hourly run', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    await noteBackup(data, clock)
    const since = clock
    vi.spyOn(store, 'expire').mockRejectedValue(new TypeError('not a disk'))
    expect(await deliveries()).toBeUndefined()
    await vi.advanceTimersByTimeAsync(EXPIRE_EVERY_MS)
    expect(await deliveries()).toBeUndefined()
    await vi.advanceTimersByTimeAsync(EXPIRE_EVERY_MS)
    expect(await deliveries()).toEqual([{ kind: 'retention', since }])
  })
})

describe('when it was last backed up', () => {
  it('is not known from a file that is not one of these', async () => {
    expect(await backedUpAt(data)).toBeNull()
    for (const text of ['', '{"madeAt":"yesterday"}', '{"madeAt":1e300}', 'null']) {
      await writeFile(`${data}.backup`, text)
      expect(await backedUpAt(data)).toBeNull()
    }
  })
})

describe('node main.js status', () => {
  let env: Record<string, string>
  let printed: string[]
  let restoreKey = ''
  const run = (command: string) =>
    runCommand(
      [command],
      env,
      { print: (l) => printed.push(l), tell: (l) => told.push(l), askKey: () => Promise.resolve(restoreKey) },
      () => clock,
    )

  /** A relay on a free port, and what `status` is run with. */
  async function started(changes: Partial<RelayConfig> = {}) {
    const config = { dataFile: data, host: DEFAULT_HOST, port: 0, tls: null, trustedProxy: null, ...changes }
    relay = await startRelay(config, { log: () => undefined, tell: () => undefined, showToken: false }, () => clock)
    env.KINVUE_RELAY_PORT = new URL(relay.url).port
  }

  beforeEach(async () => {
    printed = []
    await mkdir(join(dir, 'backups'))
    await writeFile(join(dir, 'backups', MARKER), '')
    env = {
      KINVUE_RELAY_DATA: data,
      KINVUE_RELAY_BACKUP_DIR: join(dir, 'backups'),
      KINVUE_RELAY_BACKUP_KEY: join(dir, 'backup-key.json'),
    }
    expect(await run('backup-key')).toBe(0)
    restoreKey = printed[0]!
    printed = []
  })

  it('is well with the relay running, its file writable and a backup made by `backup`', async () => {
    await started()
    expect(await run('backup')).toBe(0)
    printed = []
    expect(await run('status')).toBe(0)
    expect(printed.map((l) => l.slice(0, 7))).toEqual(['ok     ', 'ok     ', 'ok     '])
    expect(printed.join('\n')).toMatch(/answers at http.*read and written.*last backed up on 2026-12-30/s)
    clock += BACKUP_LATE_MS
    // The lock's boot time is by the test's clock, so asked of directly.
    const looked = await relayStatus(data, true, relay!.url, clock)
    expect(looked.map((l) => l.ok)).toEqual([true, true, false])
    expect(looked[2]!.line).toMatch(/2026-12-30\. Backups have stopped/)
    // The relay itself knows of it too, from the note `backup` left.
    const { json } = await call(relay!.url, device, { method: 'GET', path: ROUTES.deliveries, at: clock })
    expect(json).toHaveProperty('troubles', [{ kind: 'backup', last: clock - BACKUP_LATE_MS }])
  })

  it('says each thing that is wrong, and exits with 1 for any', async () => {
    expect(await run('status')).toBe(1)
    expect(printed).toEqual([
      expect.stringMatching(/^WRONG .*No relay is running/),
      expect.stringMatching(/^ok /),
      expect.stringMatching(/^WRONG .*No backup of it is known/),
    ])
    // Nor is one whose lock a crash left behind.
    await writeFile(`${data}.lock`, JSON.stringify({ pid: 2 ** 30, bootedAt: bootedAt(clock) }))
    await writeFile(data, 'not a relay')
    printed = []
    expect(await run('status')).toBe(1)
    expect(printed[0]).toMatch(/^WRONG .*No relay is running/)
    expect(printed[1]).toMatch(/^WRONG .*cannot be read: .*not JSON/)
  })

  it('says a file that cannot be written beside, and leaves nothing there', async () => {
    await mkdir(`${data}.status.${String(process.pid)}/there`, { recursive: true })
    const [, file] = await relayStatus(data, false, '', clock)
    expect(file).toEqual({ ok: false, line: expect.stringMatching(/cannot be written/) as string })
    await rm(`${data}.status.${String(process.pid)}`, { recursive: true })
    const [, after] = await relayStatus(data, false, '', clock)
    expect(after?.ok).toBe(true)
    await expect(readFile(`${data}.status.${String(process.pid)}`)).rejects.toThrow(/ENOENT/)
  })

  // Review of #362: a file that large, written to see, could take the relay's last room.
  it('says a disk with less room than its file, and writes no more than a byte to find out', async () => {
    const size = (await readFile(data)).length
    const room = (free: number) => relayStatus(data, false, '', clock, () => Promise.resolve(free))
    expect((await room(size))[1]?.ok).toBe(true)
    expect((await room(size - 1))[1]).toEqual({ ok: false, line: expect.stringMatching(/its disk is full/) as string })
    expect(await freeAt(dir)).toBeGreaterThan(size)
  })

  // Review of #362: run from another account, it said that no relay was running.
  it('says it cannot tell from a lock it cannot read, unless the relay answers', async () => {
    await writeFile(`${data}.lock`, '')
    env.KINVUE_RELAY_PORT = '1'
    await run('status')
    expect(printed[0]).toMatch(/^WRONG .*cannot be told: .*\.lock does not say which relay holds it\. Nor does one answer/)
    await rm(`${data}.lock`)
    await mkdir(`${data}.lock`)
    printed = []
    await run('status')
    expect(printed[0]).toMatch(/^WRONG .*cannot be told: .*\.lock cannot be read, EISDIR/)
    await rm(`${data}.lock`, { recursive: true })
    await started()
    expect((await relayStatus(data, 'Not to be read.', relay!.url, clock))[0]?.ok).toBe(true)
  })

  it('does not take another program, or none, on the port for the relay', async () => {
    const other = createServer((_req, res) => res.end('hello'))
    await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${String((other.address() as { port: number }).port)}`
    expect((await relayStatus(data, true, url, clock))[0]).toEqual({
      ok: false,
      line: `What answers at ${url} is not the relay (status 200).`,
    })
    await new Promise((resolve) => other.close(resolve))
    expect((await relayStatus(data, true, url, clock))[0]!.line).toMatch(/does not answer at .*ECONNREFUSED/)
  })

  it('says a certificate that ran out or is about to, over HTTPS', async () => {
    const fixture = (name: string) => join(__dirname, 'fixtures', name)
    await started({ tls: { certFile: fixture('tls-cert.pem'), keyFile: fixture('tls-key.pem') } })
    const first = async (now: number) => (await relayStatus(data, true, relay!.url, now))[0]!
    const now = Date.now()
    expect(await first(now)).toEqual({ ok: true, line: `The relay is running, and answers at ${relay!.url}.` })
    // The fixture holds to 2126.
    const late = Date.UTC(2127, 0)
    expect((await first(late)).line).toMatch(/certificate ran out on 2126-/)
    const until = Date.parse(/ran out on (\S+)\./.exec((await first(late)).line)![1]!)
    expect((await first(until - CERTIFICATE_SOON_MS + 86_400_000)).line).toMatch(/certificate runs out on 2126-/)
    expect((await first(until - CERTIFICATE_SOON_MS - 86_400_000)).ok).toBe(true)
  })

  // Review of #362: a new server said it had no backup from its first minute.
  it('knows on a new server when what was restored there was backed up', async () => {
    expect(await run('backup')).toBe(0)
    const madeAt = clock
    clock += 60_000
    for (const kept of [true, false]) {
      env.KINVUE_RELAY_DATA = join(dir, kept ? 'new' : 'newer', 'relay.json')
      if (!kept) await mkdir(`${env.KINVUE_RELAY_DATA}.backup.tmp/there`, { recursive: true })
      expect(await run('restore')).toBe(0)
      expect(await backedUpAt(env.KINVUE_RELAY_DATA)).toBe(kept ? madeAt : null)
      expect(told.some((l) => l.includes('could not be kept beside it'))).toBe(!kept)
    }
  })

  it('has the backup said to be made, and an error, when that could not be kept', async () => {
    await mkdir(`${data}.backup.tmp/there`, { recursive: true })
    expect(await run('backup')).toBe(1)
    expect(printed).toHaveLength(1)
    expect(told.at(-1)).toMatch(/The backup was made, but/)
    // Nor does it hide that a restore would stop at one dated later (review of #362).
    told = []
    clock -= 60_000
    expect(await run('backup')).toBe(1)
    expect(told).toEqual([expect.stringMatching(/could not be kept/), expect.stringMatching(/is dated later/)])
  })
})
