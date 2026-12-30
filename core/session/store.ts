import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { chmod, copyFile, mkdir, open, readdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { failureTag } from '../capture/failure'
import { asAskedNow } from './answers'
import { checkRecord, checkTombstone, isInstant, NOT_A_RECORD } from './check'
import { checkFormat, RECORD_FORMAT, sameRecord } from './format'
import {
  EXPORT_KIND,
  exportOf,
  planRestore,
  remove as removeFrom,
  whoseExport,
  type HistoryExport,
  type Removal,
  type RestoredInto,
  type RestoreResult,
} from './lifecycle'
import {
  checkName,
  checkPerson,
  checkPersonTombstone,
  comparable,
  DEMO_PERSON_ID,
  holdsAsName,
  ownerOf,
  recordsOf,
  withPeopleFor,
  type NameProblem,
  type Person,
  type PersonTombstone,
} from './people'
import { keepToOwnUser, OWN_USER_ONLY, replaceFile, setMode } from './replace'
import type { SessionRecord, Tombstone } from './types'

/**
 * MAIN PROCESS ONLY — this module imports node:fs. The renderer reaches
 * sessions over IPC (see app/preload), never by importing this file.
 *
 * A JSON file, not SQLite, is a deliberate choice: a check-in is one
 * small record a day, so a single file is correct at this size and costs no
 * native rebuild against Electron's ABI. The interface below is the seam to
 * swap if that stops being true. See README "Known Limitations".
 */
export interface SessionStore {
  /**
   * All sessions for a person, oldest first. A seeded day is the demo's,
   * whatever `personId` it was written with, and is listed under
   * `DEMO_PERSON_ID` (KV-18) — on the way out, never written back.
   */
  list(personId: string): Promise<SessionRecord[]>
  /**
   * The ids of `personId`'s check-ins deleted here (KV-21), for the phones they were sent to
   * (KV-325). Never one merely missing: a history set aside or not yet restored deletes
   * nothing anywhere else.
   */
  deleted(personId: string): Promise<string[]>
  /**
   * When a check-in of `personId`'s was last deleted here, or null if none was (KV-346). When it
   * was *taken* is not kept, so this is all there is to say that there may have been one since
   * the last in `list`.
   */
  lastDeletedAt(personId: string): Promise<string | null>
  /**
   * Append one session. Sessions are never edited in place.
   *
   * **Idempotent** (KV-30): a record already stored, arriving again, is one
   * record, and nothing is written. A *different* record under a stored id is
   * refused, not merged and not treated as a duplicate — ids are never reused,
   * so it is a bug or a forgery, and either answer would lose one of the two
   * unseen. Any store behind this seam keeps both rules, the caregiver's
   * client's included (KV-34).
   *
   * **With `onlyIfListed`, only for someone on the list** (KV-18, review of
   * #206): a real record for anyone else is refused, decided in the same turn
   * as the write. How a check-in is stored, so a person deleted while their
   * reading waited stays deleted — a look at the list beforehand, outside this
   * turn, left a gap a deletion could land in. Without it, a real record for
   * someone the list lacks adds them, unnamed.
   */
  append(record: SessionRecord, options?: { onlyIfListed?: boolean }): Promise<void>
  /**
   * Several sessions in one write: every one of them or none (KV-228). Each is held to
   * `append`'s rules, in order, as though appended one after another — a record
   * already stored is one record, a deleted one stays deleted, a different record
   * under a stored id refuses the whole batch, and so does one under an id earlier in
   * the batch. Resolves to how many went in.
   *
   * **With `onlyIfNoneFor`, only while that person has no session here**, decided in
   * the same turn as the write: 0, and nothing written, when they have one. How the
   * demo is seeded (`demo:seed`), so a second press or a second window adds nothing.
   * Seeding was one `append` a day — a read, a rewrite and a reseal of the whole file
   * each — and a write that failed partway left part of a fortnight that the check
   * then refused ever to complete. `reseedDemo` replaces one.
   */
  appendAll(records: readonly SessionRecord[], options?: { onlyIfNoneFor?: string }): Promise<number>
  /**
   * The demo's days replaced by `records`, in one write (KV-113): all of them go and
   * these go in, or nothing changes. Resolves to how many went in. How the demo is
   * seeded again, since `appendAll` seeds only a demo with no day: an install that
   * seeded once otherwise kept that fortnight for good — an older generator's, dated
   * to the week it was drawn, or part of one a failed write left before KV-228.
   *
   * **Seeded days only, both ways.** It refuses, changing nothing, unless every one of
   * `records` is seeded, under the demo's own id, and every day the demo has is
   * seeded too. The demo takes no reading (`admits`), so that last refusal is for a
   * file the store did not write; it is what keeps the one call that deletes
   * without asking from ever deleting a measured check-in. A seeded day leaves no
   * tombstone, as `remove` leaves none. Every one of `records` goes in or nothing
   * changes: one turned away would leave the demo fewer days than it had (review
   * of #264).
   */
  reseedDemo(records: readonly SessionRecord[]): Promise<number>
  /**
   * The people who take readings here (KV-18), in the order they were added.
   * Never the demo. Everyone with a real check-in is on it: a record arriving
   * for someone it lacks adds them, unnamed.
   */
  people(): Promise<Person[]>
  /**
   * The people, whether the demo has days to show, and whether anyone real has
   * a check-in, from one read (review of #200): what the dashboard asks every
   * time it loads, on a history that may be sealed, so one pass rather than one
   * for each. A seeded day is the demo's, so it never makes `checkedIn` true.
   */
  roster(): Promise<{ people: Person[]; demo: boolean; checkedIn: boolean }>
  /** Adds someone under `name`, held to `checkName`, in one write (KV-18). */
  addPerson(name: string): Promise<NameResult>
  /** Names or renames `personId`, held to `checkName`. Changes no check-in. */
  rename(personId: string, name: string): Promise<NameResult>
  /**
   * Sets an unreadable history aside so a new, empty one can begin (KV-98).
   * Returns where the old file now is, or null when there was nothing to set
   * aside — see the implementation for why a readable file is never moved.
   */
  startNewHistory(): Promise<string | null>
  /**
   * Deletes the check-ins of `personId` that `which` names (KV-21), keeping a
   * tombstone for each real one, in one write. Returns how many were deleted.
   */
  remove(personId: string, which: Removal, now: Date): Promise<number>
  /**
   * Deletes `personId` and every one of their check-ins, in one write (KV-18):
   * their name, their check-ins (each leaving KV-21's tombstone), when they
   * were last exported, and a person tombstone of their key, so a restore
   * cannot bring them back. Returns how many check-ins went. Never the demo,
   * which is not on the list: its days go as any history's do.
   */
  removePerson(personId: string, now: Date): Promise<number>
  /** `personId`'s history as a restorable export. Reads; writes nothing. */
  exportFor(personId: string, now: Date): Promise<HistoryExport>
  /** Records that `personId`'s history was exported at `at`, for the line beside the control. */
  markExported(personId: string, at: Date): Promise<void>
  /** When `personId`'s history was last exported, or null for never. */
  lastExported(personId: string): Promise<string | null>
  /**
   * Restores an export into the history of whoever it says it is (KV-18,
   * `whoseExport`): everything it accepts, in one write, or nothing (KV-21).
   * Someone not on this computer is added in that same write. An export from
   * before keys is written only `confirmed`; until then it comes back as the
   * question to ask. Returns what it did and whose it was, or why it refused.
   */
  restore(file: unknown, options?: { confirmed?: boolean }): Promise<RestoreResult>
  /**
   * Seals a plain history with the cipher, where the cipher encrypts, in one
   * write (KV-175): at start, so an install only read from does not stay plain.
   * Resolves true if it wrote. A missing or already sealed history is left alone.
   */
  encryptAtRest(): Promise<boolean>
  /**
   * What is on disk, read without opening it (review of #187): sealed, plain,
   * or nothing yet — no file, an empty one, or a history with no check-ins and
   * no deletions. What the dashboard's protection line is a statement about.
   * Anything it cannot make sense of is `plain`: it never says "sealed" of a
   * file it does not know is.
   */
  atRest(): Promise<AtRest>
}

/** What `atRest` found on disk. */
export type AtRest = 'sealed' | 'plain' | 'nothing'

/** What naming someone did: the person as now stored, or why the name was not taken. */
export type NameResult = { ok: true; person: Person } | { ok: false; problem: NameProblem }

/**
 * How the history is encrypted at rest (KV-175): handed to the store from
 * `app/main`, where it is built from Electron's `safeStorage`, so `core/` never
 * imports Electron (KV-15) and the tests run with a stand-in in plain node.
 *
 * Sealed text travels as base64, so nothing here handles a key or a buffer.
 */
export interface StoreCipher {
  /**
   * Whether this cipher encrypts at all: false where the operating system holds
   * no real key store (Linux `basic_text`), and for the plain cipher. A history
   * written through one that does not is written plain.
   */
  readonly encrypts: boolean
  /**
   * Whether the key store can be reached right now. Asked before opening, to
   * tell "not available — it may be locked" (retryable, never set aside) from
   * "answered, and still would not open" (review of #186).
   */
  available(): boolean
  /**
   * Whether this platform can fail to open a history for a locked key store in
   * a way that looks like an answer — macOS, where a dismissed Keychain prompt
   * may — so the undecryptable sentence says to try the next launch first.
   */
  readonly lockedLooksLikeForeign: boolean
  /** `text` sealed, as base64. */
  seal(text: string): string
  /** The text `sealed` (base64) was sealed from. Throws when it will not open. */
  open(sealed: string): string
}

/** No encryption: the cipher a store gets where nothing else is given, and the tests'. */
export const PLAIN_CIPHER: StoreCipher = {
  encrypts: false,
  available: () => false,
  lockedLooksLikeForeign: false,
  seal: () => {
    throw new Error('The plain cipher does not seal.')
  },
  open: () => {
    throw new Error('The plain cipher does not open.')
  },
}

/**
 * The version an encrypted history's envelope says (KV-175). Above every plain
 * file a build from before KV-175 knows, so such a build refuses it as written
 * by a newer version and leaves it alone. Apart from `FILE_VERSION`, which the
 * sealed file keeps inside: a change any older build must not read, at either
 * level, raises this one (ARCHITECTURE.md, review of #186).
 */
const ENVELOPE_VERSION = 2

/**
 * The version this code writes and is willing to read.
 *
 * Read, not decoration (KV-13). It was written on every save and checked
 * nowhere, which implies a migration story that does not exist — and a file
 * from a later version would have been read as though it were this one, which
 * is the quiet kind of wrong. This is only about the file: each record carries
 * its own format as well (`RECORD_FORMAT`, KV-30), checked as the file is read,
 * so a record in a newer format is refused without this having to change.
 */
const FILE_VERSION = 3

/**
 * The earliest version this code reads, and the only one it upgrades (KV-18):
 * the file before people were kept in it. (Version 2 is read too, unchanged:
 * `READS_AS_CURRENT`.) Read as it is and upgraded at once — its people made from the
 * ids its real records carry, each with a fresh key — and written back as
 * `FILE_VERSION` in one write, with every record as it was. At once, because a
 * key made on every read until some later write would be a different key each
 * time. Refused as unreadable, it would have been offered *Start a new history*
 * (KV-98) — the history set aside for a version move.
 */
const UPGRADES_FROM = 1

/**
 * The earlier version read as this one, unchanged (KV-18): version 3 only adds
 * what version 2 never held — the people deleted here (`removedPeople`) — so a
 * version-2 file is a version-3 file that has deleted nobody. Nothing to make,
 * so nothing written on reading.
 *
 * **And still written, while nobody has been deleted** (review of #206). The
 * version says what the file holds (`versionOf`): 3 only once `removedPeople`
 * is there, so a build that knows only 2 refuses exactly the files that would
 * mislead it — one that has deleted someone, read past the record that keeps
 * them deleted — and goes on reading every household's that never deleted
 * anyone, as `removed` is absent until the first deletion. The cost, taken on
 * purpose: each later change of format must decide afresh which earlier
 * version it still writes, rather than every save moving to the newest.
 */
const READS_AS_CURRENT = 2

/** The version `data` is written as: the oldest that can hold what is in it. */
const versionOf = (data: FileShape): number =>
  data.removedPeople === undefined ? READS_AS_CURRENT : FILE_VERSION

/**
 * The file as it is on disk once both checks have passed.
 *
 * `version` is `number`, not `typeof FILE_VERSION`. Typing it as the literal
 * made `isFileShape` claim something it had not checked — it only looks at
 * `sessions` — and the claim was load-bearing rather than untidy: after the
 * guard, `parsed.version` narrowed to `1`, so inside the version check it
 * narrowed to `never`. The check was provably unreachable to the compiler, and
 * `String(parsed.version)` was what let it compile at all. Anyone trusting
 * that narrowing could delete the check with no type error and no failing
 * test, on a field KV-13 exists to start reading (KV-13 review).
 */
interface FileShape {
  version: number
  sessions: SessionRecord[]
  /**
   * What is kept of deleted check-ins (KV-21), checked as they are read.
   * Absent until the first deletion, so a file nothing was ever deleted from
   * is written back exactly as before.
   */
  removed?: Tombstone[]
  /**
   * When each person's history was last exported (KV-21): display only, for
   * the line beside the export control. Not checked: an entry that is not a
   * time reads as "never", since refusing a whole history over a date that
   * only feeds a sentence would cost far more than it protects.
   */
  lastExported?: Record<string, unknown>
  /**
   * The people who take readings here (KV-18), each checked as it is read.
   * Empty in a version-1 file as `read` returns it, until it is upgraded.
   */
  people: Person[]
  /**
   * What is kept of the people deleted here (KV-18): a key and a time each,
   * checked as they are read. Absent until the first, as `removed` is.
   */
  removedPeople?: PersonTombstone[]
}

/**
 * A fresh empty file, built each time rather than spread from a constant.
 *
 * `{ ...EMPTY }` is a shallow copy, so every caller shared one `sessions`
 * array — and `append` pushes into whatever `read` returned. One append on a
 * first run therefore left a record in the module-level array that every later
 * "empty" read started from. Invisible in the app, where the file exists after
 * the first write and `read` returns the parsed object instead, and invisible
 * without a test, which is what KV-13 is about.
 */
const empty = (): FileShape => ({ version: FILE_VERSION, sessions: [], people: [] })

/**
 * A file exists and this code will not risk interpreting it.
 *
 * Distinct from "no file", which is the ordinary first run. Raised rather than
 * returning an empty history because `append` is read-modify-write: a read
 * that answered "empty" for a file it could not parse would push one record
 * onto nothing and rename that over the original. The history the comparisons
 * depend on would be gone, on the one path where the app already knew
 * something was wrong (KV-13).
 *
 * The message is written for the person who will see it, not for a log, and
 * since KV-95 it reaches the dashboard in that shape: the renderer reads the
 * sentence out from behind Electron's wrapper by its tag.
 *
 * **Tagged `store-unreadable`, and that matters most on the submit path.**
 * `submit` reads history before scoring, so this can be raised after the
 * capture ran and all four questions were answered. Untagged it classified
 * `unknown`, whose copy is "Trying again is worth a go" — written for a full
 * disk or a permission, both of which can clear. This one cannot: it will
 * fail identically every time until the file is moved aside, so inviting a
 * retry is the reassuring-and-wrong direction this class exists to remove.
 *
 * The tag rides in the message because that is the only thing that survives
 * IPC — see `core/capture/failure.ts`. It is never shown: `failureDetail`
 * strips it, and Electron's wrapper with it, before a screen sees the sentence.
 */
export class UnreadableStoreError extends Error {
  constructor(path: string, why: string) {
    super(
      `${failureTag('store-unreadable')}: The check-in history at ${path} could not be read: ` +
        `${why}. Nothing has been changed.`,
    )
    this.name = 'UnreadableStoreError'
  }
}

/**
 * The history file exists but could not be opened at all: another program is
 * holding it, or its permissions refuse this app (KV-95 review).
 *
 * Until this existed the filesystem's own error went out untagged —
 * `EACCES: permission denied, open '…'` — and once the dashboard stopped
 * printing raw errors, a locked file left an empty dashboard with no cause
 * anywhere a caregiver could see. So it gets a tag and a sentence, like
 * `UnreadableStoreError`, but a different one of each: this failure can clear
 * on its own (a sync client lets go, a restore finishes), and that one cannot.
 * The filesystem's code is kept in the sentence, because it is what someone
 * helping will ask for, and the original error rides along as `cause`.
 */
export class UnreachableStoreError extends Error {
  constructor(path: string, code: string | undefined, cause: unknown) {
    super(
      `${failureTag('store-unreachable')}: The check-in history at ${path} could not be ` +
        `opened${code === undefined ? '' : ` (${code})`}. Another program may be using it, ` +
        'or its permissions may need checking. Nothing has been changed.',
      { cause },
    )
    this.name = 'UnreachableStoreError'
  }
}

/**
 * The history was written by a newer version of this app (KV-98 review).
 *
 * Not corruption: it is the person's whole history, in a format this build
 * does not read. It used to be an `UnreadableStoreError` like any other, which
 * meant *Start a new history* would set it aside — and a newer build installed
 * again afterwards would find no `sessions.json`, start from nothing, and never
 * look at the file set aside. So it has its own tag, the dashboard offers no
 * button for it, and `startNewHistory` refuses to move it: the fix is the newer
 * version, which reads it as it is. There is no migration to offer instead:
 * records are never rewritten into another format (KV-30).
 *
 * **Raised for one newer record as well as for a newer file** (KV-30): a
 * history holding a check-in this build cannot read is refused whole, as a
 * newer file is. Leaving that one out would score every later check-in against
 * a usual missing a day, with nothing to say so. And it would not stop there:
 * the check runs in `read`, which `append` uses too, so a record filtered out
 * here would be pushed past and the file renamed over without it — the record
 * gone, not merely misread (review of #182). Only a filter in `list` alone
 * would leave `append` writing it back untouched.
 *
 * Whole, and not just for the person it belongs to: a record in a format this
 * build does not know cannot be trusted to say whose it is. A viewer, which
 * knows that from the share and never rescores, holds such a record aside
 * instead (ARCHITECTURE.md, KV-30).
 */
export class NewerStoreError extends Error {
  constructor(path: string, version: number, of: 'file' | 'record') {
    super(
      of === 'file'
        ? `${failureTag('store-newer')}: The check-in history at ${path} was written by a ` +
            `newer version of Kinvue (file version ${String(version)}; this one reads version ` +
            `${String(FILE_VERSION)}). Nothing has been changed. The newer version can read it.`
        : `${failureTag('store-newer')}: The check-in history at ${path} holds check-ins ` +
            `written by a newer version of Kinvue (record format ${String(version)}; this one ` +
            `reads format ${String(RECORD_FORMAT)}). Nothing has been changed. The newer ` +
            'version can read it.',
    )
    this.name = 'NewerStoreError'
  }
}

/**
 * One entry in the history is not a check-in this build can read: not a
 * record at all, or one whose fields are not what their types say — its
 * format first (KV-30), then every field (KV-181, `checkRecord`).
 *
 * **Never set aside** (review of #182). It began as an `UnreadableStoreError`,
 * which offers *Start a new history* — so one hand-edited or half-merged entry
 * among months of good ones put a button under the sentence that would archive
 * the whole baseline. The file is as intact as a newer one, and better
 * understood than nothing, so it is refused the same way: whole, every time,
 * with a sentence saying which entry and that the rest is fine. Refused whole
 * because an entry this build cannot read cannot be trusted to say whose it
 * is, so it cannot be left out of one person's history and not another's.
 */
export class UnrecognisedRecordError extends Error {
  /**
   * `why` is `checkRecord`'s reason, or `checkTombstone`'s, naming the field:
   * whoever opens the file needs it. `of` says which list the entry is in — a
   * deletion record is load-bearing too (KV-21), since it is what keeps a
   * deleted check-in deleted — and so is a person (KV-18), who says whose the
   * check-ins are. `position` is null when it is the list itself that cannot be
   * read, which has no entry to point at (review of #185).
   */
  constructor(
    path: string,
    position: number | null,
    total: number,
    why: string,
    of: 'check-ins' | 'deletions' | 'people' | 'deleted people',
  ) {
    const list =
      of === 'people' ? 'people' : of === 'deleted people' ? 'deleted people' : 'deleted check-ins'
    const what =
      position === null
        ? `The list of ${list} in the check-in history at ${path} cannot be read (${why})`
        : of === 'deleted people'
        ? `Deleted person ${String(position)} of ${String(total)} in the check-in history at ` +
          `${path} cannot be read (${why})`
        : of === 'people'
        ? `Person ${String(position)} of ${String(total)} in the check-in history at ${path} ` +
          `cannot be read (${why})`
        : of === 'deletions'
        ? `Deletion record ${String(position)} of ${String(total)} in the check-in history at ` +
          `${path} cannot be read (${why})`
        : `Entry ${String(position)} of ${String(total)} in the check-in history at ${path} ` +
          (why === NOT_A_RECORD
            ? 'is not a check-in at all'
            : `is a check-in this app cannot read (${why})`)
    super(
      `${failureTag('store-record-unknown')}: ${what}. Nothing has been changed, and the rest ` +
        'of the history is intact; the file needs someone to look at that entry.',
    )
    this.name = 'UnrecognisedRecordError'
  }
}

/**
 * The history is encrypted, and this computer's key store cannot be reached
 * right now — locked, or not yet unlocked this session (KV-175, review of
 * #186). It should open once it can be, so nothing is offered that would move
 * it: setting it aside now would set aside a readable history, and the re-read
 * that guards against that fails the same way while the key is out of reach.
 */
export class LockedStoreError extends Error {
  constructor(path: string) {
    super(
      `${failureTag('store-locked')}: The check-in history at ${path} is encrypted, and this ` +
        "computer's key store is not available just now. It may be locked. Nothing has been " +
        'changed; it should open once the key store is available.',
    )
    this.name = 'LockedStoreError'
  }
}

/**
 * The key store answered, and the history still would not open with it
 * (KV-175): encrypted for another account or computer, or that key is gone —
 * after a password reset, a history can be readable nowhere. It will not open
 * here, so *Start a new history* is offered under it, keeping the file as it is.
 * Where a locked key store can look like this one (`lockedLooksLikeForeign`,
 * macOS), the sentence says to try the next launch first.
 */
export class UndecryptableStoreError extends Error {
  constructor(path: string, lockedLooksLikeForeign: boolean) {
    super(
      `${failureTag('store-undecryptable')}: The check-in history at ${path} could not be ` +
        "opened with this account's key. It may have been encrypted for another account or " +
        'computer, or that key may be gone, after a password reset. ' +
        (lockedLooksLikeForeign
          ? "If this computer's key store was locked, it may open on the next launch: try " +
            'that first. '
          : '') +
        'Nothing has been changed. To move a history to another computer, restore an export ' +
        'there.',
    )
    this.name = 'UndecryptableStoreError'
  }
}

/**
 * The plain file inside an encrypted history's envelope, parsed, for the
 * ordinary checks to read as if it had been on disk (KV-175).
 */
function opened(path: string, envelope: Record<string, unknown>, cipher: StoreCipher): unknown {
  const sealed = envelope.sealed
  if (typeof sealed !== 'string' || sealed === '') {
    throw new UnreadableStoreError(path, 'it says it is encrypted, and holds nothing to open')
  }
  if (!cipher.available()) throw new LockedStoreError(path)
  let text: string
  try {
    text = cipher.open(sealed)
  } catch {
    throw new UndecryptableStoreError(path, cipher.lockedLooksLikeForeign)
  }
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new UnreadableStoreError(path, 'it opened, and what it holds is not valid JSON')
  }
}

