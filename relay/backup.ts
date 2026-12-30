import {
  createCipheriv,
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  type KeyObject,
} from 'node:crypto'
import { readdir, readFile, rm } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { cardEndsAt } from '@kinvue/core/sync/card'
import { isKey, isObject } from '@kinvue/core/sync/protocol'
import { replaceFile, writeOnce } from '@kinvue/core/session/replace'
import { RELAY_FILE_MODE, relayFileSummary, withCardUnused } from './store'

/**
 * Backups of the relay's file (KV-359), made while it runs and restored by hand: `main.ts` has
 * the commands. The file holds nothing the relay can open, but it says who is paired with whom,
 * when check-ins arrive and who was ever cut off (T20), and a backup is a copy outside its mode.
 *
 * - **What makes a backup cannot open one.** The server keeps a public key, and the household
 *   the private one, somewhere else: the *restore key*. So neither the server nor wherever the
 *   copies go shows more than the relay's file does now, not what retention has since dropped
 *   from it. And the key is not lost with the server, which is the day a backup is for.
 * - **What did not make a backup cannot forge one.** Sealing to a public key says nothing of who
 *   sealed, and a file put among the copies would name its own check-in device. So the server
 *   keeps a second secret beside that key, made from the restore key, which goes into every
 *   backup's own key (`keyFor`): only what holds one of the two makes a backup that opens.
 * - **Each is dated inside what is authenticated**, by this machine's clock, and a restore goes
 *   by that and not by a file's name or time, which copying changes: only the newest is right to
 *   restore (T21). The date is readable without the key, as the name says it anyway.
 *
 * X25519, HKDF-SHA256 and AES-256-GCM, all Node's own: the relay is one file with nothing
 * installed beside it.
 */

const FORMAT = 'kinvue-relay-backup/1'
const KEY_FORMAT = 'kinvue-relay-backup-key/1'
const RESTORE = 'kinvue-restore-'

/** How long this machine's own copies are kept once a newer one is made. */
export const KEEP_BACKUPS_MS = 7 * 24 * 60 * 60 * 1000

/** What the server keeps to make backups with. */
interface BackupKey {
  /** The restore key's public half, base64url. */
  to: string
  /** What shows that a backup was made with this file, base64url. */
  mark: string
}

/** A backup as it is written: everything but `sealed` is authenticated with it. */
interface Backup {
  format: typeof FORMAT
  madeAt: number
  to: string
  /** The public half of a key pair made for this one backup. */
  from: string
  /** The relay's file, sealed, with AES-GCM's tag at its end. */
  sealed: string
}

/** Something a person running a command has to be told, in words of ours. */
export class BackupError extends Error {}

const text64 = (bytes: ArrayBuffer | Uint8Array): string => Buffer.from(bytes as Uint8Array).toString('base64url')
const bytes64 = (text: string): Buffer => Buffer.from(text, 'base64url')

/** What comes before the 32 bytes of an X25519 key in its DER (RFC 8410). */
const PUBLIC_DER = Buffer.from('302a300506032b656e032100', 'hex')
const PRIVATE_DER = Buffer.from('302e020100300506032b656e04220420', 'hex')
const publicOf = (raw: string): KeyObject =>
  createPublicKey({ key: Buffer.concat([PUBLIC_DER, bytes64(raw)]), format: 'der', type: 'spki' })
const privateOf = (raw: Buffer): KeyObject =>
  createPrivateKey({ key: Buffer.concat([PRIVATE_DER, raw]), format: 'der', type: 'pkcs8' })
const rawPublic = (key: KeyObject): string =>
  text64(createPublicKey(key).export({ type: 'spki', format: 'der' }).subarray(PUBLIC_DER.length))

const markOf = (secret: Buffer): string =>
  text64(hkdfSync('sha256', secret, Buffer.alloc(0), `${KEY_FORMAT}\nmark`, 32))

