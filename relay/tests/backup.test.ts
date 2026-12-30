import { sign } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CARD_WAIT_MS, cardBytes, cardEndingBytes, cardUseBytes, cardVoidBytes } from '@kinvue/core/sync/card'
import { ROUTES } from '@kinvue/core/sync/protocol'
import { KEEP_BACKUPS_MS, MARKER, newBackupKey, sealBackup } from '../backup'
import { keyFrom, restoreChoicesFrom, type Running, runCommand, startRelay } from '../main'
import { createRelayStore } from '../store'
import { call, type Identity, identity, receiveKey, sealed } from './helpers'

/**
 * Backing the relay's file up and restoring it (KV-359), by the commands themselves.
 * `caregiver/tests/restored-relay.test.ts` has what the phones and the check-in computer then find.
 */

let dir: string
let data: string
let backups: string
let env: Record<string, string>
let clock: number
let typed: string
let asked: number
let printed: string[]
let told: string[]

const run = (...args: string[]) =>
  runCommand(
    args,
    env,
    { print: (l) => printed.push(l), tell: (l) => told.push(l), askKey: () => Promise.resolve((asked++, typed)) },
    () => clock,
  )
const backUp = async (): Promise<string> => {
  expect(await run('backup')).toBe(0)
  return printed.at(-1)!
}
const files = async (): Promise<string[]> => (await readdir(backups)).sort()

/** A relay's file with a check-in device and `viewers`. */
async function enrolled(...viewers: Identity[]) {
  const store = createRelayStore(data)
  const device = identity()
  await store.enrolDevice(device.key, receiveKey(), clock)
  for (const v of viewers) await store.enrolViewer(v.key, receiveKey(), clock)
  return { store, device }
}
/** A card made at `device`, used at the clock's time, ending `viewers`. */
async function cardUsed({ store, device }: Awaited<ReturnType<typeof enrolled>>, ...viewers: Identity[]) {
  const card = identity()
  const by = (who: Identity, text: string) => sign(null, Buffer.from(text), who.privateKey).toString('base64url')
  await store.setCard(device.key, { card: card.key, vouch: by(device, cardBytes(card.key)), replaces: null }, clock)
  const endings = Object.fromEntries(viewers.map((v) => [v.key, by(card, cardEndingBytes(v.key, clock))]))
  expect(await store.useCard(card.key, { at: clock, signature: by(card, cardUseBytes(clock)), endings }, clock)).toBe('used')
  return { card, cancel: () => store.cancelCard(device.key, { card: card.key, signature: by(device, cardVoidBytes(card.key)) }, clock) }
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kinvue-relay-backup-'))
  data = join(dir, 'relay.json')
  backups = join(dir, 'backups')
  await mkdir(backups)
  env = {
    KINVUE_RELAY_DATA: data,
    KINVUE_RELAY_BACKUP_DIR: backups,
    KINVUE_RELAY_BACKUP_KEY: join(dir, 'backup-key.json'),
  }
  clock = Date.UTC(2026, 11, 30, 19, 10, 31, 123)
  asked = 0
  printed = []
  told = []
  expect(await run('backup-key')).toBe(0)
  typed = printed[0]!
  told = []
})
afterEach(() => rm(dir, { recursive: true, force: true }))

