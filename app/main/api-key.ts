import { mkdir, readFile, unlink } from 'node:fs/promises'
import { dirname } from 'node:path'
import { keepToOwnUser, OWN_USER_ONLY, replaceFile } from '@kinvue/core/session/replace'
import type { KeyStatus } from '../shared/api-key'
import type { KeyCipher } from './cipher'
import { oneAtATime } from './one-at-a-time'

export type { KeyStatus }

/**
 * The household's own SmartSpectra key (KV-19, T15): asked for on first run,
 * kept in its own file under `userData`, encrypted with the operating system's
 * key as the history is (KV-175). Never in `sessions.json`, never in the
 * installer, and never sent to the page: the page learns only a `KeyStatus`.
 *
 * What #192's review decided, and where it is held here:
 * - **Never sealed before the operating system's key is on disk.** A key
 *   typed in the seconds before Chromium writes `Local State` and sealed then
 *   would be lost to a crash. A credential cannot be left plain on disk the
 *   way a history can in that gap, so it is held in memory (`held`) — usable
 *   by a capture — and sealed by `settle()` once the key has landed. Closed in
 *   between, it is asked for again.
 * - **A key file that will not open is one of two things.** A key store not
 *   reachable now (`locked`) keeps the file and is asked again at the next
 *   start; nothing replaces it meanwhile, so a good key is never thrown away
 *   for a locked store. One that answered and still would not open it (`lost`)
 *   is asked for again, and the new key replaces the file.
 * - **Where there is no key store**, it is kept unencrypted (`saved-plain`),
 *   and the screen says so.
 *
 * Takes the cipher rather than building it, so the rules are tested in plain
 * node with a stand-in, as the store's are.
 */

export type { KeyCipher }

const FILE_VERSION = 1

/** The shortest and longest a key may be: a paste of a paragraph is not a key. */
const MIN_LENGTH = 8
const MAX_LENGTH = 512

/**
 * The key in `typed`, as it is kept and used, or null when it cannot be one:
 * trimmed, then at least 8 and at most 512 printable characters with no space
 * in them. Not a check against Presage — only a capture asks it — but a pasted
 * line with a label or a line break in it is refused here, where it can be
 * fixed, rather than at a capture, where it reads as a refused key.
 */
export function checkKey(typed: string): string | null {
  const key = typed.trim()
  if (key.length < MIN_LENGTH || key.length > MAX_LENGTH) return null
  return /^[\x21-\x7e]+$/.test(key) ? key : null
}

export interface ApiKeyStore {
  /** Reads the file once, at start. Never throws: what it found is the status. */
  load(): Promise<void>
  status(): KeyStatus
  /** The key a capture uses: from memory or the opened file. Null with none. */
  current(): string | null
  /**
   * Keeps `typed` as the key, sealed now if it can be, held in memory if the
   * operating system's key is not yet on disk. Refused — throws — for a key
   * that cannot be one, and while the key store is out of reach: a locked
   * store's file is a good key not to be replaced unseen.
   */
  set(typed: string): Promise<KeyStatus>
  /**
   * Seals a key held in memory, or kept plain, once the cipher can: called
   * by main's own seal loop. Resolves true when nothing is left to seal.
   */
  settle(): Promise<boolean>
  /**
   * Deletes the saved key, so it can be entered again (review of #195): the
   * way out of `locked`, which on Windows can be lasting — a key store that
   * never comes back — and would otherwise leave no route but deleting the
   * file by hand. A person's choice, made on the screen, never automatic. The
   * history has `startNewHistory` for the same reason; a key needs it more, as
   * it is a paste away and a history is not.
   */
  forget(): Promise<KeyStatus>
}

interface KeyFile {
  version: number
  sealed?: unknown
  plain?: unknown
}

