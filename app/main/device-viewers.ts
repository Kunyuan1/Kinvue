import { randomUUID } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import {
  checkName,
  DEMO_PERSON_ID,
  MAX_NAME_LENGTH,
  type NameProblem,
} from '@kinvue/core/session/people'
import { keepToOwnUser, OWN_USER_ONLY, replaceFile } from '@kinvue/core/session/replace'
import type { Viewer } from '@kinvue/core/share'
import { isKey, isObject, type Keys } from '@kinvue/core/sync/protocol'
import type { KeyCipher } from './cipher'
import { oneAtATime } from './one-at-a-time'

/**
 * The check-in device's record of who has access (KV-286): each viewer the person
 * approved here, for whom, under what name, with which grants, and since when. The list
 * of who has access (#40), the outbox (#41) and revocation (#45) all read this one record,
 * and the device seals to nobody it does not hold (KV-31, KV-33).
 *
 * - **Kept in the main process, in a file of its own** beside the history and the keys,
 *   never sent to the page and never in an export: a replacement device starts fresh,
 *   and each viewer is approved again at it (KV-33, T14). Nothing here has an IPC handler.
 * - **Never written plain**, for the reason the keys are not (KV-231): a list written
 *   plain adds a viewer by a hand edit, and the person would see it only by reading the
 *   list. Where the operating system holds no key no list is kept, and sharing is not
 *   offered; until its key is on disk nobody is added.
 * - **Written whole on each change, and held only once written** (`replaceFile`): a write
 *   that fails leaves the list as it was, here and on disk.
 * - **A file that will not open is kept, and never replaced here.** Writing a new list over
 *   it would forget viewers the relay still delivers to, with nobody able to see them or
 *   end their access. So nobody is added over it, and `list` says it cannot tell rather
 *   than that nobody has access. A locked one is read again each time it is asked for.
 * - **Read whole or not at all**, as the history is (KV-181): one entry that is not a
 *   viewer, or two with the same keys or share id, and the file is not one this app wrote.
 *
 * Takes the cipher rather than building it, so the rules are tested in plain node with a
 * stand-in, as `device-keys.ts`'s are.
 */

/** One viewer the person approved on this device. */
export interface ApprovedViewer {
  /**
   * The id the person is known by in this share: `toShared`'s `shareId`, so a viewer
   * never learns the local one. A random UUID, one for each viewer.
   */
  shareId: string
  /** Whose check-ins are shared: a person's id, never the demo's. */
  personId: string
  /** The viewer's two public keys, as the pairing confirmed them (KV-283). */
  viewer: Keys
  /** What the person calls them on the list, held to `checkName` when given. */
  name: string
  /** Whether the person turned the pain note on for them (KV-32): off until they do. */
  painNote: boolean
  /** When the person approved them: "since when", on the list (KV-31). */
  approvedAt: string
}

/** What the person decided on the approval screen, for a viewer whose pairing confirmed. */
export interface Approval {
  personId: string
  viewer: Keys
  name: string
  painNote: boolean
}

/**
 * Where the list stands:
 * - `unread`: the file not read yet; `load` reads it.
 * - `ready`: read, or there is none and a list can be kept; `list` gives it.
 * - `not-yet`: none, and the operating system's key is not on disk yet; asked again later.
 * - `no-key-store`: none, and the operating system holds no key here, so none is kept.
 * - `locked`: a file, and the key store out of reach now, or on macOS perhaps a Keychain
 *   prompt dismissed; kept, and read again when next asked.
 * - `unreadable`: a file the key store answered for and would not open, or not one this
 *   app wrote; kept as it is, and never replaced here.
 */
export type ViewersStatus = 'unread' | 'ready' | 'not-yet' | 'no-key-store' | 'locked' | 'unreadable'

/** Why a viewer was not added, for the person to put right: their name's problems, or keys already held. */
export type ApprovalProblem = NameProblem | 'keys-held'

export type ApprovalResult =
  | { ok: true; viewer: ApprovedViewer }
  | { ok: false; problem: ApprovalProblem }

/** What each problem says, beside the name field on the approval screen. */
export const APPROVAL_PROBLEM: Record<ApprovalProblem, string> = {
  empty: 'A name is needed, so the list says who this is.',
  'too-long': `A name can be up to ${String(MAX_NAME_LENGTH)} characters.`,
  invisible: 'That name has a character in it that does not show. Try typing it again.',
  taken: 'Someone who sees these check-ins already has that name. Try another, such as a surname.',
  'keys-held':
    'That phone can already see check-ins from this computer, so it was not added again.',
}