/**
 * Only what it actually checks: an object with a `sessions` array. The version
 * is checked separately, before this, and so is each record's format (KV-30),
 * after it, and then every field of each (KV-181, `checkRecord`). `isFileShape`
 * itself still says nothing about what is *in* `sessions`.
 */
function isFileShape(value: unknown): value is FileShape {
  return (
    typeof value === 'object' &&
    value !== null &&
    Array.isArray((value as { sessions?: unknown }).sessions)
  )
}

/**
 * Why a version was refused, in words that match what was actually found.
 *
 * Interpolating the value directly produced "it is version undefined" for a
 * file with no `version` key — a value nobody wrote — and "it is version
 * [object Object]" for a non-number. Both read as though the file declared
 * something odd, when the truth is that it declared nothing usable
 * (KV-13 review).
 */
function describeVersion(version: unknown): string {
  if (typeof version === 'number' && Number.isFinite(version)) {
    return `it is version ${String(version)} and this app writes version ${String(FILE_VERSION)}`
  }
  return `it does not say which version it is, and this app writes version ${String(FILE_VERSION)}`
}

async function read(path: string, cipher: StoreCipher): Promise<FileShape> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (err) {
    // A missing file is the normal first-run state, not an error.
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return empty()
    throw new UnreachableStoreError(path, code, err)
  }

  // An empty file is the one corruption with nothing to protect.
  //
  // Refusing is right everywhere else *because* answering "empty" would let
  // `append` rename one record over real history. A zero-byte file holds no
  // history, so there is none to lose — and it is the likeliest real
  // corruption of the three: a power cut on a write made before the flush
  // (`replaceFile`, KV-223), an antivirus quarantine-and-restore, a
  // cloud-sync conflict resolving to nothing. `JSON.parse('')` throws, so
  // without this it was a permanent refusal protecting nothing (KV-13 review).
  if (text.trim() === '') return empty()

  // From here a file exists with something in it, so "I do not understand
  // this" can no longer be answered with an empty history — see
  // `UnreadableStoreError`.
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new UnreadableStoreError(path, 'it is not valid JSON')
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new UnreadableStoreError(path, 'it is not a check-in history file')
  }

  // An export where the history should be (review of #187): both are `.json`,
  // and a protected one carries `sealed` as the envelope does. Named for what
  // it is, before anything takes it for an envelope and blames a key — and the
  // sentence says the way back, which the button beside it begins.
  if ((parsed as { kind?: unknown }).kind === EXPORT_KIND) {
    throw new UnreadableStoreError(
      path,
      'it is an export, not the history itself. Start a new history, then restore the export ' +
        'into it',
    )
  }

  // An encrypted history (KV-175): opened first, then read as any file is.
  // Known by its `sealed` field, not by its version, so the envelope's version
  // and the plain file's `FILE_VERSION` stay two axes: a plain file of a later
  // format is still refused as newer, below, and never mistaken for a sealed one.
  if (isEnvelope(parsed)) {
    const outer: unknown = parsed.version
    if (typeof outer === 'number' && Number.isFinite(outer) && outer > ENVELOPE_VERSION) {
      throw new NewerStoreError(path, outer, 'file')
    }
    if (outer !== ENVELOPE_VERSION) {
      throw new UnreadableStoreError(path, 'it says it is encrypted, and not which way')
    }
    parsed = opened(path, parsed, cipher)
    if (typeof parsed !== 'object' || parsed === null) {
      throw new UnreadableStoreError(path, 'it opened, and what it holds is not a history')
    }
  }

  // Version before shape, because a file from a later version is precisely the
  // one most likely to differ in shape. Checked the other way round, a version
  // 2 file that renamed `sessions` was refused with "it has no list of
  // sessions" — a claim about the person's data — instead of the version
  // mismatch, which names the real problem and implies the fix (KV-13 review).
  const version: unknown = (parsed as { version?: unknown }).version
  if (typeof version === 'number' && Number.isFinite(version) && version > FILE_VERSION) {
    throw new NewerStoreError(path, version, 'file')
  }
  if (version !== FILE_VERSION && version !== READS_AS_CURRENT && version !== UPGRADES_FROM) {
    throw new UnreadableStoreError(path, describeVersion(version))
  }
  if (!isFileShape(parsed)) {
    throw new UnreadableStoreError(path, 'it has no list of sessions')
  }

  // Each record's format before anything else about it is trusted (KV-30), and
  // a newer one before a broken one, for the same reason as the file's version.
  const records: unknown[] = parsed.sessions
  const newer = records.find((r) => isObject(r) && checkFormat(r) === 'newer')
  if (newer !== undefined) {
    throw new NewerStoreError(path, (newer as { format: number }).format, 'record')
  }
  // Then every field of every entry (KV-181). Refused whole, like a newer
  // record: an entry this build cannot read cannot say whose it is.
  for (const [i, record] of records.entries()) {
    const why = checkRecord(record)
    if (why !== null) {
      throw new UnrecognisedRecordError(path, i + 1, records.length, why, 'check-ins')
    }
  }
  // What is kept of deleted check-ins, the same way (KV-21): a tombstone this
  // build cannot read could not keep its check-in deleted.
  const removed: unknown = (parsed as { removed?: unknown }).removed
  if (removed !== undefined) {
    if (!Array.isArray(removed)) {
      throw new UnrecognisedRecordError(path, null, 0, 'it is not a list', 'deletions')
    }
    for (const [i, tombstone] of removed.entries()) {
      const why = checkTombstone(tombstone)
      if (why !== null) {
        throw new UnrecognisedRecordError(path, i + 1, removed.length, why, 'deletions')
      }
    }
  }
  // What is kept of the people deleted here, the same way: one this build
  // cannot read could not keep its person deleted. Before a version-1 file
  // returns, as `removed` is: unchecked there, its upgrade wrote the list back
  // as version 3, and every read after refused it (review of #206).
  const gone: unknown = (parsed as { removedPeople?: unknown }).removedPeople
  if (gone !== undefined) {
    if (!Array.isArray(gone)) {
      throw new UnrecognisedRecordError(path, null, 0, 'it is not a list', 'deleted people')
    }
    for (const [i, tombstone] of gone.entries()) {
      const why = checkPersonTombstone(tombstone)
      if (why !== null) {
        throw new UnrecognisedRecordError(path, i + 1, gone.length, why, 'deleted people')
      }
    }
  }
  // A version-1 file has no people yet: `current` makes them as it upgrades it.
  if (version === UPGRADES_FROM) return { ...parsed, people: [] }
  // The people the same way (KV-18): a person this build cannot read could not
  // say whose check-ins are whose. And one id once: two people under one id
  // would be one history wearing two names.
  const people: unknown = (parsed as { people?: unknown }).people
  if (!Array.isArray(people)) {
    throw new UnrecognisedRecordError(path, null, 0, 'it is not a list', 'people')
  }
  const ids = new Set<string>()
  // And one name once (review of #200): two people the screens cannot tell
  // apart are the failure the name rule exists to prevent. A name that does not
  // hold, or that an earlier person has, is read as none and asked for again —
  // never the whole file refused for it (second review of #200). The next write
  // keeps it as none: the name was already one this build could not show.
  const names = new Set<string>()
  for (const [i, person] of people.entries()) {
    const why = checkPerson(person) ?? (ids.has((person as Person).id) ? 'its id is used twice' : null)
    if (why !== null) {
      throw new UnrecognisedRecordError(path, i + 1, people.length, why, 'people')
    }
    const read = person as Person
    ids.add(read.id)
    if (read.name === null) continue
    const folded = comparable(read.name)
    if (holdsAsName(read.name) && !names.has(folded)) names.add(folded)
    else read.name = null
  }
  return parsed
}