describe('the backup key', () => {
  it('prints the restore key once, and keeps on the server nothing that opens a backup', async () => {
    expect(printed).toEqual([expect.stringMatching(/^kinvue-restore-[\w-]{43}$/)])
    const kept = await readFile(env.KINVUE_RELAY_BACKUP_KEY!, 'utf8')
    expect(kept).not.toContain(typed.slice('kinvue-restore-'.length))
    // Neither half of what is kept is a restore key.
    await enrolled()
    await backUp()
    const { to, mark } = JSON.parse(kept) as { to: string; mark: string }
    for (const half of [to, mark]) {
      typed = `kinvue-restore-${half}`
      await expect(run('restore', '--check')).rejects.toThrow(/no backup there both opens/)
    }
  })

  // Second review of #360: after each server lost there was one more to keep.
  it('is made again on another server from the restore key, and backups go on under the one', async () => {
    await enrolled()
    const before = await backUp()
    const kept = await readFile(env.KINVUE_RELAY_BACKUP_KEY!, 'utf8')
    await rm(env.KINVUE_RELAY_BACKUP_KEY!)
    const key = typed
    typed = 'kinvue-restore-no'
    await expect(run('backup-key', '--from-restore-key')).rejects.toThrow(/not a restore key/)
    typed = key
    expect(await run('backup-key', '--from-restore-key')).toBe(0)
    expect(await readFile(env.KINVUE_RELAY_BACKUP_KEY!, 'utf8')).toBe(kept)
    // Not shown again, on either stream: nothing was printed since the key and the backup.
    expect(printed).toEqual([key, before])
    expect(told.join('\n')).not.toContain(key)
    clock += 1
    await backUp()
    await rm(data)
    expect(await run('restore', '--not-newest', before)).toBe(0)
    await rm(data)
    expect(await run('restore')).toBe(0)
    // And one there is not replaced, nor the key asked for.
    asked = 0
    await expect(run('backup-key', '--from-restore-key')).rejects.toThrow(/already/)
    expect(asked).toBe(0)
  })

  // Second review of #360: they shared a temporary file, and one could print a key that was not kept.
  it('made twice at once is made once, and the one printed is the one kept', async () => {
    await enrolled()
    // Few rounds: each is a dozen flushed writes, slow on a busy disk (KV-361).
    for (let n = 0; n < 4; n++) {
      await rm(env.KINVUE_RELAY_BACKUP_KEY!)
      printed = []
      const ends = await Promise.allSettled([run('backup-key'), run('backup-key'), run('backup-key')])
      expect(ends.filter(({ status }) => status === 'fulfilled')).toHaveLength(1)
      for (const end of ends) if (end.status === 'rejected') expect(String(end.reason)).toMatch(/already/)
      expect(printed).toHaveLength(1)
      typed = printed[0]!
      clock += 1
      await backUp()
      expect(await run('restore', '--check')).toBe(0)
    }
  })

  // Second review of #360: made with the disk not mounted, the marker is on the wrong one.
  it('says when the backups go on the disk it is on itself, and what to do if they should not', async () => {
    await rm(env.KINVUE_RELAY_BACKUP_KEY!)
    expect(await run('backup-key')).toBe(0)
    expect(told.at(-1)).toMatch(/same disk.*not mounted: delete .*kinvue-relay-backups\.txt/)
  })

  // Another file system, which a test on Windows has none of.
  it.skipIf(!existsSync('/dev/shm'))('and not when they go on another', async () => {
    const other = await mkdtemp('/dev/shm/kinvue-relay-backup-')
    try {
      await rm(env.KINVUE_RELAY_BACKUP_KEY!)
      env.KINVUE_RELAY_BACKUP_DIR = other
      expect(await run('backup-key')).toBe(0)
      expect(told.join('\n')).not.toMatch(/same disk/)
    } finally {
      await rm(other, { recursive: true, force: true })
    }
  })

  it('says which folder is not there, and makes no key then', async () => {
    await rm(env.KINVUE_RELAY_BACKUP_KEY!)
    for (const name of ['KINVUE_RELAY_BACKUP_KEY', 'KINVUE_RELAY_BACKUP_DIR']) {
      const was = env[name]!
      env[name] = join(dir, 'none', 'x')
      await expect(run('backup-key')).rejects.toThrow(/There is no folder at .*none/)
      env[name] = was
    }
    expect(await readdir(dir)).toEqual(['backups'])
  })

  it('never takes the place of one there', async () => {
    const before = await readFile(env.KINVUE_RELAY_BACKUP_KEY!, 'utf8')
    await rm(join(backups, MARKER))
    await expect(run('backup-key')).rejects.toThrow(/already.*restore key that goes with it/)
    expect(await readFile(env.KINVUE_RELAY_BACKUP_KEY!, 'utf8')).toBe(before)
    expect(printed).toHaveLength(1)
    // Nor says that the folder is the one: its disk may not be mounted this time.
    expect(await files()).toEqual([])
  })
})

