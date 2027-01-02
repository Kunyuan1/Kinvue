import { mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { keepToOwnUser, OWN_USER_ONLY, replaceFile } from '@kinvue/core/session/replace'
import { isObject } from '@kinvue/core/sync/protocol'
import type { TrustCipher } from './cipher'
import { oneAtATime } from './one-at-a-time'
import { addressProblem } from './relay-client'
import { putBackBy, setAsideBy } from './set-aside'

/**
 * Where the household's relay is (KV-290): the one address the check-in device signs its
 * requests to. `relay-client.ts` left where it is kept to the screen that asks for it
 * (#40); this is that keeping.
 *
 * - **Sealed with the operating system's own key, and read only when it is**, as the list
 *   of viewers is (KV-286). An address edited by hand points the device at another relay:
 *   one that does not know it, so sharing stops, or one that does what it is told, so the
 *   envelopes and when they were sent go there. The envelopes are sealed to the viewers
 *   either way; the point is that nobody but the person here chooses the relay.
 * - **Kept as the origin `addressProblem` passed**, and read back only as text: a rule that
 *   moved between builds is said when the address is used, not by losing it (#200's lesson).
 * - **Written whole on each change** (`replaceFile`). Whether it may change is the caller's
 *   question (`sharing.ts`: only while no viewer is kept).
 * - **A file that will not open is kept, and never replaced here**, as the list's is: one
 *   written by something else is worth seeing before it is written over.
 */

/**
 * Where the address stands:
 * - `unread`: the file not read yet; `load` reads it.
 * - `none`: no address kept.
 * - `ready`: an address kept and read.
 * - `locked`: a file, and the key store out of reach now; read again when next asked.
 * - `unreadable`: a file that would not open, or not one this app wrote; kept as it is.
 */
export type RelayAddressStatus = 'unread' | 'none' | 'ready' | 'locked' | 'unreadable'

export interface RelayAddressStore {
  /** Reads the file: again only while `locked`, or after a `set` that failed. Never throws. */
  load(): Promise<RelayAddressStatus>
  status(): RelayAddressStatus
  /** The address kept, once `ready`, or null. */
  address(): string | null
  /**
   * Keeps `typed`'s origin, once `addressProblem` passes it: sealed, written whole, then
   * held. Throws, in words, for an address that is not one, a file that will not open,
   * where no key is held, or a key store that will not seal; and writes nothing then.
   */
  set(typed: string): Promise<string>
  /**
   * Moves the file into `folder`, whatever it holds, so that nothing is kept here (KV-357):
   * only for starting sharing again, once the device's keys are lost and the person said so.
   * Throws while it is out of reach.
   */
  setAside(folder: string): Promise<void>
  /** Puts back what `setAside` moved into `folder`, where starting again stopped part way. */
  putBack(folder: string): Promise<void>
}

const FILE_VERSION = 1

const NOT_SEALED = "The key store could not be reached, so the relay's address was not kept."
const NOT_KEYED =
  "This computer's key store sealed the relay's address under a fixed key, not this " +
  "computer's own, so it was not kept."
const NO_KEY = "This computer keeps no key for the app, so the relay's address is not kept."
const NOT_YET = "The operating system's key is not saved yet, so the relay's address is not kept."

function refusal(status: Exclude<RelayAddressStatus, 'none' | 'ready'>): string {
  switch (status) {
    case 'locked':
      return (
        "The relay's address could not be read just now. It is kept. If this goes on, close " +
        'Kinvue and open it again.'
      )
    case 'unread':
    case 'unreadable':
      return "The relay's address will not open here. It is kept as it is, and not replaced."
  }
}

export function createRelayAddressStore(path: string, cipher: TrustCipher): RelayAddressStore {
  /** What the file held when last read: not read yet, nothing, kept unread, or the address. */
  let found: 'unread' | 'nothing' | 'locked' | 'unreadable' | { address: string } = 'unread'
  let reading: Promise<RelayAddressStatus> | null = null
  const exclusive = oneAtATime()

  const status = (): RelayAddressStatus => {
    if (found === 'nothing') return 'none'
    return typeof found === 'object' ? 'ready' : found
  }

  /** What the file at `path` holds, as `found` keeps it. Never throws. */
  const read = async (): Promise<typeof found> => {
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
    // As the list of viewers reads (KV-286, review of #289): a seal any install opens is not
    // trusted, and whether a key is held is asked once the store is reachable.
    if (!cipher.keyed(file.sealed)) return 'unreadable'
    if (!(await cipher.available())) return 'locked'
    if (!cipher.holdsKey) return 'unreadable'
    let opened: unknown
    try {
      opened = JSON.parse(await cipher.open(file.sealed))
    } catch {
      return cipher.lockedLooksLikeForeign ? 'locked' : 'unreadable'
    }
    if (!isObject(opened) || typeof opened.address !== 'string' || opened.address === '') {
      return 'unreadable'
    }
    return { address: opened.address }
  }

  const load = (): Promise<RelayAddressStatus> => {
    if (reading !== null) return reading
    if (found !== 'unread' && found !== 'locked') return Promise.resolve(status())
    reading = read().then((what) => {
      found = what
      reading = null
      return status()
    })
    return reading
  }

  return {
    load,
    status,
    address: () => (typeof found === 'object' ? found.address : null),

    setAside: (folder) =>
      exclusive(() =>
        setAsideBy({ path, load, reset: () => (found = 'unread'), locked: refusal('locked') }, folder),
      ),
    putBack: (folder) => exclusive(() => putBackBy({ path, reset: () => (found = 'unread') }, folder)),

    set: (typed) =>
      exclusive(async () => {
        const problem = addressProblem(typed)
        if (problem !== null) throw new Error(problem)
        const address = new URL(typed.trim()).origin
        await load()
        const now = status()
        if (now !== 'none' && now !== 'ready') throw new Error(refusal(now))
        // Asked first: `holdsKey` is a guess until the key store answers (review of #384).
        const reached = await cipher.available()
        if (!cipher.holdsKey) throw new Error(NO_KEY)
        if (!cipher.encrypts) throw new Error(NOT_YET)
        if (!reached) throw new Error(NOT_SEALED)
        let sealed: string
        try {
          sealed = await cipher.seal(JSON.stringify({ address }))
        } catch {
          throw new Error(NOT_SEALED)
        }
        // Never written in a form it would refuse to read.
        if (!cipher.keyed(sealed)) throw new Error(NOT_KEYED)
        const text = JSON.stringify({ version: FILE_VERSION, sealed })
        try {
          await mkdir(dirname(path), { recursive: true })
          // Its own user's from before a byte is in it (KV-257), flushed, then renamed.
          await replaceFile(path, text, OWN_USER_ONLY)
        } catch (err) {
          // What is on disk now is read again before anything else is decided.
          found = 'unread'
          void load()
          throw err
        }
        found = { address }
        return address
      }),
  }
}