/** The history `read` returned, as the lifecycle functions take it. */
const historyOf = (data: FileShape): { sessions: SessionRecord[]; removed: Tombstone[] } => ({
  sessions: data.sessions,
  removed: data.removed ?? [],
})

/** `data` with `history` in it, `removed` written only once there is something in it. */
function withHistory(
  data: FileShape,
  history: { sessions: SessionRecord[]; removed: Tombstone[] },
): FileShape {
  const next: FileShape = { ...data, sessions: history.sessions }
  if (history.removed.length > 0) next.removed = history.removed
  else delete next.removed
  return next
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Written via a temp file and a rename so a crash mid-write cannot truncate
 * the history, and flushed to the disk before the rename so a power cut cannot
 * either (`replaceFile`, KV-223). Losing a day's check-in is recoverable;
 * losing the baseline the comparisons depend on is not.
 */
async function write(path: string, data: FileShape, cipher: StoreCipher): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  // The version for what it holds (`versionOf`), whatever it was read as.
  const plain = JSON.stringify({ ...data, version: versionOf(data) }, null, 2)
  // Sealed where the cipher encrypts (KV-175), so the temporary file is
  // ciphertext too: what a crash or a deletion leaves on disk is never plain.
  //
  // And sealed, whatever the cipher says now, over a file that already is: a
  // ratchet (review of #187). `encrypts` can go false for reasons that have
  // nothing to do with the file — a `Local State` caught mid-rewrite, the key
  // not yet looked for since this start — while the key in this process still
  // opens what is there. Written plain then, the whole history would land on
  // disk in the clear. If the cipher cannot seal, this throws, and nothing is
  // written at all.
  const seal = cipher.encrypts || (await atRest(path)) === 'sealed'
  const text = seal
    ? JSON.stringify({ version: ENVELOPE_VERSION, sealed: cipher.seal(plain) }, null, 2)
    : plain
  // Its own user's only (KV-257), from before a byte of it is written.
  await replaceFile(path, text, OWN_USER_ONLY)
}