describe('making a backup', () => {
  it('is dated, and shows nothing of the relay’s file', async () => {
    const ann = identity()
    const { device } = await enrolled(ann)
    const path = await backUp()
    expect(path).toBe(join(backups, 'relay-2026-12-30T19-10-31-123Z.kinvue-backup'))
    const text = await readFile(path, 'utf8')
    for (const key of [ann.key, device.key]) {
      expect(text).not.toContain(key)
      expect(Buffer.from((JSON.parse(text) as { sealed: string }).sealed, 'base64url').includes(key)).toBe(false)
    }
    // The same file sealed twice is not seen to be the same.
    clock += 1
    expect(await readFile(await backUp(), 'utf8')).not.toContain((JSON.parse(text) as { sealed: string }).sealed.slice(0, 40))
  })

  it.skipIf(process.platform === 'win32')('is its own user’s, as the key is', async () => {
    await enrolled()
    for (const path of [await backUp(), env.KINVUE_RELAY_BACKUP_KEY!]) expect((await stat(path)).mode & 0o777).toBe(0o600)
  })

  /** A backup made `days` on from the last. */
  const daysOn = (days: number): Promise<string> => {
    clock += days * KEEP_BACKUPS_MS / 7
    return backUp()
  }

  it('removes those past a week, whatever key made them, and nothing that is not its own', async () => {
    await enrolled()
    const first = await backUp()
    // Review of #360: those from before the key was replaced were kept for good.
    await rm(env.KINVUE_RELAY_BACKUP_KEY!)
    expect(await run('backup-key')).toBe(0)
    const others = [MARKER, 'moved.kinvue-backup', 'notes.txt', 'relay-2026-01-01.zip']
    for (const name of others.slice(1)) await writeFile(join(backups, name), await readFile(first))
    // Cut short, long ago: damaged is no reason to be kept.
    await writeFile(join(backups, 'relay-2026-01-01T00-00-00-000Z.kinvue-backup'), 'cut')
    told = []
    const kept = [await daysOn(3), await daysOn(3)]
    clock -= 1
    kept.push(await daysOn(1))
    expect(await files()).toContain(basename(first))
    clock += 1
    kept.push(await backUp())
    expect(await files()).toEqual([...others, ...kept.map((p) => basename(p))].sort())
    expect(told).toEqual([expect.stringMatching(/Removed 1 /), expect.stringMatching(/Removed 1 /)])
  })

  it('keeps the newest three whatever their age, and a damaged one is none of them (review of #360)', async () => {
    await enrolled()
    const old = [await backUp(), await daysOn(1), await daysOn(1)]
    await writeFile(join(backups, 'relay-2027-01-05T00-00-00-000Z.kinvue-backup'), 'cut')
    const now = await daysOn(60)
    expect((await files()).filter((n) => n !== MARKER)).toEqual([...old.slice(1), now].map((p) => basename(p)))
  })

  // Review of #360: with a clock once set ahead, it would come first at every restore after.
  it('says of one dated after it, and fails, with the backup made', async () => {
    await enrolled()
    const ahead = await daysOn(30)
    clock -= 30 * KEEP_BACKUPS_MS / 7
    expect(await run('backup')).toBe(1)
    expect(await files()).toContain(basename(printed.at(-1)!))
    expect(told).toEqual([expect.stringMatching(/The backup was made, but .*2027-01-29 19:10 UTC.*clock/)])
    expect(told[0]).toContain(ahead)
    await rm(ahead)
    clock += 1
    expect(await run('backup')).toBe(0)
  })

  it('removes what a run cut off part way left, and not one being written (review of #360)', async () => {
    await enrolled()
    const path = await backUp()
    await rename(path, `${path}.tmp`)
    await writeFile(join(backups, 'mine.tmp'), '')
    clock += KEEP_BACKUPS_MS / 7 - 1
    await backUp()
    expect(await files()).toContain(basename(`${path}.tmp`))
    clock += 1
    await backUp()
    expect(await files()).not.toContain(basename(`${path}.tmp`))
    expect(await files()).toContain('mine.tmp')
  })

  it('makes none of a file the relay would refuse, or of none, and removes nothing then', async () => {
    await expect(run('backup')).rejects.toThrow(/no relay file/)
    await enrolled()
    await backUp()
    clock += 2 * KEEP_BACKUPS_MS
    await writeFile(data, '{"version":6}')
    await expect(run('backup')).rejects.toThrow(/relay file/)
    expect(await files()).toHaveLength(2)
  })

  // Review of #360: a disk's own mount point is still there, and empty, with no disk.
  it('makes none where the disk is not mounted: no folder, or an empty one', async () => {
    await enrolled()
    await rm(backups, { recursive: true })
    await expect(run('backup')).rejects.toThrow(/mounted/)
    expect(await readdir(dir)).not.toContain('backups')
    await mkdir(backups)
    await expect(run('backup')).rejects.toThrow(/mounted.*new folder.*make an empty file/)
    expect(await files()).toEqual([])
    await writeFile(join(backups, MARKER), '')
    await backUp()
  })

  it('needs its key, and one that is a key', async () => {
    await enrolled()
    await writeFile(env.KINVUE_RELAY_BACKUP_KEY!, '{}')
    await expect(run('backup')).rejects.toThrow(/not a backup key/)
    await rm(env.KINVUE_RELAY_BACKUP_KEY!)
    await expect(run('backup')).rejects.toThrow(/Make one first/)
  })
})

