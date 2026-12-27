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
 *   open is written over: all it loses is a date, and the list is shown sooner.
 */

/**
 * Each person with someone listed, and whether their list is due at `now`. Counted from
 * when it was last shown or from their oldest viewer's approval, whichever is later: the
 * person saw who they were adding then, and a date from before everyone on the list now is
 * about a list that has gone.
 */
export function offersIn(
  list: readonly ApprovedViewer[],
  shown: (personId: string) => string | null,
  now: number,
): OfferShown[] {
  return [...new Set(list.map((v) => v.personId))].map((personId) => {
    const approved = list.filter((v) => v.personId === personId).map((v) => Date.parse(v.approvedAt))
    const kept = shown(personId)
    // One still to come: the clock was wrong then or is now, so it says nothing.
    const last = kept === null || Date.parse(kept) > now ? null : kept
    const from = Math.max(Math.min(...approved), last === null ? -Infinity : Date.parse(last))
    const next = from > now ? now : from + ACCESS_SHOWN_EVERY_MS
    return { personId, last, next: new Date(next).toISOString(), due: next <= now }
  })
}

export interface AccessShownStore {
  /** When `personId` was last shown their list, or null. Reads the file; never throws. */
  read(): Promise<(personId: string) => string | null>
  /**
   * Keeps that `personId` was shown their list at `at`, and only the dates of `keeping`
   * besides: a date is not kept for someone who no longer shares, or is no longer here.
   * Throws when it cannot be written, and the list is then shown again.
   */
  mark(personId: string, at: Date, keeping: readonly string[]): Promise<void>
}

const FILE_VERSION = 1

const isTime = (value: unknown): value is string =>
  typeof value === 'string' && !Number.isNaN(Date.parse(value))

export function createAccessShownStore(path: string, cipher: TrustCipher): AccessShownStore {
  const exclusive = oneAtATime()

  /** The dates in the file, or none, with what is wrong said in the log. */
  const dates = async (): Promise<Map<string, string>> => {
    const none = new Map<string, string>()
    const said = await keepToOwnUser(path)
    if (said !== null) console.error(said)
    let text: string
    try {
      text = await readFile(path, 'utf8')
    } catch (err) {
      if ((err as { code?: unknown }).code !== 'ENOENT') {
        console.error('When the list of who has access was last shown could not be read.', err)
      }
      return none
    }
    try {
      const file: unknown = JSON.parse(text)
      if (!isObject(file) || file.version !== FILE_VERSION || typeof file.sealed !== 'string') {
        throw new Error('It is not a file this app wrote.')
      }
      if (!cipher.keyed(file.sealed) || !cipher.available() || !cipher.holdsKey) {
        throw new Error("It is not sealed with this computer's own key, or that is out of reach.")
      }
      const opened: unknown = JSON.parse(cipher.open(file.sealed))
      if (!isObject(opened) || !isObject(opened.shown)) throw new Error('It holds no dates.')
      // Each date on its own: one that is not a date is that person's not known.
      return new Map(Object.entries(opened.shown).filter((e): e is [string, string] => isTime(e[1])))
    } catch (err) {
      console.error('When the list of who has access was last shown is not known.', err)
      return none
    }
  }

  return {
    read: async () => {
      const shown = await dates()
      return (personId) => shown.get(personId) ?? null
    },

    mark: (personId, at, keeping) =>
      exclusive(async () => {
        const shown = await dates()
        shown.set(personId, at.toISOString())
        const kept = [...shown].filter(([id]) => id === personId || keeping.includes(id))
        // As `relay-address.ts`: never written plain, nor under a key any install holds.
        if (!cipher.holdsKey || !cipher.encrypts || !cipher.available()) {
          throw new Error('The key store could not be reached, so the date was not kept.')
        }
        const sealed = cipher.seal(JSON.stringify({ shown: Object.fromEntries(kept) }))
        if (!cipher.keyed(sealed)) throw new Error('The date was sealed under no key, so it was not kept.')
        await mkdir(dirname(path), { recursive: true })
        await replaceFile(path, JSON.stringify({ version: FILE_VERSION, sealed }), OWN_USER_ONLY)
      }),
  }
}