/** A new restore key, and what the server keeps of it. */
export function newBackupKey(): { restoreKey: string; key: BackupKey } {
  const { privateKey } = generateKeyPairSync('x25519')
  const secret = privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(PRIVATE_DER.length)
  return {
    restoreKey: RESTORE + text64(secret),
    key: { to: rawPublic(privateKey), mark: markOf(secret) },
  }
}

/** The AES key and nonce of one backup, and what is authenticated with it. No two share a key. */
function keyFor(shared: Buffer, mark: string, head: Omit<Backup, 'sealed'>) {
  const about = Buffer.from([head.format, String(head.madeAt), head.to, head.from].join('\n'), 'utf8')
  const made = Buffer.from(hkdfSync('sha256', Buffer.concat([shared, bytes64(mark)]), Buffer.alloc(0), about, 44))
  return { key: made.subarray(0, 32), nonce: made.subarray(32), about }
}

/** `text`, the relay's file, sealed as a backup made at `madeAt`. */
export function sealBackup(text: string, { to, mark }: BackupKey, madeAt: number): string {
  const own = generateKeyPairSync('x25519')
  const head = { format: FORMAT, madeAt, to, from: rawPublic(own.privateKey) } as const
  const shared = diffieHellman({ privateKey: own.privateKey, publicKey: publicOf(to) })
  const { key, nonce, about } = keyFor(shared, mark, head)
  const cipher = createCipheriv('aes-256-gcm', key, nonce).setAAD(about)
  const sealed = Buffer.concat([cipher.update(text, 'utf8'), cipher.final(), cipher.getAuthTag()])
  return `${JSON.stringify({ ...head, sealed: text64(sealed) } satisfies Backup)}\n`
}

const TAG_BYTES = 16

/** `text` as a backup, still sealed, or null when it is none. */
function backupIn(text: string): Backup | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (!isObject(parsed)) return null
  const { format, madeAt, to, from, sealed } = parsed
  const dated = Number.isSafeInteger(madeAt) && Math.abs(madeAt as number) <= 8.64e15
  const whole = format === FORMAT && dated && isKey(to) && isKey(from) && typeof sealed === 'string'
  return whole ? (parsed as unknown as Backup) : null
}

/** A restore key as typed or pasted, or null when it has not the shape of one. */
export function restoreKeyOf(typed: string): Buffer | null {
  const text = typed.trim()
  const raw = text.startsWith(RESTORE) ? text.slice(RESTORE.length) : ''
  // `isKey`: 32 bytes in the one spelling base64url has for them.
  return isKey(raw) ? bytes64(raw) : null
}

/** What `backup` holds, or null when `secret` does not open it. */
function opened(backup: Backup, secret: Buffer): string | null {
  const own = privateOf(secret)
  const { sealed, ...head } = backup
  const bytes = bytes64(sealed)
  if (bytes.length < TAG_BYTES) return null
  try {
    const shared = diffieHellman({ privateKey: own, publicKey: publicOf(backup.from) })
    const { key, nonce, about } = keyFor(shared, markOf(secret), head)
    const cipher = createDecipheriv('aes-256-gcm', key, nonce).setAAD(about)
    cipher.setAuthTag(bytes.subarray(-TAG_BYTES))
    return cipher.update(bytes.subarray(0, -TAG_BYTES), undefined, 'utf8') + cipher.final('utf8')
  } catch {
    return null
  }
}

/** Where the relay's backups go, and the server's half of their key. */
export interface BackupConfig {
  dir: string
  keyFile: string
}

export const BACKUP_DIR_WANTED =
  'Set KINVUE_RELAY_BACKUP_DIR to the folder backups go in, as an absolute path.'

/** `KINVUE_RELAY_BACKUP_DIR` and `KINVUE_RELAY_BACKUP_KEY` from `env`, or what is wrong. */
export function backupConfigFrom(env: Record<string, string | undefined>): BackupConfig | string {
  const dir = env.KINVUE_RELAY_BACKUP_DIR ?? ''
  const keyFile = env.KINVUE_RELAY_BACKUP_KEY ?? ''
  if (!isAbsolute(dir)) return BACKUP_DIR_WANTED
  if (!isAbsolute(keyFile)) {
    return (
      'Set KINVUE_RELAY_BACKUP_KEY to the file this server keeps its half of the backup key in, ' +
      'as an absolute path, for example /var/lib/kinvue/backup-key.json.'
    )
  }
  return { dir, keyFile }
}