/**
 * Whether `value` is an encrypted history's envelope: one with a `sealed`
 * field, and no `kind` — a protected export has `sealed` too, and says what it
 * is (review of #187).
 */
const isEnvelope = (value: object): value is Record<string, unknown> =>
  !Array.isArray(value) && Object.hasOwn(value, 'sealed') && !Object.hasOwn(value, 'kind')

/** What the file at `path` holds, read without opening it: see `SessionStore.atRest`. */
async function atRest(path: string): Promise<AtRest> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (err) {
    return (err as { code?: unknown }).code === 'ENOENT' ? 'nothing' : 'plain'
  }
  if (text.trim() === '') return 'nothing'
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return 'plain'
  }
  if (!isObject(parsed)) return 'plain'
  if (isEnvelope(parsed)) return 'sealed'
  // Nothing only if there is nothing else at all, decided from the whole file
  // (review of #187): a version, an empty list of check-ins, and at most an
  // empty list of deletions, of people and of deleted people (KV-18). Anything
  // more — `lastExported`, holding a person's id, or a field a later build
  // added — is something plain on disk.
  const none = (list: unknown): boolean => Array.isArray(list) && list.length === 0
  const nothing = Object.entries(parsed).every(([key, value]) =>
    key === 'version'
      ? true
      : key === 'sessions' || key === 'removed' || key === 'people' || key === 'removedPeople'
        ? none(value)
        : false,
  )
  return nothing && none((parsed as { sessions?: unknown }).sessions) ? 'nothing' : 'plain'
}

