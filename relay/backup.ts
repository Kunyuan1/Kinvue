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
import { readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { cardEndsAt } from '@kinvue/core/sync/card'
import { isKey, isObject } from '@kinvue/core/sync/protocol'
import { replaceFile, writeOnce } from '@kinvue/core/session/replace'
import { wordsOf } from './server'
import { RELAY_FILE_MODE, relayFileSummary, withCardUnused } from './store'
import { noteBackup } from './troubles'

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

const DAY_MS = 24 * 60 * 60 * 1000

/** How long the backups in the relay's folder of them are kept, once newer ones are made. */
export const KEEP_BACKUPS_MS = 7 * DAY_MS

/** How many of the newest are kept whatever their age. */
export const KEEP_AT_LEAST = 3

/** The file that says a folder is the one for backups, and not where its disk would be mounted. */
export const MARKER = 'kinvue-relay-backups.txt'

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
  return { restoreKey: RESTORE + text64(secret), key: serverHalf(secret) }
}

/** What the server keeps of a restore key: always the same, so it can be made again from it. */
const serverHalf = (secret: Buffer): BackupKey => ({ to: rawPublic(privateOf(secret)), mark: markOf(secret) })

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

/** A restore key as typed or pasted. Throws for what has not the shape of one. */
function restoreKeyOf(typed: string): Buffer {
  const text = typed.trim()
  const raw = text.startsWith(RESTORE) ? text.slice(RESTORE.length) : ''
  // `isKey`: 32 bytes in the one spelling base64url has for them.
  if (isKey(raw)) return bytes64(raw)
  throw new BackupError(`That is not a restore key: it starts with ${RESTORE} and has 43 characters after it.`)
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

/** What `makeBackupKey` made. */
export interface MadeKey {
  /** The new restore key, for the only time, or null when it was made from one there was. */
  restoreKey: string | null
  /** Whether the backups go on the disk the server's half is on. */
  sameDisk: boolean
}

/**
 * Makes the server's half at `keyFile`: of a new restore key or, on a server that takes the place
 * of one that is gone, of the one `askKey` gives (second review of #360), so that a household has
 * one to keep and not one more for each server. And puts `MARKER` in the folder backups go in,
 * while whoever runs this is there to see that it is the one.
 *
 * Written at its own name and only where there is nothing (`wx`), not by `writeOnce`: two of these
 * at once would share its temporary file, and one could print a key that is not the one kept.
 */
export async function makeBackupKey(
  { dir, keyFile }: BackupConfig,
  askKey: (() => Promise<string>) | null,
): Promise<MadeKey> {
  const there = (): BackupError =>
    new BackupError(
      `There is a backup key at ${keyFile} already, and it was left as it is. To make another, ` +
        'move that file away first, and keep the restore key that goes with it: backups made ' +
        'until now open only with that one.',
    )
  // Before the marker, which would say that this folder is the one, with its disk perhaps not mounted.
  if (await isThere(keyFile)) throw there()
  const { restoreKey, key } =
    askKey === null ? newBackupKey() : { restoreKey: null, key: serverHalf(restoreKeyOf(await askKey())) }
  const noFolder = (folder: string) => (err: unknown) => {
    if (codeOf(err) !== 'ENOENT') throw err
    throw new BackupError(`There is no folder at ${folder}, so no key was made. Is its disk mounted?`)
  }
  await writeFile(
    join(dir, MARKER),
    'Backups of the Kinvue relay go in this folder. While this file is not here none are made, in ' +
      'case the disk they go on is not mounted.\n',
  ).catch(noFolder(dir))
  const text = `${JSON.stringify({ format: KEY_FORMAT, ...key })}\n`
  await writeFile(keyFile, text, { flag: 'wx', mode: RELAY_FILE_MODE, flush: true }).catch(async (err: unknown) => {
    if (codeOf(err) === 'EEXIST') throw there()
    // What a full disk left of it, which the next run would take for a key.
    await rm(keyFile, { force: true }).catch(() => undefined)
    return noFolder(dirname(keyFile))(err)
  })
  return { restoreKey, sameDisk: (await stat(dir)).dev === (await stat(keyFile)).dev }
}

async function backupKeyAt(keyFile: string): Promise<BackupKey> {
  let text: string
  try {
    text = await readFile(keyFile, 'utf8')
  } catch (err) {
    if (codeOf(err) !== 'ENOENT') throw err
    throw new BackupError(`There is no backup key at ${keyFile}. Make one first: node main.js backup-key, or with --from-restore-key if you have one from before.`)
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
const NAMED = /^relay-(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z\.kinvue-backup$/
const ANY = /\.kinvue-backup$/

/** The date a name of ours gives, or null for any other name. */
function dateIn(name: string): number | null {
  const [, day, h, m, s, ms] = NAMED.exec(name) ?? []
  const at = Date.parse(`${day ?? ''}T${h ?? ''}:${m ?? ''}:${s ?? ''}.${ms ?? ''}Z`)
  return Number.isNaN(at) ? null : at
}

/** A file in a folder that has a backup's name, and what can be read of it unopened. */
interface Found {
  path: string
  /** By its own date; for one cut short or damaged, by its name's, or null with none. */
  madeAt: number | null
  whole: boolean
}

/** The files in `dir` whose names match. */
async function backupsIn(dir: string, names: RegExp): Promise<Found[]> {
  const found: Found[] = []
  for (const name of await readdir(dir)) {
    if (!names.test(name)) continue
    const path = join(dir, name)
    const backup = backupIn(await readFile(path, 'utf8').catch(() => ''))
    // Its text is not kept: a folder of them is more than one relay's file.
    found.push({ path, madeAt: backup?.madeAt ?? dateIn(name), whole: backup !== null })
  }
  return found
}

export interface MadeBackup {
  path: string
  /** How many older ones were removed after it. */
  removed: number
  /** One already there and dated after this one, which a restore would stop at, or null. */
  ahead: { path: string; madeAt: number } | null
}

/**
 * A backup of `dataFile` made now, and then old ones removed.
 *
 * Beside a running relay, and without its lock: the relay puts each new file in place whole
 * (`replaceFile`), so what is read is always one it wrote, and nothing here writes to it.
 *
 * - **Read as the relay reads it first.** One the relay would refuse is no backup, and would
 *   have the good ones removed after it.
 * - **Only where `MARKER` is.** Backups go to another disk, and one not mounted leaves an empty
 *   folder in its place: the copies would sit on the disk they are a guard against losing.
 * - **Old ones go**, because they keep what the relay's own retention has dropped (T4), and
 *   because the newest is the only one right to restore (T21): any with a name this gives,
 *   whatever key made it (review of #360), past `KEEP_BACKUPS_MS`. What was copied elsewhere is
 *   whoever copied it's to remove.
 * - **But not the last few** (`KEEP_AT_LEAST`, review of #360). After a gap in the backups, or with
 *   the clock set far ahead, one run would otherwise leave this one alone.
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
  if (!(await isThere(join(config.dir, MARKER)))) {
    throw new BackupError(
      `No backup was made: ${config.dir} has no file named ${MARKER}, which backup-key puts there. ` +
        'If that folder is on another disk, is the disk mounted? If it is a new folder for backups, ' +
        'make an empty file of that name in it.',
    )
  }
  const path = join(config.dir, nameOf(now))
  // Renamed into place and not linked, as `writeOnce` does: a USB disk may have no links.
  await replaceFile(path, sealBackup(text, key, now), RELAY_FILE_MODE)

  const found = await backupsIn(config.dir, NAMED)
  const newestFirst = found.filter(({ whole }) => whole).sort((a, b) => (b.madeAt ?? 0) - (a.madeAt ?? 0))
  const last = new Set(newestFirst.slice(0, KEEP_AT_LEAST))
  let removed = 0
  for (const old of found) {
    if (last.has(old) || old.madeAt === null || now - old.madeAt < KEEP_BACKUPS_MS) continue
    await rm(old.path, { force: true })
    removed += 1
  }
  await dropUnfinished(config.dir, now)
  const [first] = newestFirst
  const isAhead = first !== undefined && first.madeAt !== null && first.madeAt > now
  return { path, removed, ahead: isAhead ? { path: first.path, madeAt: first.madeAt! } : null }
}

const TMP = '.tmp'

/**
 * What a run cut off part way left: a backup under a temporary name, which nothing reads or
 * would remove (review of #360). Not one of the last day, which another run may be writing.
 */
async function dropUnfinished(dir: string, now: number): Promise<void> {
  for (const name of await readdir(dir)) {
    const madeAt = name.endsWith(TMP) ? dateIn(name.slice(0, -TMP.length)) : null
    if (madeAt !== null && now - madeAt >= DAY_MS) await rm(join(dir, name), { force: true })
  }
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

/** How long before `now`, in the largest unit that says something. */
function ago(at: number, now: number): string {
  const past = now - at
  if (past < 0) return "after this machine's clock says it is now"
  const [n, unit] =
    past >= 2 * DAY_MS
      ? [Math.floor(past / DAY_MS), 'days']
      : past >= 2 * 3_600_000
        ? [Math.floor(past / 3_600_000), 'hours']
        : [Math.floor(past / 60_000), 'minutes']
  return `${String(n)} ${unit} ago`
}
/** A time for a person to read, to the minute. */
export const dated = (at: number): string => new Date(at).toISOString().replace(/:\d\d\.\d+Z$/, ' UTC').replace('T', ' ')

/** A backup that was opened: the relay's file in it, and when it was made. */
export interface Opened {
  text: string
  madeAt: number
}

/**
 * The relay's file as a backup has it, for `writeRestored` to put at `dataFile`, with `tell` told
 * what it is. With no `dataFile`, only to see that it opens.
 *
 * - **Never over a file that is there.** One the relay reads is newer than any backup of it,
 *   and one it does not read is for a person to move away and keep.
 * - **Only the newest** (T21) of those beside it and in the folder of backups (`theOneToRestore`).
 * - **Never a recovery card's use without asking.** From a backup made while one was in use, the
 *   relay goes on to end every share, at its first look at the file once the 72 hours are over,
 *   before the check-in device can call it off again (KV-352). The relay cannot tell a card
 *   called off since from one that was not; whoever restores it can ask the household. Asked with
 *   time left too (second review of #360): the device would call it off again by itself, but only
 *   if it is opened in time, and nobody there knows of the restore. So that nobody has to guess,
 *   the answer that is safe until then is given.
 * - **The key is asked for last** (review of #360): it is somewhere else, and is not to be fetched
 *   for something that could have been refused without it.
 */
export async function openBackup(
  dataFile: string | null,
  dir: string | null,
  choices: Omit<RestoreChoices, 'check'>,
  askKey: () => Promise<string>,
  tell: (line: string) => void,
  now: number,
): Promise<Opened> {
  if (dataFile !== null && (await isThere(dataFile))) {
    throw new BackupError(
      `There is a file at ${dataFile} already, and it was left as it is. If the relay starts on ` +
        'it, it is newer than any backup: use it. If not, move it away, keep it, and restore again.',
    )
  }
  const candidates = await candidatesIn(dir, choices.file)
  const secret = restoreKeyOf(await askKey())
  const { path, madeAt, text } = await theOneToRestore(candidates, choices.notNewest, secret, tell, now)
  tell(`${path} was made on ${dated(madeAt)}, ${ago(madeAt, now)}.`)
  const { viewers, enrolled, cardUsedAt } = relayFileSummary(text)
  tell(
    `It has ${enrolled ? 'a check-in device' : 'no check-in device'} and ${String(viewers)} ` +
      `${viewers === 1 ? 'phone' : 'phones'}.`,
  )
  if (cardUsedAt !== null) {
    const ends = cardEndsAt(cardUsedAt)
    const over = ends <= now
    tell(
      `When it was made, a recovery card was in use, from ${dated(cardUsedAt)}. ` +
        (over
          ? 'Its 72 hours are over, so a relay started on this ends sharing for everyone.'
          : `A relay started on this ends sharing for everyone on ${dated(ends)}, even if the card ` +
            'was called off since, unless Kinvue is opened at the check-in computer before then.'),
    )
    // Only looked at: nothing to answer, and nothing to say was done.
    if (dataFile === null) return { text, madeAt }
    if (choices.card === null) {
      throw new BackupError(
        'Nothing was restored. Ask at the check-in computer, or whoever has the card, whether it ' +
          'was called off since. If it was, add --card-was-called-off: sharing goes on. If it was ' +
          'not, or that computer is gone, add --card-still-in-use: sharing ends as the card said.' +
          (over
            ? ''
            : ' If you cannot find out, add --card-still-in-use, and open Kinvue at that computer ' +
              `before ${dated(ends)}: it calls the card off again if it was.`),
      )
    }
    if (choices.card === 'called-off') {
      tell(
        'Restored as called off. The card can be used again until Kinvue is opened at the check-in ' +
          'computer, which takes it away: do that soon. If it was not called off after all, whoever ' +
          'has it has to use it again.',
      )
      return { text: withCardUnused(text), madeAt }
    }
  }
  return { text, madeAt }
}

/** What `openBackup` gave, put at `dataFile`, where there is nothing. The caller holds the lock. */
export async function writeRestored(
  dataFile: string,
  { text, madeAt }: Opened,
  tell: (line: string) => void,
): Promise<void> {
  await writeOnce(dataFile, text, RELAY_FILE_MODE)
  // What it holds was last backed up then. With no note, a new server would be said to have no
  // backup from its first minute (review of #362). It is restored all the same without one.
  await noteBackup(dataFile, madeAt).catch((err: unknown) => {
    tell(`When it was backed up could not be kept beside it, so the relay does not know: ${wordsOf(err)}.`)
  })
  tell(
    `Restored to ${dataFile}. Start the relay, then open Kinvue at the check-in computer: it tells ` +
      'the relay again who was approved or removed since. Check-ins the backup is too old to have ' +
      'are sent again if a phone had not collected them.',
  )
}

const isThere = (path: string): Promise<boolean> =>
  readFile(path).then(
    () => true,
    (err: unknown) => codeOf(err) !== 'ENOENT',
  )

/** The backup named, if one was, and every one that might be newer. */
interface Candidates {
  given: { path: string; madeAt: number } | null
  all: Found[]
}

/** Looked for before the key is asked for. */
async function candidatesIn(dir: string | null, file: string | null): Promise<Candidates> {
  const named = file === null ? null : resolve(file)
  let given: Candidates['given'] = null
  if (named !== null) {
    const text = await readFile(named, 'utf8').catch((err: unknown) => {
      if (codeOf(err) === 'ENOENT') throw new BackupError(`There is no file at ${named}.`)
      throw err
    })
    const backup = backupIn(text)
    if (backup === null) throw new BackupError(`${named} is not a backup of a relay, or is damaged.`)
    given = { path: named, madeAt: backup.madeAt }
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
  return { given, all }
}

/**
 * The backup to restore, opened: the one named, or else the newest that opens.
 *
 * **Refused whenever it may not be the newest, named or not** (review of #360), unless `notNewest`
 * says that is meant. A newer one that opens is one reason. So is one that may be newer and cannot
 * be used: made with another key, damaged, or dated after now, which a clock set wrong gives and
 * which would otherwise come first for good. Each is told, with what was wrong with it.
 */
async function theOneToRestore(
  { given, all }: Candidates,
  notNewest: boolean,
  secret: Buffer,
  tell: (line: string) => void,
  now: number,
): Promise<{ path: string; madeAt: number; text: string }> {
  const to = rawPublic(privateOf(secret))
  // By no allowance, as `makeBackup` has none (second review of #360): with an hour's, a clock set
  // back by less had the one from before it taken as the newest. Another machine a little behind
  // stops only at a backup made minutes ago, and says to look at the clock.
  const ahead = (madeAt: number): boolean => madeAt > now
  const AHEAD = "which this machine's clock says is still to come. One of the two clocks was wrong."
  const read = async (path: string): Promise<{ text: string } | { wrong: string }> => {
    const backup = backupIn(await readFile(path, 'utf8'))
    if (backup === null) return { wrong: 'and is damaged.' }
    if (backup.to !== to) return { wrong: 'and was made with another backup key.' }
    const text = opened(backup, secret)
    return text === null ? { wrong: 'and does not open: it is damaged, or was not made by this relay.' } : { text }
  }

  let chosen: { path: string; madeAt: number; text: string } | null = null
  const doubts: string[] = []
  if (given !== null) {
    const got = await read(given.path)
    if ('wrong' in got) throw new BackupError(`${given.path} is dated ${dated(given.madeAt)}, ${got.wrong}`)
    if (ahead(given.madeAt)) doubts.push(`${given.path} is dated ${dated(given.madeAt)}, ${AHEAD}`)
    chosen = { ...given, text: got.text }
  }
  const newer = all
    .filter(({ madeAt }) => madeAt === null || given === null || madeAt > given.madeAt)
    .sort((a, b) => (b.madeAt ?? Infinity) - (a.madeAt ?? Infinity))
  for (const { path, madeAt, whole } of newer) {
    if (madeAt === null || !whole) {
      doubts.push(`${path} is damaged, and may be newer.`)
      continue
    }
    const got = ahead(madeAt) ? { wrong: AHEAD } : await read(path)
    if ('wrong' in got) {
      doubts.push(`${path} is dated ${dated(madeAt)}, ${got.wrong}`)
      continue
    }
    if (given === null) chosen = { path, madeAt, text: got.text }
    else doubts.push(`${path} is newer, from ${dated(madeAt)}, and opens.`)
    break
  }
  for (const doubt of doubts) tell(doubt)
  if (chosen === null) {
    throw new BackupError(
      'Nothing was restored: no backup there both opens with this restore key and is dated before ' +
        "now. If this machine's clock is wrong, set it and try again. If it is right, name the " +
        'backup to restore and add --not-newest.',
    )
  }
  if (doubts.length > 0 && !notNewest) {
    throw new BackupError(
      `Nothing was restored: ${chosen.path}, from ${dated(chosen.madeAt)}, may not be the newest. A ` +
        'relay restored from an older one forgets more of who was removed. To restore it all the ' +
        'same, add --not-newest.',
    )
  }
  return chosen
}
