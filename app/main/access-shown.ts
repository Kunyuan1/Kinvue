import { mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { keepToOwnUser, OWN_USER_ONLY, replaceFile } from '@kinvue/core/session/replace'
import { isObject } from '@kinvue/core/sync/protocol'
import { ACCESS_SHOWN_EVERY_MS, type OfferShown } from '../shared/sharing'
import type { TrustCipher } from './cipher'
import type { ApprovedViewer } from './device-viewers'
import { oneAtATime } from './one-at-a-time'

/**
 * When each person was last shown who can see their check-ins, without anyone having asked
 * (KV-313, #40): KV-31's list "offered unprompted, periodically", which #36's T1 rests on,
 * since a list nobody revisits protects nobody.
 *
 * - **A date for each person**, so one person's list is never counted as shown to another.
 * - **Anything not known counts as due.** No file, one that will not open, no date for this
 *   person and a date still to come each leave the approval's date to go by, or nothing: it
 *   may be shown early, never silently not at all.
 * - **Sealed as the rest of sharing's files are**, so a date written in by hand, by someone
 *   who would rather the list was not seen, is not believed. Unlike them, one that will not
 *   open is written over: all it loses is a date, and the list is shown sooner. One only out
 *   of reach for now is not, and is read again when next asked (review of #314).
 * - **Shown and counted by one rule** (review of #314): once it is due, and a check-in has
 *   been taken since. So the page saying it was closed is not taken for a showing at any
 *   other time, and cannot put the next one off by saying so again and again.
 */

/**
 * Each person with someone listed, and whether their list is due at `now`. Counted from
 * when it was last shown or from their oldest viewer's approval, whichever is later: the
 * person saw who they were adding then, and a date from before everyone on the list now is
 * about a list that has gone, so it is not said as when this one was shown.
 *
 * `checkedIn` is when a person's latest check-in was taken. Going by when it was taken, one
 * already under way as the list falls due does not count: it is shown after the next.
 */
export function offersIn(
  list: readonly ApprovedViewer[],
  shown: (personId: string) => string | null,
  checkedIn: (personId: string) => string | null,
  now: number,
): OfferShown[] {
  return [...new Set(list.map((v) => v.personId))].map((personId) => {
    const approved = list.filter((v) => v.personId === personId).map((v) => Date.parse(v.approvedAt))
    const first = Math.min(...approved)
    const kept = shown(personId)
    const at = kept === null ? NaN : Date.parse(kept)
    // One still to come: the clock was wrong then or is now, so it says nothing.
    const last = at >= first && at <= now ? kept : null
    const from = last === null ? first : at
    const next = from > now ? now : from + ACCESS_SHOWN_EVERY_MS
    const due = next <= now
    const latest = checkedIn(personId)
    // An approval still to come gives no day to count check-ins from, so any one counts.
    const show = due && latest !== null && (from > now || Date.parse(latest) >= next)
    return { personId, last, next: new Date(next).toISOString(), due, show }
  })
}

export interface AccessShownStore {
  /** When `personId` was last shown their list, or null when that is not known. Never throws. */
  read(): Promise<(personId: string) => string | null>
  /**
   * Keeps that `personId` was shown their list at `at`, if it was to be shown then: `list`
   * is who has access, and `checkedIn` when their latest check-in was taken. Otherwise it
   * keeps nothing. Besides theirs, only the dates of people on `list` stay: none is kept for
   * someone who no longer shares, or is no longer here. Throws when it cannot be written, or
   * what is there is out of reach, and the list is then shown again.
   */
  mark(
    personId: string,
    at: Date,
    list: readonly ApprovedViewer[],
    checkedIn: string | null,
  ): Promise<void>
}

const FILE_VERSION = 1

const isTime = (value: unknown): value is string =>
  typeof value === 'string' && !Number.isNaN(Date.parse(value))

export function createAccessShownStore(path: string, cipher: TrustCipher): AccessShownStore {
  /** The dates as last read or written: not read yet, out of reach for now, or known. */
  let found: 'unread' | 'locked' | Map<string, string> = 'unread'
  // Reads too: `keepToOwnUser` clears the temporary file a write goes through, so a read
  // beside a write took the file from under it (review of #314).
  const exclusive = oneAtATime()

  /** What the file holds. One that is not to be believed holds nothing, said in the log. */
  const inFile = async (): Promise<'locked' | Map<string, string>> => {
    const said = await keepToOwnUser(path)
    if (said !== null) console.error(said)
    const nothing = (err: unknown): Map<string, string> => {
      console.error('When the list of who has access was last shown is not known.', err)
      return new Map()
    }
    let text: string
    try {
      text = await readFile(path, 'utf8')
    } catch (err) {
      const code = (err as { code?: unknown }).code
      if (code === 'ENOENT') return new Map()
      return code === 'EISDIR' || code === 'ENOTDIR' ? nothing(err) : 'locked'
    }
    let file: unknown
    try {
      file = JSON.parse(text)
    } catch (err) {
      return nothing(err)
    }
    if (!isObject(file) || file.version !== FILE_VERSION || typeof file.sealed !== 'string') {
      return nothing('It is not a file this app wrote.')
    }
    // In the order `relay-address.ts` asks, and for its reasons.
    if (!cipher.keyed(file.sealed)) return nothing('It is sealed under a key any install holds.')
    if (!(await cipher.available())) return 'locked'
    if (!cipher.holdsKey) return nothing('This computer keeps no key to open it with.')
    let opened: unknown
    try {
      opened = JSON.parse(await cipher.open(file.sealed))
    } catch (err) {
      return cipher.lockedLooksLikeForeign ? 'locked' : nothing(err)
    }
    if (!isObject(opened) || !isObject(opened.shown)) return nothing('It holds no dates.')
    // Each date on its own: one that is not a date is that person's not known.
    return new Map(Object.entries(opened.shown).filter((e): e is [string, string] => isTime(e[1])))
  }

  /** Read once, and again only while out of reach or after a write that failed. */
  const load = async (): Promise<'locked' | Map<string, string>> => {
    if (found === 'unread' || found === 'locked') found = await inFile()
    return found
  }

  return {
    read: () =>
      exclusive(async () => {
        const dates = await load()
        return (personId) => (dates === 'locked' ? null : (dates.get(personId) ?? null))
      }),

    mark: (personId, at, list, checkedIn) =>
      exclusive(async () => {
        const dates = await load()
        // Written over, it would lose everyone else's date to a key prompt put off.
        if (dates === 'locked') {
          throw new Error('When the list was last shown could not be read just now, so the date was not kept.')
        }
        const offer = offersIn(
          list,
          (id) => dates.get(id) ?? null,
          (id) => (id === personId ? checkedIn : null),
          at.getTime(),
        ).find((o) => o.personId === personId)
        if (offer?.show !== true) return
        const kept = new Map([...dates].filter(([id]) => list.some((v) => v.personId === id)))
        kept.set(personId, at.toISOString())
        // As `relay-address.ts`: never written plain, nor under a key any install holds.
        if (!cipher.holdsKey || !cipher.encrypts || !(await cipher.available())) {
          throw new Error('The key store could not be reached, so the date was not kept.')
        }
        const sealed = await cipher.seal(JSON.stringify({ shown: Object.fromEntries(kept) }))
        if (!cipher.keyed(sealed)) throw new Error('The date was sealed under no key, so it was not kept.')
        try {
          await mkdir(dirname(path), { recursive: true })
          await replaceFile(path, JSON.stringify({ version: FILE_VERSION, sealed }), OWN_USER_ONLY)
        } catch (err) {
          found = 'unread'
          throw err
        }
        found = kept
      }),
  }
}