export interface ViewerStore {
  /**
   * Reads the file, once it is there to read: again only while `locked`, or after an
   * `add` that failed. Never throws: what it found is the status.
   */
  load(): Promise<ViewersStatus>
  status(): ViewersStatus
  /**
   * Copies of the viewers kept, oldest first, or null while the list cannot be told:
   * unread, locked or unreadable. Never an empty list then, which would say nobody has
   * access when nobody can say who does.
   */
  list(): ApprovedViewer[] | null
  /**
   * Keeps a viewer the person approved, written before it is held. A name that does not
   * hold, or keys already a viewer's, is a problem to show; a list that cannot be kept,
   * an approval that is not one, or a key store that will not seal, throws, and nothing
   * is written.
   */
  add(approval: Approval): Promise<ApprovalResult>
}

const FILE_VERSION = 1

/**
 * What `toShared` and `shareSet` take for `approved`: grants read from one place. A
 * `per-viewer` field added to the share tables does not compile here until a viewer
 * records whether they have it.
 */
export const sharingWith = (approved: ApprovedViewer): Viewer => ({
  shareId: approved.shareId,
  painNote: approved.painNote,
})

/** A person's id as the history keeps one: text with no blank ends, and never the demo's. */
const isPersonId = (id: unknown): id is string =>
  typeof id === 'string' && id !== '' && id.trim() === id && id !== DEMO_PERSON_ID

/** Two keys, and two different ones: a viewer's signing and receiving keys are never one. */
const isKeys = (value: unknown): value is Keys =>
  isObject(value) && isKey(value.key) && isKey(value.receiveKey) && value.key !== value.receiveKey

const isTime = (value: unknown): value is string =>
  typeof value === 'string' && !Number.isNaN(Date.parse(value))

/**
 * `value` as a viewer, or null unless it is one, every field checked (KV-181's habit). Its
 * name only as text: whether it holds as a name is checked when it is given, and a rule
 * that moved between builds is no reason to lose who has access (review of #200).
 */
function viewerIn(value: unknown): ApprovedViewer | null {
  if (!isObject(value)) return null
  const { shareId, personId, viewer, name, painNote, approvedAt } = value
  if (typeof shareId !== 'string' || shareId === '' || shareId.trim() !== shareId) return null
  if (!isPersonId(personId) || !isKeys(viewer)) return null
  if (typeof name !== 'string' || typeof painNote !== 'boolean' || !isTime(approvedAt)) {
    return null
  }
  return {
    shareId,
    personId,
    viewer: { key: viewer.key, receiveKey: viewer.receiveKey },
    name,
    painNote,
    approvedAt,
  }
}

/** Whether any two of `viewers` share a share id, or either of their keys. */
function overlaps(viewers: readonly ApprovedViewer[]): boolean {
  const ids = new Set(viewers.map((v) => v.shareId))
  const keys = new Set(viewers.flatMap((v) => [v.viewer.key, v.viewer.receiveKey]))
  return ids.size !== viewers.length || keys.size !== viewers.length * 2
}

/** The viewers in what a list file's seal opened to, or null when it is not a list. */
function viewersIn(opened: string): ApprovedViewer[] | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(opened)
  } catch {
    return null
  }
  if (!isObject(parsed) || !Array.isArray(parsed.viewers)) return null
  const viewers: ApprovedViewer[] = []
  for (const item of parsed.viewers) {
    const viewer = viewerIn(item)
    if (viewer === null) return null
    viewers.push(viewer)
  }
  return overlaps(viewers) ? null : viewers
}

const copyOf = (v: ApprovedViewer): ApprovedViewer => ({ ...v, viewer: { ...v.viewer } })

/** Why `add` will not keep a viewer, by status. */
function refusal(status: Exclude<ViewersStatus, 'ready'>): string {
  switch (status) {
    case 'not-yet':
      return "The operating system's key is not saved yet, so nobody can be added."
    case 'no-key-store':
      return 'This computer keeps no key for the app, so it does not share, and nobody can be added.'
    case 'locked':
      return 'The list of who has access could not be read just now, so nobody was added.'
    case 'unread':
    case 'unreadable':
      return (
        'The list of who has access will not open here. It is kept as it is, and nobody ' +
        'can be added over it.'
      )
  }
}

/** The key store refused to seal: nothing was written. */
const NOT_SEALED = 'The key store could not be reached, so nobody was added.'