/** How many same-day names to try before giving up with a sentence rather than hanging. */
const MAX_ASIDE_NAMES = 100

/** The local calendar day, as the person pressing the button would name it (KV-98 review). */
function localDay(now: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${String(now.getFullYear())}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

/**
 * Sets an unreadable history aside beside itself, named for the day, and
 * returns where it went. Two bad files in one day get `-2`, `-3`.
 *
 * **Exclusive, not check-then-act.** `rename` silently replaces whatever is at
 * its destination, so a name that was free when checked could be taken by the
 * time the rename ran, and an earlier set-aside file would be gone. Instead the
 * bytes are copied with `COPYFILE_EXCL`, which fails rather than overwrite, and
 * only then is the original removed. If the removal fails the history is still
 * unreadable and a copy exists beside it — nothing is lost, and the next press
 * sets it aside under the next name.
 *
 * **The copy is flushed to the disk before the original is removed** (review
 * of #247), for the reason `replaceFile` flushes: a removal can reach the disk
 * before the copy's bytes do, and a power cut between the two would leave the
 * only copy of that history empty. A flush that fails removes nothing.
 */
async function setAside(path: string, now: Date): Promise<string> {
  const base = `${path}.unreadable-${localDay(now)}`
  for (let n = 1; n <= MAX_ASIDE_NAMES; n++) {
    const candidate = n === 1 ? base : `${base}-${String(n)}`
    try {
      await copyFile(path, candidate, constants.COPYFILE_EXCL)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue
      throw err
    }
    // 'r+': Windows flushes only a file opened for writing.
    const copy = await open(candidate, 'r+')
    try {
      // A copy takes the original's mode, which a build before KV-257 left as the
      // umask made it. This one is the whole history, kept for someone to look at.
      // Where the file system keeps modes (review of #258): one that keeps none must not
      // stop a history being set aside, which would leave a copy for each press.
      await setMode(copy, OWN_USER_ONLY)
      await copy.sync()
    } finally {
      await copy.close()
    }
    await unlink(path)
    await explainSetAside(path)
    return candidate
  }
  throw new Error(
    `The check-in history at ${path} could not be set aside: ${String(MAX_ASIDE_NAMES)} ` +
      'files for today already exist beside it. Nothing has been changed.',
  )
}

/**
 * The histories set aside beside `path` and their note, as a build before KV-257 left
 * them — readable by every user — made their own user's (review of #258). They are never
 * read again, so no read would reach them otherwise. What could not be is returned, in
 * words, one line each.
 */
async function keepSetAsideToOwnUser(path: string): Promise<string[]> {
  const prefix = `${basename(path)}.unreadable-`
  let names: string[]
  try {
    names = await readdir(dirname(path))
  } catch {
    return []
  }
  const said: string[] = []
  for (const name of names.filter((n) => n.startsWith(prefix))) {
    const file = join(dirname(path), name)
    await chmod(file, OWN_USER_ONLY).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') {
        said.push(`Could not make ${file} readable by this user only (${err.code ?? err.message}).`)
      }
    })
  }
  return said
}