describe('restoring one', () => {
  it('has a running relay’s devices carry on from it, on a server with nothing left', async () => {
    const lines: string[] = []
    const start = (): Promise<Running> =>
      startRelay(
        { dataFile: data, host: '127.0.0.1', port: 0, tls: null, trustedProxy: null },
        { log: () => undefined, tell: (l) => lines.push(l), showToken: true },
        () => clock,
      )
    let relay = await start()
    try {
      const device = identity()
      const ann = identity()
      const token = lines.at(-1)!.trim()
      const body = { token, receiveKey: receiveKey() }
      expect((await call(relay.url, device, { method: 'POST', path: ROUTES.enrol, body, at: clock })).status).toBeLessThan(300)
      await relay.close()
      await createRelayStore(data).enrolViewer(ann.key, receiveKey(), clock)
      relay = await start()
      const envelopes = [{ viewer: ann.key, stream: 1, sealed: sealed('one') }]
      expect((await call(relay.url, device, { method: 'POST', path: ROUTES.envelopes, body: { envelopes }, at: clock })).status).toBeLessThan(300)
      const before = await readFile(data, 'utf8')

      // Beside the relay, which holds its lock, and which a restore is refused beside.
      await backUp()
      await rename(data, join(dir, 'moved.json'))
      await expect(run('restore')).rejects.toThrow(/Another relay/)
      expect(asked).toBe(0)
      await rename(join(dir, 'moved.json'), data)

      await relay.close()
      data = join(dir, 'new', 'server', 'relay.json')
      env.KINVUE_RELAY_DATA = data
      clock += 3 * 60 * 60 * 1000
      expect(await run('restore')).toBe(0)
      expect(await readFile(data, 'utf8')).toBe(before)
      expect(told.join('\n')).toMatch(/was made on 2026-12-30 19:10 UTC, 3 hours ago\.\nIt has a check-in device and 1 phone\.\nRestored to/)
      relay = await start()
      const got = await call(relay.url, ann, { method: 'GET', path: ROUTES.envelopes, at: clock })
      expect(got).toMatchObject({ status: 200, json: { envelopes: [{ stream: 1, sealed: sealed('one') }] } })
      expect((await call(relay.url, device, { method: 'GET', path: ROUTES.deliveries, at: clock })).status).toBe(200)
    } finally {
      await relay.close().catch(() => undefined)
    }
  })

  it('never goes over a file that is there, whatever is in it', async () => {
    await enrolled()
    await backUp()
    for (const held of [await readFile(data, 'utf8'), 'damaged']) {
      await writeFile(data, held)
      await expect(run('restore')).rejects.toThrow(/already.*newer than any backup/)
      expect(asked).toBe(0)
      expect(await readFile(data, 'utf8')).toBe(held)
    }
    // And its lock is let go of, for the relay to start.
    expect(await readdir(dir)).not.toContain('relay.json.lock')
  })

  it('takes the newest, by the date inside and not the name', async () => {
    const { store } = await enrolled()
    const older = await backUp()
    clock += 60_000
    await store.enrolViewer(identity().key, receiveKey(), clock)
    const newer = await backUp()
    // Names swapped, as copying about might.
    await rename(newer, join(backups, 'aaa.kinvue-backup'))
    await rename(older, join(backups, 'relay-2027-01-01T00-00-00-000Z.kinvue-backup'))
    const now = await readFile(data, 'utf8')
    await rm(data)
    expect(await run('restore')).toBe(0)
    expect(await readFile(data, 'utf8')).toBe(now)
  })

  it('refuses one that is not the newest, there or beside it, unless told to', async () => {
    const { store } = await enrolled()
    const older = await backUp()
    const then = await readFile(data, 'utf8')
    clock += 60_000
    await store.enrolViewer(identity().key, receiveKey(), clock)
    const newer = await backUp()
    await rm(data)
    await expect(run('restore', older)).rejects.toThrow(/may not be the newest/)
    expect(told).toEqual([expect.stringContaining(`${newer} is newer`)])
    // On another machine, with no folder of backups set.
    delete env.KINVUE_RELAY_BACKUP_DIR
    delete env.KINVUE_RELAY_BACKUP_KEY
    await expect(run('restore', older)).rejects.toThrow(/may not be the newest/)
    expect(await run('restore', '--not-newest', older)).toBe(0)
    expect(await readFile(data, 'utf8')).toBe(then)
    await rm(data)
    expect(await run('restore', newer)).toBe(0)
  })

  it('takes one named with the usual folder gone, and says when there is none', async () => {
    await enrolled()
    const path = await backUp()
    const elsewhere = join(dir, 'usb')
    await rename(backups, elsewhere)
    await rm(data)
    await expect(run('restore')).rejects.toThrow(/There is no backup in/)
    expect(await run('restore', path.replace(backups, elsewhere))).toBe(0)
  })

  // Review of #360: it said so, and went on to the one before it.
  it.each(['altered', 'cut short', 'of another key'])('refuses the one before a newest that is %s, named or not, unless told to', async (how) => {
    await enrolled()
    const good = await backUp()
    clock += 60_000
    const bad = await backUp()
    const whole = await readFile(bad, 'utf8')
    const { sealed: was } = JSON.parse(whole) as { sealed: string }
    await writeFile(
      bad,
      how === 'altered'
        ? whole.replace(was, (was.startsWith('A') ? 'B' : 'A') + was.slice(1))
        : how === 'cut short'
          ? whole.slice(0, 200)
          : sealBackup(await readFile(data, 'utf8'), newBackupKey().key, clock),
    )
    await rm(data)
    for (const named of [[], [good]]) {
      told = []
      for (const check of [[], ['--check']]) {
        await expect(run('restore', ...check, ...named)).rejects.toThrow(`${good}, from 2026-12-30 19:10 UTC, may not be the newest`)
      }
      expect(told[0]).toContain(bad)
      expect(told[0]).toMatch(how === 'of another key' ? /another backup key/ : /damaged/)
      expect(await readdir(dir)).not.toContain('relay.json')
      expect(await run('restore', '--not-newest', ...named)).toBe(0)
      expect(told.join()).toContain(`${good} was made on`)
      await rm(data)
    }
    await expect(run('restore', bad)).rejects.toThrow(/damaged|another backup key/)
  })

  it('minds nothing that is older, or is no backup by its name', async () => {
    await enrolled()
    await writeFile(join(backups, 'relay-2026-12-01T00-00-00-000Z.kinvue-backup'), 'cut')
    await writeFile(join(backups, 'notes.txt'), 'mine')
    await backUp()
    await rm(data)
    expect(await run('restore')).toBe(0)
    // One whose name says nothing may be newer.
    await rm(data)
    await writeFile(join(backups, 'moved.kinvue-backup'), 'cut')
    await expect(run('restore')).rejects.toThrow(/may not be the newest/)
  })

  // Review of #360: it came first for good.
  it('refuses one dated after now, and the one before it unless told to', async () => {
    const { store } = await enrolled()
    const right = await backUp()
    const then = await readFile(data, 'utf8')
    const at = clock
    clock += 30 * 24 * 60 * 60 * 1000
    await store.enrolViewer(identity().key, receiveKey(), clock)
    const ahead = await backUp()
    const later = await readFile(data, 'utf8')
    await rm(data)
    clock = at + 60_000
    await expect(run('restore')).rejects.toThrow(`${right}, from`)
    expect(told).toEqual([expect.stringMatching(/2027-01-29 19:10 UTC, .*still to come/)])
    // Named, it is refused as much, and taken when that is meant.
    await expect(run('restore', ahead)).rejects.toThrow(`${ahead}, from`)
    expect(await run('restore', '--not-newest')).toBe(0)
    expect(await readFile(data, 'utf8')).toBe(then)
    await rm(data)
    expect(await run('restore', '--not-newest', ahead)).toBe(0)
    expect(await readFile(data, 'utf8')).toBe(later)
    // With no other, as on a new server whose clock is not set: none is taken for it.
    await rm(data)
    await rm(right)
    await expect(run('restore', '--not-newest')).rejects.toThrow(/clock is wrong, set it/)
    clock = Date.parse('2027-01-29T19:10:31.122Z')
    await expect(run('restore')).rejects.toThrow(/clock is wrong, set it/)
    clock += 1
    expect(await run('restore')).toBe(0)
  })

  // Second review of #360: `backup` failed, and a restore took the one from before without a word.
  it('stops as `backup` does where the clock was set back by minutes', async () => {
    const { store } = await enrolled()
    const before = await backUp()
    clock -= 20 * 60_000
    await store.enrolViewer(identity().key, receiveKey(), clock)
    expect(await run('backup')).toBe(1)
    const after = printed.at(-1)!
    const newest = await readFile(data, 'utf8')
    await rm(data)
    clock += 60_000
    await expect(run('restore')).rejects.toThrow(`${after}, from`)
    expect(told.join('\n')).toContain(`${before} is dated`)
    expect(await run('restore', '--not-newest')).toBe(0)
    expect(await readFile(data, 'utf8')).toBe(newest)
  })

  it('refuses one whose date was changed, or that this server’s key did not make', async () => {
    await enrolled()
    const path = await backUp()
    const kept = await readFile(path, 'utf8')
    const { to, mark } = JSON.parse(await readFile(env.KINVUE_RELAY_BACKUP_KEY!, 'utf8')) as { to: string; mark: string }
    const text = await readFile(data, 'utf8')
    await rm(data)
    // Whoever keeps the copies can read `to` in each, and cannot make one that opens.
    const forged = sealBackup(text, { to, mark: newBackupKey().key.mark }, clock)
    for (const bad of [kept.replace(String(clock), String(clock + 1)), forged]) {
      await writeFile(path, bad)
      await expect(run('restore', path)).rejects.toThrow(/does not open/)
    }
    await writeFile(path, sealBackup(text, { to, mark }, clock))
    expect(await run('restore', path)).toBe(0)
  })

  it('leaves no folder behind for a relay’s file it does not restore (review of #360)', async () => {
    await enrolled()
    await backUp()
    env.KINVUE_RELAY_DATA = join(dir, 'mistyped', 'relay.json')
    const key = typed
    typed = 'no'
    await expect(run('restore')).rejects.toThrow(/not a restore key/)
    expect(await readdir(dir)).not.toContain('mistyped')
    typed = key
    expect(await run('restore')).toBe(0)
    expect(await readdir(join(dir, 'mistyped'))).toEqual(['relay.json', 'relay.json.backup'])
  })

  it('is refused beside a relay started while the key was typed, where there was no folder', async () => {
    await enrolled()
    await backUp()
    const elsewhere = join(dir, 'new', 'relay.json')
    env.KINVUE_RELAY_DATA = elsewhere
    let relay: Running | null = null
    const askKey = async (): Promise<string> => {
      await mkdir(join(dir, 'new'))
      relay = await startRelay(
        { dataFile: elsewhere, host: '127.0.0.1', port: 0, tls: null, trustedProxy: null },
        { log: () => undefined, tell: () => undefined, showToken: false },
        () => clock,
      )
      await rm(elsewhere, { force: true })
      return typed
    }
    try {
      const console = { print: () => undefined, tell: () => undefined, askKey }
      await expect(runCommand(['restore'], env, console, () => clock)).rejects.toThrow(/Another relay/)
    } finally {
      await (relay as Running | null)?.close()
    }
  })

  it('takes the key as pasted, and says what is no key', async () => {
    await enrolled()
    await backUp()
    const key = typed
    for (const bad of ['', 'kinvue-restore-', key.slice(0, -1), key.slice('kinvue-restore-'.length)]) {
      typed = bad
      await expect(run('restore', '--check')).rejects.toThrow(/not a restore key/)
    }
    typed = `  ${key} \r`
    expect(await run('restore', '--check')).toBe(0)
    typed = newBackupKey().restoreKey
    await expect(run('restore', '--check')).rejects.toThrow(/no backup there both opens/)
    expect(told).toContainEqual(expect.stringMatching(/made with another backup key/))
  })

  it('checks one without restoring it, a relay there and running or not', async () => {
    await enrolled()
    await backUp()
    const before = await readFile(data, 'utf8')
    delete env.KINVUE_RELAY_DATA
    expect(await run('restore', '--check')).toBe(0)
    expect(told.at(-1)).toMatch(/It opens.*Nothing was restored/)
    expect(await readFile(data, 'utf8')).toBe(before)
  })

  it('does not restore what the relay would not start on', async () => {
    const { to, mark } = JSON.parse(await readFile(env.KINVUE_RELAY_BACKUP_KEY!, 'utf8')) as { to: string; mark: string }
    await writeFile(join(backups, 'a.kinvue-backup'), sealBackup('{"version":99}', { to, mark }, clock))
    await expect(run('restore')).rejects.toThrow(/newer than this relay reads/)
    expect(await readdir(dir)).not.toContain('relay.json')
  })
})