export function createViewerStore(
  path: string,
  cipher: KeyCipher,
  now: () => Date = () => new Date(),
): ViewerStore {
  /** What the file held when last read: not read yet, nothing, kept unread, or the list. */
  let found: 'unread' | 'nothing' | 'locked' | 'unreadable' | ApprovedViewer[] = 'unread'
  let reading: Promise<ViewersStatus> | null = null
  // Each add checks the list it writes over: one at a time.
  const exclusive = oneAtATime()

  const status = (): ViewersStatus => {
    if (found === 'unread' || found === 'locked' || found === 'unreadable') return found
    if (found !== 'nothing') return 'ready'
    if (!cipher.holdsKey) return 'no-key-store'
    return cipher.encrypts ? 'ready' : 'not-yet'
  }

  /** What the file at `path` holds, as `found` keeps it. Never throws. */
  const read = async (): Promise<typeof found> => {
    // A temporary file a crash left removed, and the file made its own user's (KV-257).
    const said = await keepToOwnUser(path)
    if (said !== null) console.error(said)
    let text: string
    try {
      text = await readFile(path, 'utf8')
    } catch (err) {
      const code = (err as { code?: unknown }).code
      if (code === 'ENOENT') return 'nothing'
      if (code === 'EISDIR' || code === 'ENOTDIR') return 'unreadable'
      return 'locked'
    }
    let file: unknown
    try {
      file = JSON.parse(text)
    } catch {
      return 'unreadable'
    }
    if (!isObject(file) || file.version !== FILE_VERSION || typeof file.sealed !== 'string') {
      return 'unreadable'
    }
    if (!cipher.available()) return 'locked'
    let opened: string
    try {
      opened = cipher.open(file.sealed)
    } catch {
      // On macOS a dismissed Keychain prompt fails like a key that is not ours: read as
      // locked there, and asked again, since nothing here replaces it.
      return cipher.lockedLooksLikeForeign ? 'locked' : 'unreadable'
    }
    return viewersIn(opened) ?? 'unreadable'
  }

  const load = (): Promise<ViewersStatus> => {
    if (reading !== null) return reading
    if (found !== 'unread' && found !== 'locked') return Promise.resolve(status())
    reading = read().then((what) => {
      found = what
      reading = null
      return status()
    })
    return reading
  }

  const held = (): ApprovedViewer[] | null =>
    typeof found === 'object' ? found : found === 'nothing' ? [] : null

  return {
    load,
    status,
    list: () => held()?.map(copyOf) ?? null,

    add: (approval) =>
      exclusive(async () => {
        await load()
        const standing = status()
        if (standing !== 'ready') throw new Error(refusal(standing))
        const { personId, viewer, painNote } = approval
        if (!isPersonId(personId)) throw new Error('That is not a person whose check-ins can be shared.')
        if (!isKeys(viewer)) throw new Error("That is not a viewer's keys.")
        if (typeof painNote !== 'boolean') throw new Error('Whether the pain note is shared is not said.')
        const before = held() ?? []
        // Either key, in either place: one phone is one viewer, whoever it was approved for.
        const keys = new Set(before.flatMap((v) => [v.viewer.key, v.viewer.receiveKey]))
        if (keys.has(viewer.key) || keys.has(viewer.receiveKey)) {
          return { ok: false, problem: 'keys-held' }
        }
        // Told apart among this person's viewers, as people are among themselves (KV-18).
        const named = checkName(approval.name, before.filter((v) => v.personId === personId))
        if (!named.ok) return named
        const added: ApprovedViewer = {
          shareId: randomUUID(),
          personId,
          viewer: { key: viewer.key, receiveKey: viewer.receiveKey },
          name: named.name,
          painNote,
          approvedAt: now().toISOString(),
        }
        const after = [...before, added]
        // Asked before sealing, so a key store out of reach is said in words.
        if (!cipher.available()) throw new Error(NOT_SEALED)
        let text: string
        try {
          text = JSON.stringify({
            version: FILE_VERSION,
            sealed: cipher.seal(JSON.stringify({ viewers: after })),
          })
        } catch {
          throw new Error(NOT_SEALED)
        }
        try {
          await mkdir(dirname(path), { recursive: true })
          // Its own user's from before a byte is in it (KV-257), flushed, then renamed.
          await replaceFile(path, text, OWN_USER_ONLY)
        } catch (err) {
          // What is on disk now is read again before anything else is decided.
          found = 'unread'
          throw err
        }
        found = after
        return { ok: true, viewer: copyOf(added) }
      }),
  }
}