/**
 * A plain-text note beside the set-aside files, written once, so they still mean
 * something after the on-screen notice is gone (KV-98 review). Best-effort: the
 * history was already set aside, and failing to explain it must not undo that.
 */
async function explainSetAside(path: string): Promise<void> {
  try {
    await writeFile(
      `${path}.unreadable-README.txt`,
      [
        'Files named sessions.json.unreadable-<date> are check-in histories Kinvue could not',
        'read. When that happened, it offered to start a new history, and set the old file',
        'aside here instead of deleting it. Each is kept exactly as it was, for someone to',
        'look at. Kinvue does not read them again.',
        '',
      ].join('\n'),
      // Made here, so the mode holds (KV-257): it says what the files beside it are.
      { encoding: 'utf8', flag: 'wx', mode: OWN_USER_ONLY },
    )
  } catch {
    /* already written, or not writable: the file set aside is what matters */
  }
}

/**
 * Whether `record` goes into `data`, by `append`'s rules (KV-30, KV-21): false for a
 * record whose id is tombstoned — a deleted check-in arriving again stays deleted — and
 * for the same record already stored; a throw for a different record under a stored
 * id. One rule for `append` and `appendAll` alike (review of #259).
 *
 * **A throw, too, for a record under the demo's id that is not seeded** (review of
 * #263). The demo takes no reading: its days are seeded, so a person's records
 * (`recordsOf`) are all seeded or none, which is what the trend and the usual-reach
 * line are written for. That held only because a capture is for someone on the list
 * and a restore refuses the demo's id, both outside here. Refused here, it holds for
 * any caller.
 */
function admits(
  data: Pick<FileShape, 'sessions' | 'removed'>,
  record: SessionRecord,
  path: string,
): boolean {
  if (record.personId === DEMO_PERSON_ID && record.seeded !== true) {
    throw new Error(
      `The check-in ${record.id} is under the demo's id, which takes no reading, so it ` +
        'was not stored. Nothing has been changed.',
    )
  }
  if ((data.removed ?? []).some((t) => t.id === record.id)) return false
  const stored = data.sessions.find((s) => s.id === record.id)
  if (stored === undefined) return true
  // The same record again is the one already here: nothing to write.
  if (sameRecord(stored, record)) return false
  // Untagged, so it reads as `unknown` and invites a retry — which is right on the one
  // path that appends: a submit tried again draws a new id.
  throw new Error(
    `The check-in history at ${path} already holds a different check-in with the id ` +
      `${record.id}. Check-ins are never replaced, so it was not stored. Nothing has ` +
      'been changed.',
  )
}