describe('one made while a recovery card was in use', () => {
  const ann = identity()
  /** The file gone, and a backup from while the card was in use, `after` it was used. */
  async function inUse(after: number) {
    const relay = await enrolled(ann)
    await cardUsed(relay, ann)
    await backUp()
    await rm(data)
    clock += after
  }

  // Second review of #360: with a day left it was not asked, and nobody there knew to open Kinvue.
  it.each([
    [CARD_WAIT_MS, /are over, so a relay started on this ends sharing for everyone/, false],
    [CARD_WAIT_MS - 1, /ends sharing for everyone on 2027-01-02 19:10 UTC, even if/, true],
    [1, /ends sharing for everyone on 2027-01-02 19:10 UTC, even if/, true],
  ])('is not restored until it is said whether the card was called off (%i ms on)', async (after, words, timeLeft) => {
    await inUse(after)
    const refused = await run('restore').catch((err: unknown) => String(err))
    expect(refused).toMatch(/--card-was-called-off.*--card-still-in-use/)
    // What to answer when nobody knows, while there is an answer that is safe.
    if (timeLeft) expect(refused).toMatch(/cannot find out.*before 2027-01-02 19:10 UTC/)
    else expect(refused).not.toMatch(/cannot find out/)
    expect(told.join('\n')).toMatch(words)
    expect(await readdir(dir)).not.toContain('relay.json')
    // Looking at it asks nothing, and says nothing was done, whatever is answered.
    for (const answer of [[], ['--card-was-called-off']]) {
      told = []
      expect(await run('restore', '--check', ...answer)).toBe(0)
      expect(told.join('\n')).not.toMatch(/Restored/)
      expect(told.at(-1)).toMatch(/Nothing was restored/)
    }
  })

  it('called off since: sharing goes on, and the card is there to be taken away', async () => {
    await inUse(CARD_WAIT_MS)
    expect(await run('restore', '--card-was-called-off')).toBe(0)
    expect(told.join('\n')).toMatch(/can be used again until Kinvue is opened/)
    const store = createRelayStore(data)
    await store.expire(clock)
    expect(await store.cardStanding(clock)).toMatchObject({ card: expect.any(String), use: null, viewers: [{ viewer: ann.key }] })
  })

  it('not called off: sharing ends, as the card said', async () => {
    await inUse(CARD_WAIT_MS)
    expect(await run('restore', '--card-still-in-use')).toBe(0)
    const store = createRelayStore(data)
    await store.expire(clock)
    expect(await store.roleOf(ann.key)).toBe('ended')
  })

  it.each(['ended everything', 'been called off'])('that had %s by then is asked nothing', async (which) => {
    const relay = await enrolled(ann)
    const { cancel } = await cardUsed(relay, ann)
    if (which === 'been called off') expect(await cancel()).toBe('cancelled')
    else {
      clock += CARD_WAIT_MS
      await relay.store.expire(clock)
    }
    await backUp()
    await rm(data)
    expect(await run('restore')).toBe(0)
    expect(told.join('\n')).not.toMatch(/recovery card/)
  })
})