const codeOf = (err: unknown): string | undefined => (err as NodeJS.ErrnoException).code

/** Makes the server's half at `keyFile`, and returns the restore key, for the only time. */
export async function makeBackupKey(keyFile: string): Promise<string> {
  const { restoreKey, key } = newBackupKey()
  try {
    await writeOnce(keyFile, `${JSON.stringify({ format: KEY_FORMAT, ...key })}\n`, RELAY_FILE_MODE)
  } catch (err) {
    if (codeOf(err) !== 'EEXIST') throw err
    throw new BackupError(
      `There is a backup key at ${keyFile} already, and it was left as it is. To make another, ` +
        'move that file away first, and keep the restore key that goes with it: backups made ' +
        'until now open only with that one.',
    )
  }
  return restoreKey
}

async function backupKeyAt(keyFile: string): Promise<BackupKey> {
  let text: string
  try {
    text = await readFile(keyFile, 'utf8')
  } catch (err) {
    if (codeOf(err) !== 'ENOENT') throw err
    throw new BackupError(`There is no backup key at ${keyFile}. Make one first: node main.js backup-key`)
  }
  let parsed: unknown = null
  try {
    parsed = JSON.parse(text)
  } catch {
    // Refused below.
  }
  if (!isObject(parsed) || parsed.format !== KEY_FORMAT || !isKey(parsed.to) || !isKey(parsed.mark)) {
    throw new BackupError(`${keyFile} is not a backup key, so no backup was made.`)
  }
  return { to: parsed.to, mark: parsed.mark }
}

/** A backup's name says when it was made, for a person; a restore reads the date inside. */
const nameOf = (madeAt: number): string =>
  `relay-${new Date(madeAt).toISOString().replace(/[:.]/g, '-')}.kinvue-backup`
const NAMED = /^relay-[0-9TZ-]+\.kinvue-backup$/
const ANY = /\.kinvue-backup$/

/** A backup in a folder: where it is, and what can be read of it unopened. */
interface Found {
  path: string
  madeAt: number
  to: string
}

/** The backups in `dir` whose names match. One that is no backup is left out. */
async function backupsIn(dir: string, names: RegExp): Promise<Found[]> {
  const found: Found[] = []
  for (const name of await readdir(dir)) {
    if (!names.test(name)) continue
    const path = join(dir, name)
    const backup = backupIn(await readFile(path, 'utf8').catch(() => ''))
    // Not kept whole: a week of them is more than one relay's file.
    if (backup !== null) found.push({ path, madeAt: backup.madeAt, to: backup.to })
  }
  return found
}

export interface MadeBackup {
  path: string
  /** How many of this machine's own older ones were removed after it. */
  removed: number
}

/**
 * A backup of `dataFile` made now, and then its own earlier ones past `KEEP_BACKUPS_MS` removed.
 *
 * Beside a running relay, and without its lock: the relay puts each new file in place whole
 * (`replaceFile`), so what is read is always one it wrote, and nothing here writes to it.
 *
 * - **Read as the relay reads it first.** One the relay would refuse is no backup, and would
 *   have the good ones removed after it.
 * - **The folder is never made.** Backups go to another disk, and one not mounted leaves an
 *   empty place: made there, the copies would sit on the disk they are a guard against losing.
 * - **Old ones go**, because they keep what the relay's own retention has dropped (T4), and
 *   because the newest is the only one right to restore (T21). Only those with a name this
 *   gives, made with this key; what was copied elsewhere is whoever copied it's to remove.
 */