export function createApiKeyStore(path: string, cipher: KeyCipher): ApiKeyStore {
  let status: KeyStatus = 'none'
  let key: string | null = null
  // Whether the file on disk is sealed: the ratchet the history's store has
  // (review of #187). Once sealed, every write is sealed.
  let sealedOnDisk = false
  // `set` from the screen and `settle` from the seal loop can arrive together,
  // and both write through one temporary file: one at a time, as the history's
  // writes are (KV-175), so neither renames the other's half-written file.
  const exclusive = oneAtATime()

  const write = async (contents: KeyFile): Promise<void> => {
    await mkdir(dirname(path), { recursive: true })
    // Flushed before it is renamed into place, as the history is (KV-223), and its own
    // user's only (KV-257): where there is no key store, the key is in it in plain text.
    await replaceFile(path, JSON.stringify(contents), OWN_USER_ONLY)
  }

  const seal = async (value: string): Promise<void> => {
    await write({ version: FILE_VERSION, sealed: await cipher.seal(value) })
    sealedOnDisk = true
    status = 'saved'
  }

  return {
    async load() {
      // A file from before KV-257, as the umask left it, made its own user's now, and a
      // temporary file a crash left removed (`keepToOwnUser`). Said if it cannot be.
      const said = await keepToOwnUser(path)
      if (said !== null) console.error(said)
      let text: string
      try {
        text = await readFile(path, 'utf8')
      } catch (err) {
        // Missing is "none". Unreadable for any other reason is out of reach
        // now, not gone: kept, and asked again next start.
        status = (err as { code?: unknown }).code === 'ENOENT' ? 'none' : 'locked'
        return
      }
      let file: KeyFile
      try {
        file = JSON.parse(text) as KeyFile
      } catch {
        status = 'lost'
        return
      }
      if (file.version !== FILE_VERSION) {
        status = 'lost'
        return
      }
      if (typeof file.sealed === 'string') {
        sealedOnDisk = true
        if (!(await cipher.available())) {
          status = 'locked'
          return
        }
        try {
          const opened = checkKey(await cipher.open(file.sealed))
          if (opened === null) throw new Error('not a key')
          key = opened
          status = 'saved'
        } catch {
          status = 'lost'
        }
        return
      }
      const plain = typeof file.plain === 'string' ? checkKey(file.plain) : null
      if (plain === null) {
        status = 'lost'
        return
      }
      key = plain
      status = 'saved-plain'
    },

    status: () => status,
    current: () => key,

    set(typed) {
      return exclusive(async () => {
        const checked = checkKey(typed)
        if (checked === null) throw new Error('That is not a SmartSpectra key.')
        if (status === 'locked') {
          throw new Error('The key store is not available, so the saved key is left as it is.')
        }
        // `holdsKey` is a guess until the key store has been asked (KV-378). A key held in
        // memory on that guess, and the key store then refusing, would never be written and
        // be gone at quit (review of #384): so it is asked first.
        await cipher.available()
        // The key in use changes only once it is kept (review of #195): a write
        // refused — a backup agent holding the file — leaves the old key in use
        // and on disk, matching the screen's "nothing has been changed".
        if (cipher.encrypts || (sealedOnDisk && cipher.holdsKey)) {
          await seal(checked)
        } else if (!cipher.holdsKey) {
          await write({ version: FILE_VERSION, plain: checked })
          status = 'saved-plain'
        } else {
          // The operating system's key is not on disk yet: kept in memory only.
          status = 'held'
        }
        key = checked
        return status
      })
    },

    forget() {
      return exclusive(async () => {
        try {
          await unlink(path)
        } catch (err) {
          if ((err as { code?: unknown }).code !== 'ENOENT') throw err
        }
        key = null
        sealedOnDisk = false
        status = 'none'
        return status
      })
    },

    settle() {
      return exclusive(async () => {
        if ((status === 'held' || status === 'saved-plain') && key !== null && cipher.encrypts) {
          await seal(key)
        }
        return status !== 'held'
      })
    },
  }
}

/** The key a capture uses, and where it stands, as `app/main/index.ts` asks for them. */
export interface KeySource {
  current(): string | null
  status(): KeyStatus
}

/**
 * Which key a capture uses (KV-19). A packaged build uses only the household's
 * stored key: a `SMARTSPECTRA_API_KEY` left in its environment can neither
 * override the key the dashboard replaces nor quietly meter another account
 * (review of #192). A development build takes the variable — from `.env` —
 * when it is set, and the stored key otherwise.
 *
 * The variable passes `checkKey` like a typed key (review of #195): a key the
 * packaged setup screen would refuse must not work all through development.
 * One that fails is ignored, and said once.
 */
export function keySource(options: {
  keys: ApiKeyStore
  packaged: boolean
  env: Record<string, string | undefined>
  warn: (message: string) => void
}): KeySource {
  const { keys, packaged, env, warn } = options
  let fromEnvironment: string | null = null
  const raw = env.SMARTSPECTRA_API_KEY
  if (!packaged && raw !== undefined && raw !== '') {
    fromEnvironment = checkKey(raw)
    if (fromEnvironment === null) {
      warn(
        'SMARTSPECTRA_API_KEY is set but is not a key the setup screen would accept ' +
          '(8 to 512 printable characters, no spaces), so it is ignored.',
      )
    }
  }
  return {
    current: () => fromEnvironment ?? keys.current(),
    status: () => (fromEnvironment !== null ? 'environment' : keys.status()),
  }
}