// Review of #360: Ctrl+C ended the program as if it had restored something.
describe('the restore key, typed at a terminal', () => {
  const typing = (keys: string, terminal = true) => {
    const input = new PassThrough()
    const said: string[] = []
    const key = keyFrom(input, terminal, (text) => said.push(text))
    input.write(keys)
    return { input, said, key }
  }

  it('is read to Enter, and none of it is shown', async () => {
    const { said, key } = typing('kinvue-restore-x\r')
    expect(await key).toBe('kinvue-restore-x')
    expect(said).toEqual(['Restore key (not shown as you type): ', '\n'])
  })

  it('and Ctrl+C there is a failure, that says so', async () => {
    await expect(typing('kinvue\x03').key).rejects.toThrow(/^Stopped\. Nothing was restored/)
  })

  it('and Ctrl+D, or a pipe with nothing in it, is no key', async () => {
    expect(await typing('\x04').key).toBe('')
    const piped = typing('', false)
    piped.input.end()
    expect(await piped.key).toBe('')
    expect(piped.said).toEqual([])
  })

  it('stopped, lets go of the lock', async () => {
    await enrolled()
    await backUp()
    await rm(data)
    const { key } = typing('\x03')
    key.catch(() => undefined)
    const console = { print: () => undefined, tell: () => undefined, askKey: () => key }
    await expect(runCommand(['restore'], env, console, () => clock)).rejects.toThrow(/Stopped/)
    expect(await readdir(dir)).not.toContain('relay.json.lock')
  })
})