export async function makeBackup(dataFile: string, config: BackupConfig, now: number): Promise<MadeBackup> {
  const key = await backupKeyAt(config.keyFile)
  let text: string
  try {
    text = await readFile(dataFile, 'utf8')
  } catch (err) {
    if (codeOf(err) !== 'ENOENT') throw err
    throw new BackupError(`There is no relay file at ${dataFile}, so there is nothing to back up.`)
  }
  relayFileSummary(text)
  const path = join(config.dir, nameOf(now))
  try {
    // Renamed into place and not linked, as `writeOnce` does: a USB disk may have no links.
    await replaceFile(path, sealBackup(text, key, now), RELAY_FILE_MODE)
  } catch (err) {
    if (codeOf(err) !== 'ENOENT') throw err
    throw new BackupError(`There is no folder at ${config.dir}, so no backup was made. Is its disk mounted?`)
  }
  let removed = 0
  for (const old of await backupsIn(config.dir, NAMED)) {
    if (old.to !== key.to || now - old.madeAt < KEEP_BACKUPS_MS) continue
    await rm(old.path, { force: true })
    removed += 1
  }
  return { path, removed }
}

/** What whoever restores has said, in the command's options. */
export interface RestoreChoices {
  /** This one, or the newest in the folder of backups. */
  file: string | null
  /** Everything but writing: that a backup opens, and what it is. */
  check: boolean
  /** Not the newest, and meant. */
  notNewest: boolean
  /** Of a recovery card in use in it: since called off, or not; null when not said. */
  card: 'called-off' | 'in-use' | null
}

const DAY_MS = 24 * 60 * 60 * 1000

/** How long before `now`, in the largest unit that says something. */
function ago(at: number, now: number): string {
  const past = now - at
  if (past < 0) return "after this machine's clock says it is now: check the clock"
  const [n, unit] =
    past >= 2 * DAY_MS
      ? [Math.floor(past / DAY_MS), 'days']
      : past >= 2 * 3_600_000
        ? [Math.floor(past / 3_600_000), 'hours']
        : [Math.floor(past / 60_000), 'minutes']
  return `${String(n)} ${unit} ago`
}
const dated = (at: number): string => new Date(at).toISOString().replace(/:\d\d\.\d+Z$/, ' UTC').replace('T', ' ')

/**
 * Restores a backup to `dataFile`, where there must be nothing, and tells `tell` what it is.
 * With no `dataFile`, everything but writing it. Returns the backup's path. The caller holds the
 * relay's lock.
 *
 * - **Never over a file that is there.** One the relay reads is newer than any backup of it,
 *   and one it does not read is for a person to move away and keep.
 * - **Only the newest** (T21) of those beside it and in the folder of backups, that this key
 *   opens; an older one only when told so. A newer one it does not open is said, and is no
 *   reason to stop: being damaged is how an older one comes to be wanted.
 * - **Never a recovery card's use without asking.** From a backup made while one was in use, the
 *   relay goes on to end every share, at its first look at the file once the 72 hours are over,
 *   before the check-in device can call it off again (KV-352). The relay cannot tell a card
 *   called off since from one that was not; whoever restores it can ask the household.
 */
