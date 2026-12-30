import { sign } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CARD_WAIT_MS, cardBytes, cardEndingBytes, cardUseBytes, cardVoidBytes } from '@kinvue/core/sync/card'
import { ROUTES } from '@kinvue/core/sync/protocol'
import { KEEP_BACKUPS_MS, newBackupKey, sealBackup } from '../backup'
import { restoreChoicesFrom, type Running, runCommand, startRelay } from '../main'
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
let printed: string[]
let told: string[]

const run = (...args: string[]) =>
  runCommand(
    args,
    env,
    { print: (l) => printed.push(l), tell: (l) => told.push(l), askKey: () => Promise.resolve(typed) },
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
      await expect(run('restore', '--check')).rejects.toThrow(/No backup there opens/)
    }
  })

  it('never takes the place of one there', async () => {
    const before = await readFile(env.KINVUE_RELAY_BACKUP_KEY!, 'utf8')
    await expect(run('backup-key')).rejects.toThrow(/already.*restore key that goes with it/)
    expect(await readFile(env.KINVUE_RELAY_BACKUP_KEY!, 'utf8')).toBe(before)
    expect(printed).toHaveLength(1)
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

  it('removes its own past a week, once a newer one is made, and nothing else', async () => {
    await enrolled()
    const first = await backUp()
    await writeFile(join(backups, 'notes.txt'), 'mine')
    // Copied under another name by a person, and one made with another key.
    await writeFile(join(backups, 'moved.kinvue-backup'), await readFile(first))
    const other = 'relay-2026-01-01T00-00-00-000Z.kinvue-backup'
    await writeFile(join(backups, other), sealBackup('{}', newBackupKey().key, 0))
    clock += KEEP_BACKUPS_MS - 1
    const second = await backUp()
    expect(await files()).toHaveLength(5)
    clock += 1
    const third = await backUp()
    expect((await files()).map((n) => join(backups, n)).sort()).toEqual(
      [join(backups, 'moved.kinvue-backup'), join(backups, 'notes.txt'), join(backups, other), second, third].sort(),
    )
    expect(told).toEqual([expect.stringMatching(/Removed 1 /)])
  })

  it('makes none of a file the relay would refuse, or of none, and removes nothing then', async () => {
    await expect(run('backup')).rejects.toThrow(/no relay file/)
    await enrolled()
    await backUp()
    clock += 2 * KEEP_BACKUPS_MS
    await writeFile(data, '{"version":6}')
    await expect(run('backup')).rejects.toThrow(/relay file/)
    expect(await files()).toHaveLength(1)
  })

  it('does not make the folder, which is a disk not mounted', async () => {
    await enrolled()
    await rm(backups, { recursive: true })
    await expect(run('backup')).rejects.toThrow(/mounted/)
    expect(await readdir(dir)).not.toContain('backups')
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
    await expect(run('restore', older)).rejects.toThrow(`${newer} is newer`)
    // On another machine, with no folder of backups set.
    delete env.KINVUE_RELAY_BACKUP_DIR
    delete env.KINVUE_RELAY_BACKUP_KEY
    await expect(run('restore', older)).rejects.toThrow(`${newer} is newer`)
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

  it('says of a newer one that is damaged, and goes on to the one before it', async () => {
    await enrolled()
    const good = await backUp()
    clock += 60_000
    const bad = await backUp()
    const text = JSON.parse(await readFile(bad, 'utf8')) as { sealed: string }
    text.sealed = (text.sealed.startsWith('A') ? 'B' : 'A') + text.sealed.slice(1)
    await writeFile(bad, JSON.stringify(text))
    await rm(data)
    for (const named of [[], [good]]) {
      told = []
      expect(await run('restore', ...named)).toBe(0)
      expect(told[0]).toMatch(`${bad} is dated`)
      expect(told[1]).toMatch(`${good} was made on`)
      await rm(data)
    }
    await expect(run('restore', bad)).rejects.toThrow(/does not open/)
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
    await expect(run('restore', '--check')).rejects.toThrow(/No backup there opens/)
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

  it.each([
    [CARD_WAIT_MS, /ends sharing for everyone/],
    [CARD_WAIT_MS - 1, /Sharing ends for everyone on 2027-01-02 19:10 UTC, unless/],
  ])('is not restored until it is said whether the card was called off (%i ms on)', async (after, words) => {
    await inUse(after)
    await expect(run('restore')).rejects.toThrow(/--card-was-called-off.*--card-still-in-use/)
    expect(told.join('\n')).toMatch(words)
    expect(await readdir(dir)).not.toContain('relay.json')
    // Looking at it asks nothing.
    expect(await run('restore', '--check')).toBe(0)
  })

  it('called off since: sharing goes on, and the card is there to be taken away', async () => {
    await inUse(CARD_WAIT_MS)
    expect(await run('restore', '--card-was-called-off')).toBe(0)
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

describe('the commands', () => {
  it('say how they are used when they are not', async () => {
    for (const args of [[], ['stop'], ['backup', 'x'], ['backup-key', '--force'], ['restore', '--force'], ['restore', 'a', 'b']]) {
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

  it('refuse a relative folder of backups to restore from, and ask for one or a file', async () => {
    env.KINVUE_RELAY_BACKUP_DIR = './here'
    expect(await run('restore')).toBe(1)
    delete env.KINVUE_RELAY_BACKUP_DIR
    await expect(run('restore')).rejects.toThrow(/Name the backup/)
  })
})