describe('the commands', () => {
  it('say how they are used when they are not', async () => {
    for (const args of [[], ['stop'], ['backup', 'x'], ['backup-key', '--force'], ['backup', '--from-restore-key'], ['restore', '--force'], ['restore', '-check'], ['restore', 'a', 'b']]) {
      told = []
      expect(await run(...args), args.join(' ')).toBe(2)
      expect(told.join('\n')).toMatch(/^Usage: node main\.js start/)
    }
    expect(restoreChoicesFrom(['--card-was-called-off', '--card-still-in-use'])).toBeNull()
    expect(restoreChoicesFrom(['--check', 'a'])).toEqual({ file: 'a', check: true, notNewest: false, card: null })
  })

  it.each(['KINVUE_RELAY_BACKUP_DIR', 'KINVUE_RELAY_BACKUP_KEY', 'KINVUE_RELAY_DATA'])('need %s, as an absolute path', async (name) => {
    for (const value of [undefined, '', './here']) {
      if (value === undefined) delete env[name]
      else env[name] = value
      expect(await run('backup')).toBe(1)
      expect(told.at(-1)).toContain(name)
    }
  })

  it('refuse a relative folder of backups to restore from, and ask for one or a file, before the key', async () => {
    env.KINVUE_RELAY_BACKUP_DIR = './here'
    expect(await run('restore')).toBe(1)
    delete env.KINVUE_RELAY_BACKUP_DIR
    await expect(run('restore')).rejects.toThrow(/Name the backup/)
    await expect(run('restore', join(dir, 'none'))).rejects.toThrow(`There is no file at ${join(dir, 'none')}`)
    await expect(run('restore', env.KINVUE_RELAY_BACKUP_KEY!)).rejects.toThrow(/not a backup/)
    expect(asked).toBe(0)
  })
})