export async function restoreBackup(
  dataFile: string | null,
  dir: string | null,
  choices: Omit<RestoreChoices, 'check'>,
  typedKey: string,
  tell: (line: string) => void,
  now: number,
): Promise<string> {
  const secret = restoreKeyOf(typedKey)
  if (secret === null) {
    throw new BackupError(`That is not a restore key: it starts with ${RESTORE} and has 43 characters after it.`)
  }
  if (dataFile !== null && (await isThere(dataFile))) {
    throw new BackupError(
      `There is a file at ${dataFile} already, and it was left as it is. If the relay starts on ` +
        'it, it is newer than any backup: use it. If not, move it away, keep it, and restore again.',
    )
  }
  const chosen = await theOneToRestore(dir, choices, secret, tell)
  const { path, madeAt } = chosen
  tell(`${path} was made on ${dated(madeAt)}, ${ago(madeAt, now)}.`)
  let { text } = chosen
  const { viewers, enrolled, cardUsedAt } = relayFileSummary(text)
  tell(
    `It has ${enrolled ? 'a check-in device' : 'no check-in device'} and ${String(viewers)} ` +
      `${viewers === 1 ? 'phone' : 'phones'}.`,
  )
  if (cardUsedAt !== null) {
    const ends = cardEndsAt(cardUsedAt)
    tell(
      `When it was made, a recovery card was in use, from ${dated(cardUsedAt)}. ` +
        (ends <= now
          ? 'Its 72 hours are over, so a relay started on this ends sharing for everyone.'
          : `Sharing ends for everyone on ${dated(ends)}, unless it is called off.`),
    )
    if (choices.card === null && dataFile !== null) {
      throw new BackupError(
        'Nothing was restored. Ask at the check-in computer, or whoever has the card, whether it ' +
          'was called off since. If it was, add --card-was-called-off: sharing goes on. If it was ' +
          'not, or that computer is gone, add --card-still-in-use: sharing ends as the card said.',
      )
    }
    if (choices.card === 'called-off') text = withCardUnused(text)
  }
  if (dataFile === null) {
    tell('It opens, and a relay can start on it. Nothing was restored.')
    return path
  }
  await writeOnce(dataFile, text, RELAY_FILE_MODE)
  tell(
    `Restored to ${dataFile}. Start the relay, then open Kinvue at the check-in computer: it tells ` +
      'the relay again who was approved or removed since. Check-ins the backup is too old to have ' +
      'are sent again if a phone had not collected them.',
  )
  return path
}

const isThere = (path: string): Promise<boolean> =>
  readFile(path).then(
    () => true,
    (err: unknown) => codeOf(err) !== 'ENOENT',
  )

/** The backup to restore, opened: the one named, or else the newest that opens. */
async function theOneToRestore(
  dir: string | null,
  { file, notNewest }: Pick<RestoreChoices, 'file' | 'notNewest'>,
  secret: Buffer,
  tell: (line: string) => void,
): Promise<{ path: string; madeAt: number; text: string }> {
  const named = file === null ? null : resolve(file)
  let given: { path: string; backup: Backup } | null = null
  if (named !== null) {
    const backup = backupIn(await readFile(named, 'utf8'))
    if (backup === null) throw new BackupError(`${named} is not a backup of a relay.`)
    given = { path: named, backup }
  }
  // Beside the one named too: that may be a disk the folder of backups was copied to.
  const dirs = new Set([dir, named === null ? null : dirname(named)].filter((d) => d !== null))
  if (dirs.size === 0) {
    throw new BackupError('Name the backup to restore, or set KINVUE_RELAY_BACKUP_DIR to the folder they are in.')
  }
  const all: Found[] = []
  for (const each of dirs) {
    // The folder of backups may have gone with the server, and one be named from a copy.
    const found = await backupsIn(each, ANY).catch((err: unknown): Found[] => {
      if (codeOf(err) === 'ENOENT') return []
      throw err
    })
    all.push(...found)
  }
  if (given === null && all.length === 0) throw new BackupError(`There is no backup in ${[...dirs].join(', ')}.`)
  const after = given?.backup.madeAt ?? -Infinity
  const newer = all.filter(({ madeAt }) => madeAt > after).sort((a, b) => b.madeAt - a.madeAt)
  for (const { path, madeAt } of newer) {
    const backup = backupIn(await readFile(path, 'utf8'))
    const text = backup === null ? null : opened(backup, secret)
    if (text === null) {
      tell(`${path} is dated ${dated(madeAt)}, but this key does not open it, or it is damaged.`)
      continue
    }
    if (given === null) return { path, madeAt, text }
    if (notNewest) break
    throw new BackupError(
      `Nothing was restored: ${path} is newer, from ${dated(madeAt)}. A relay restored from an ` +
        'older one forgets more of who was removed. Restore that one, or add --not-newest.',
    )
  }
  if (given === null) throw new BackupError('No backup there opens with this restore key.')
  const text = opened(given.backup, secret)
  if (text === null) {
    throw new BackupError(`${given.path} does not open: this is another backup's restore key, or it is damaged.`)
  }
  return { path: given.path, madeAt: given.backup.madeAt, text }
}