export function createJsonSessionStore(
  path: string,
  now: () => Date = () => new Date(),
  cipher: StoreCipher = PLAIN_CIPHER,
): SessionStore {
  // Every read-modify-write runs one at a time (KV-175). The seal that waits for
  // the operating system's key can now land a few seconds after start, while a
  // check-in or a deletion may be writing; two at once would have the later
  // read miss the earlier write and drop it. In one process, never again.
  //
  // One queue per store, not per file (review of #187): two stores made on the
  // same path would write past each other. So there is one, made once in
  // `app/main`; a second caller shares that one rather than making its own.
  let tail: Promise<unknown> = Promise.resolve()
  const exclusive = <T>(work: () => Promise<T>): Promise<T> => {
    const run = tail.then(work, work)
    tail = run.catch(() => undefined)
    return run
  }

  /**
   * People an upgrade made and could not yet write, kept for this process
   * (review of #200): every read until a write lands answers with the same
   * keys, and the first write that does land saves those.
   */
  const madeByUpgrade = new Map<string, Person>()
  let upgradeFailureLogged = false
  /**
   * Whether this store has made what a build before KV-257 left its own user's — the
   * history, a temporary file a crash left, the histories set aside and their note —
   * once, on its first read, rather than at the next check-in, which may be a day away
   * (`keepToOwnUser`). In the store, not at start in `app/main`, because the store is
   * what knows which files are its own.
   */
  let keptToOwnUser = false

  /**
   * The history as it is now, a version-1 file upgraded and written first
   * (`UPGRADES_FROM`, KV-18). Only inside `exclusive`: the upgrade is a write.
   *
   * **A write that fails does not fail the read** (review of #200). The file is
   * whole and readable; only saving its upgrade could not be done — a full
   * disk, a read-only volume, a backup agent holding the file. Throwing would
   * have hidden an intact history behind an error no button answers, since
   * *Start a new history* rightly declines a file it can read. So the upgrade
   * is served from memory, with this process's keys, and saved by the next
   * read or write that can be: every read tries the upgrade's write again, and
   * every write — `append`, a name, a deletion, the seal at start — builds on
   * this. A write the person asked for fails as it always has. The failure is
   * logged once, so one that persists is still seen (second review of #200).
   */
  const current = async (): Promise<FileShape> => {
    if (!keptToOwnUser) {
      keptToOwnUser = true
      // Said, not swallowed (review of #258): a history still readable by others,
      // with nothing anywhere to say so, is the case this is here for.
      const said = [await keepToOwnUser(path), ...(await keepSetAsideToOwnUser(path))]
      for (const line of said) if (line !== null) console.error(line)
    }
    const data = await read(path, cipher)
    if (data.version !== UPGRADES_FROM) {
      madeByUpgrade.clear()
      return data
    }
    const people = withPeopleFor([], data.sessions, randomUUID, now()).map((made) => {
      const kept = madeByUpgrade.get(made.id) ?? made
      madeByUpgrade.set(made.id, kept)
      return kept
    })
    const upgraded: FileShape = { ...data, version: FILE_VERSION, people }
    try {
      await write(path, upgraded, cipher)
    } catch (err) {
      // Served from memory instead; see above. Nothing is lost: the file on
      // disk is the version-1 history it was, and reads as one next time.
      if (!upgradeFailureLogged) {
        upgradeFailureLogged = true
        console.error(`The upgrade of ${path} could not be written; it is kept in memory.`, err)
      }
    }
    return upgraded
  }
  /**
   * `current` for a caller that only reads, queued like a write: the first
   * read of a version-1 file is the one that upgrades it, and reads queued
   * behind it see the upgraded file rather than each making new keys.
   */
  const reading = (): Promise<FileShape> => exclusive(current)

  /** `name` checked against everyone else here, and the person it names, or why not. */
  const named = (
    data: FileShape,
    name: string,
    except: string | null,
  ): { ok: true; name: string } | { ok: false; problem: NameProblem } =>
    checkName(
      name,
      data.people.filter((p) => p.id !== except),
    )

  return {
    async list(personId) {
      const { sessions } = await reading()
      return (
        recordsOf(sessions, personId)
          .sort((a, b) => a.capturedAt.localeCompare(b.capturedAt))
          // A seeded day as the demo's, whoever it was written under (KV-18),
          // and one from before KV-16 as the question asked now. Both only
          // ever here, on the way out, never in what a write puts back.
          .map((s) => (s.seeded === true ? { ...s, personId: DEMO_PERSON_ID } : s))
          .map(asAskedNow)
      )
    },
    async deleted(personId) {
      const { removed } = await reading()
      return (removed ?? []).filter((t) => t.personId === personId).map((t) => t.id)
    },
    async lastDeletedAt(personId) {
      const { removed } = await reading()
      return (removed ?? [])
        .filter((t) => t.personId === personId)
        .reduce<string | null>(
          (latest, { removedAt }) =>
            latest === null || Date.parse(removedAt) > Date.parse(latest) ? removedAt : latest,
          null,
        )
    },
    /**
     * Read-modify-write, one at a time within this process (`exclusive`).
     *
     * Two writes genuinely at once would have the later read miss the earlier
     * write and drop it; in this process they now queue (KV-175). That there
     * is one process is the desktop app's to hold: Electron's single-instance
     * lock, asked for in `app/main/boot.ts` before a store is made (KV-222).
     * Any other program writing this file is outside the queue.
     */
    append(record, { onlyIfListed = false } = {}) {
      return exclusive(async () => {
        const data = await current()
        if (!admits(data, record, path)) return
        if (
          onlyIfListed &&
          ownerOf(record) !== DEMO_PERSON_ID &&
          !data.people.some((p) => p.id === record.personId)
        ) {
          throw new Error(
            `There is nobody with the id ${record.personId} on this computer: they may have ` +
              'been deleted since the reading was taken. The check-in was not stored.',
          )
        }
        data.sessions.push(record)
        // Everyone with a real check-in is on the list (KV-18), in the same write.
        const people = withPeopleFor(data.people, [record], randomUUID, now())
        await write(path, { ...data, people }, cipher)
      })
    },
    appendAll(records, { onlyIfNoneFor } = {}) {
      // Nothing to add reads nothing (review of #259): no decryption, and none of a
      // first read's work.
      if (records.length === 0) return Promise.resolve(0)
      return exclusive(async () => {
        const data = await current()
        if (onlyIfNoneFor !== undefined && recordsOf(data.sessions, onlyIfNoneFor).length > 0) {
          return 0
        }
        // In order, against what is stored and what this batch has added so far, so a
        // repeat inside the batch is held to the same rule as one already on disk.
        const sessions = [...data.sessions]
        const added: SessionRecord[] = []
        for (const record of records) {
          if (!admits({ ...data, sessions }, record, path)) continue
          sessions.push(record)
          added.push(record)
        }
        if (added.length === 0) return 0
        const people = withPeopleFor(data.people, added, randomUUID, now())
        await write(path, { ...data, sessions, people }, cipher)
        return added.length
      })
    },
    reseedDemo(records) {
      // Refused before anything is read: an empty fortnight would only delete the
      // demo, which is `remove`'s to do, and asks first.
      if (records.length === 0) {
        return Promise.reject(new Error('There is no seeded day to put in. Nothing has been changed.'))
      }
      const measured = records.find((r) => r.seeded !== true)
      if (measured !== undefined) {
        return Promise.reject(
          new Error(
            `The check-in ${measured.id} is not seeded, so the demo was not seeded again. ` +
              'Nothing has been changed.',
          ),
        )
      }
      // Under the demo's own id (review of #264): a seeded day under anyone else's is the
      // demo's too (`ownerOf`), but in the shape from before KV-18 this call clears away.
      const elsewhere = records.find((r) => r.personId !== DEMO_PERSON_ID)
      if (elsewhere !== undefined) {
        return Promise.reject(
          new Error(
            `The seeded day ${elsewhere.id} is not under the demo's id, so the demo was not ` +
              'seeded again. Nothing has been changed.',
          ),
        )
      }
      return exclusive(async () => {
        const data = await current()
        const kept = recordsOf(data.sessions, DEMO_PERSON_ID).find((s) => s.seeded !== true)
        if (kept !== undefined) {
          throw new Error(
            `The demo's days include ${kept.id}, which is not seeded, so they were not ` +
              'replaced. Nothing has been changed.',
          )
        }
        // Every seeded day goes, whatever it was written under (`ownerOf`): those under a
        // real id from before KV-18 are the demo's too, and would otherwise stay beside the
        // new fortnight.
        const sessions = data.sessions.filter((s) => ownerOf(s) !== DEMO_PERSON_ID)
        // Held to `append`'s rules against what is left and what this batch has added, as
        // `appendAll` is. Seeded, so none of them adds anyone to the list.
        //
        // Every one of them goes in, or nothing changes (review of #264). Unlike
        // `appendAll`, this deletes first: one that `admits` turned away — an id with a
        // tombstone, which only a file the store did not write holds for a seeded day,
        // or a repeat in the batch — would leave the demo fewer days than it had, or
        // none, said as seeded again.
        for (const record of records) {
          if (!admits({ ...data, sessions }, record, path)) {
            throw new Error(
              `The seeded day ${record.id} could not go in, so the demo was not seeded ` +
                'again. Nothing has been changed.',
            )
          }
          sessions.push(record)
        }
        await write(path, { ...data, sessions }, cipher)
        return records.length
      })
    },
    async people() {
      return (await reading()).people
    },
    async roster() {
      const { people, sessions } = await reading()
      return {
        people,
        demo: sessions.some((s) => ownerOf(s) === DEMO_PERSON_ID),
        checkedIn: sessions.some((s) => ownerOf(s) !== DEMO_PERSON_ID),
      }
    },
    addPerson(name) {
      return exclusive(async () => {
        const data = await current()
        const checked = named(data, name, null)
        if (!checked.ok) return checked
        const person: Person = {
          id: randomUUID(),
          key: randomUUID(),
          name: checked.name,
          addedAt: now().toISOString(),
        }
        await write(path, { ...data, people: [...data.people, person] }, cipher)
        return { ok: true, person }
      })
    },
    rename(personId, name) {
      return exclusive(async () => {
        const data = await current()
        const at = data.people.findIndex((p) => p.id === personId)
        const held = data.people[at]
        if (held === undefined) {
          throw new Error(`There is nobody with the id ${personId} on this computer to name.`)
        }
        const checked = named(data, name, personId)
        if (!checked.ok) return checked
        if (held.name === checked.name) return { ok: true, person: held }
        const person: Person = { ...held, name: checked.name }
        const people = data.people.map((p, i) => (i === at ? person : p))
        await write(path, { ...data, people }, cipher)
        return { ok: true, person }
      })
    },
    remove(personId, which, at) {
      return exclusive(async () => {
        const data = await current()
        const done = removeFrom(historyOf(data), personId, which, at)
        if (done.removed === 0) return 0
        await write(path, withHistory(data, done.history), cipher)
        return done.removed
      })
    },
    removePerson(personId, at) {
      return exclusive(async () => {
        const data = await current()
        const person = data.people.find((p) => p.id === personId)
        if (person === undefined) {
          throw new Error(`There is nobody with the id ${personId} on this computer to delete.`)
        }
        const done = removeFrom(historyOf(data), personId, { kind: 'all' }, at)
        const next: FileShape = {
          ...withHistory(data, done.history),
          people: data.people.filter((p) => p.id !== personId),
          removedPeople: [
            ...(data.removedPeople ?? []),
            { key: person.key, id: person.id, removedAt: at.toISOString() },
          ],
        }
        // When they were last exported goes with them: it names their id.
        if (isObject(data.lastExported)) {
          next.lastExported = Object.fromEntries(
            Object.entries(data.lastExported).filter(([id]) => id !== personId),
          )
        }
        await write(path, next, cipher)
        return done.removed
      })
    },
    async exportFor(personId, at) {
      const data = await reading()
      const person = data.people.find((p) => p.id === personId)
      // Only someone on the list (KV-18): the export carries their key, and
      // the demo has none — it is never exported.
      if (person === undefined) {
        throw new Error(`There is nobody with the id ${personId} on this computer to export.`)
      }
      return exportOf(historyOf(data), person, at)
    },
    markExported(personId, at) {
      return exclusive(async () => {
        const data = await current()
        // Kept only if it is the map it should be: a hand-edited string spread
        // here would be written back as junk (review of #185).
        const prior = isObject(data.lastExported) ? data.lastExported : {}
        const lastExported = { ...prior, [personId]: at.toISOString() }
        await write(path, { ...data, lastExported }, cipher)
      })
    },
    async lastExported(personId) {
      const at = (await reading()).lastExported?.[personId]
      return isInstant(at) ? at : null
    },
    restore(file, { confirmed = false } = {}) {
      return exclusive(async (): Promise<RestoreResult> => {
        const data = await current()
        // Read whole as an export, under the id it says, before it decides
        // anything: whose it is rests on a file already checked (KV-21).
        const said = isObject(file) ? file.personId : undefined
        const plan = planRestore(historyOf(data), typeof said === 'string' ? said : '', file)
        if (!plan.ok) return plan
        const whose = whoseExport(
          file as Record<string, unknown>,
          data.people,
          data.removedPeople ?? [],
          confirmed,
        )
        if (whose.kind === 'refused') return { ok: false, refusal: whose.refusal }

        // Someone not here is added in the same write as their check-ins
        // (KV-18): under the file's id and key, a fresh key for an export from
        // before keys, and the file's name if it holds here and nobody has it —
        // otherwise none, and the setup screen asks rather than merging two
        // people under one name.
        let people = data.people
        let added: RestoredInto['added'] = null
        if (whose.kind === 'new') {
          const held = whose.name === null ? null : checkName(whose.name, people)
          const name = held?.ok === true && held.name === whose.name ? whose.name : null
          people = [
            ...people,
            {
              id: whose.personId,
              key: whose.key ?? randomUUID(),
              name,
              addedAt: now().toISOString(),
            },
          ]
          added = name === null ? 'unnamed' : 'named'
        }

        const newTombstones = plan.history.removed.length > historyOf(data).removed.length
        // One write, whole — or none, when nothing would change. Never a deletion:
        // a restore only adds check-ins, and tombstones that block (review of #185).
        if (plan.outcome.restored > 0 || newTombstones || added !== null) {
          await write(path, { ...withHistory(data, plan.history), people }, cipher)
        }
        return { ok: true, outcome: plan.outcome, into: { personId: whose.personId, added } }
      })
    },
    /**
     * Person-initiated, never automatic, and it never deletes a byte: the file
     * is copied aside and only then removed (see `setAside`), and the next read
     * finds no history and starts a fresh one
     * (KV-98). Code that quietly set a file aside on its own would be the
     * silent-empty fallback #13 removed, wearing a hat.
     *
     * **It re-checks before it moves anything.** Only a file that is unreadable
     * *now* is set aside. One that reads — fixed by hand, or restored by a sync
     * client since the dashboard showed the error — is left exactly where it is
     * and null comes back, because moving a readable history out from under the
     * person is the one thing this must never do. A missing file is likewise
     * null: there is nothing to set aside. A file that cannot be opened at all
     * (`UnreachableStoreError`) is not moved either; that error is rethrown, since
     * whatever is holding the file may hold it against a rename too. A file from a
     * newer version of the app (`NewerStoreError`) is rethrown too: it is a whole
     * history, not a broken one, and setting it aside would strand it.
     */
    startNewHistory() {
      return exclusive(async () => {
        try {
          await read(path, cipher)
          return null
        } catch (err) {
          // A history that will not open with this account's key may be set aside
          // too (KV-175); one whose key store is only out of reach may not.
          if (!(err instanceof UnreadableStoreError || err instanceof UndecryptableStoreError)) {
            throw err
          }
        }
        return await setAside(path, now())
      })
    },
    encryptAtRest() {
      return exclusive(async () => {
        // Only a plain file: a sealed one is done, and one holding nothing yet
        // — by `atRest`'s whole-file reading — is sealed by its first write.
        if (!cipher.encrypts || (await atRest(path)) !== 'plain') return false
        const data = await current()
        await write(path, data, cipher)
        return true
      })
    },
    atRest() {
      return atRest(path)
    },
  }
}
