import { randomBytes } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { keepToOwnUser, OWN_USER_ONLY, replaceFile } from '@kinvue/core/session/replace'
import type { StoreCipher } from '@kinvue/core/session/store'
import type { DeviceSecrets } from './envelope-seal'

/**
 * The check-in device's own keys (KV-280): the Ed25519 seed it signs with and the X25519
 * secret viewers seal to it with. Every request it makes to the relay and every envelope
 * it seals rests on them, so whoever holds them can sign as this device to every viewer
 * (T13). Where they live was decided in KV-231 (ARCHITECTURE.md); this is that store.
 *
 * - **Made in the main process and kept there**, in a file of their own beside the
 *   history, never sent to the page and never written into an export. Nothing here has
 *   an IPC handler; an export is built from the history's store, which does not hold them.
 * - **Never written plain.** The history may be, where the operating system holds no key,
 *   because a plain history exposes only itself. A plain signing key is a forgery to every
 *   viewer that the person would never see, so where there is no key store (Linux's
 *   `basic_text`) no keys are made, and sharing is not offered.
 * - **Never made before the operating system's key is on disk.** `api-key.ts` holds a key
 *   typed in that gap in memory and asks again after a crash. These cannot be held that
 *   way: once the relay knows the public halves, losing the secrets to a crash would
 *   leave a device enrolled that nothing can sign for. So until the key has landed they
 *   are not made at all, and `status` says so.
 * - **Made only when asked for**, by `create`, never at start: a household that never
 *   shares has no keys file.
 * - **A file that will not open is never replaced here.** New keys are a new device: the
 *   relay would not know it, and every viewer would have to be approved again. Replacing a
 *   device is the recovery card's (#45). So `create` refuses over a locked or unreadable
 *   file, and the file is left as it is.
 *
 * Takes the cipher rather than building it, so the rules are tested in plain node with a
 * stand-in, as `api-key.ts`'s are.
 */

/**
 * Where the keys stand:
 * - `none`: no keys file, and keys can be made now.
 * - `not-yet`: none, and the operating system's key is not on disk yet; asked again later.
 * - `no-key-store`: none, and the operating system holds no key here, so none are made.
 * - `ready`: made, opened and held.
 * - `locked`: a keys file, and the key store out of reach now; kept, and read next start.
 * - `unreadable`: a keys file the key store answered for and would not open, or not one
 *   this app wrote; kept as it is, and never replaced here.
 */
export type DeviceKeysStatus =
  | 'none'
  | 'not-yet'
  | 'no-key-store'
  | 'ready'
  | 'locked'
  | 'unreadable'

/** The cipher, and whether the operating system holds a real key at all. */
export type DeviceKeysCipher = StoreCipher & { readonly holdsKey: boolean }

export interface DeviceKeyStore {
  /** Reads the file, once. Never throws: what it found is the status. */
  load(): Promise<DeviceKeysStatus>
  status(): DeviceKeysStatus
  /** A copy of the secrets once `ready`, or null: a caller's changes never reach the store's. */
  secrets(): DeviceSecrets | null
  /**
   * The device's secrets: those kept, when there are some, or new ones made, sealed and
   * written when there are none. Throws for every status but `none` and `ready`, and
   * writes nothing then.
   */
  create(): Promise<DeviceSecrets>
}

const FILE_VERSION = 1

const SECRET_BYTES = 32

/** What is sealed: each secret as base64url. */
interface Sealed {
  signSeed: string
  receiveSecret: string
}

/** 32 bytes from `text`, or null unless it is their one base64url spelling. */
function secretOf(text: unknown): Uint8Array | null {
  if (typeof text !== 'string') return null
  const bytes = Buffer.from(text, 'base64url')
  if (bytes.length !== SECRET_BYTES || bytes.toString('base64url') !== text) return null
  return new Uint8Array(bytes)
}

/** The secrets in what a keys file's seal opened to, or null when it holds none. */
function secretsIn(opened: string): DeviceSecrets | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(opened)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null) return null
  const { signSeed, receiveSecret } = parsed as Partial<Record<keyof Sealed, unknown>>
  const sign = secretOf(signSeed)
  const receive = secretOf(receiveSecret)
  return sign === null || receive === null ? null : { signSeed: sign, receiveSecret: receive }
}

const copyOf = (secrets: DeviceSecrets): DeviceSecrets => ({
  signSeed: new Uint8Array(secrets.signSeed),
  receiveSecret: new Uint8Array(secrets.receiveSecret),
})

/** Why `create` will not make or give keys, by status. */
const REFUSED: Record<Exclude<DeviceKeysStatus, 'none' | 'ready'>, string> = {
  'not-yet': "The operating system's key is not saved yet, so the device's keys are not made.",
  'no-key-store':
    'This computer keeps no key for the app, so the device has no keys and does not share.',
  locked: "The device's keys could not be read now. They are kept, and read again next start.",
  unreadable: "The device's keys will not open here. They are kept as they are, not replaced.",
}

export function createDeviceKeyStore(path: string, cipher: DeviceKeysCipher): DeviceKeyStore {
  /** What the file held when read: nothing, the secrets, or a file kept unread. */
  let found: 'nothing' | 'locked' | 'unreadable' | DeviceSecrets = 'nothing'
  let loaded: Promise<DeviceKeysStatus> | null = null
  // Two `create`s arriving together would make two pairs and write both through one
  // temporary file: one at a time, as the key's and the history's writes are.
  let tail: Promise<unknown> = Promise.resolve()
  const exclusive = <T>(work: () => Promise<T>): Promise<T> => {
    const run = tail.then(work, work)
    tail = run.catch(() => undefined)
    return run
  }

  const status = (): DeviceKeysStatus => {
    if (found === 'locked' || found === 'unreadable') return found
    if (found !== 'nothing') return 'ready'
    if (!cipher.holdsKey) return 'no-key-store'
    return cipher.encrypts ? 'none' : 'not-yet'
  }

  const read = async (): Promise<DeviceKeysStatus> => {
    // A temporary file a crash left removed, and the file made its own user's (KV-257).
    const said = await keepToOwnUser(path)
    if (said !== null) console.error(said)
    let text: string
    try {
      text = await readFile(path, 'utf8')
    } catch (err) {
      // Missing is none. Unreadable for any other reason is out of reach now, not gone.
      found = (err as { code?: unknown }).code === 'ENOENT' ? 'nothing' : 'locked'
      return status()
    }
    let file: { version?: unknown; sealed?: unknown }
    try {
      file = JSON.parse(text) as typeof file
    } catch {
      found = 'unreadable'
      return status()
    }
    if (
      typeof file !== 'object' ||
      file === null ||
      file.version !== FILE_VERSION ||
      typeof file.sealed !== 'string'
    ) {
      found = 'unreadable'
      return status()
    }
    if (!cipher.available()) {
      found = 'locked'
      return status()
    }
    let opened: string
    try {
      opened = cipher.open(file.sealed)
    } catch {
      // On macOS a dismissed Keychain prompt can fail like this (`lockedLooksLikeForeign`).
      // Either way nothing is replaced, so the two need not be told apart here.
      found = 'unreadable'
      return status()
    }
    found = secretsIn(opened) ?? 'unreadable'
    return status()
  }

  const load = (): Promise<DeviceKeysStatus> => (loaded ??= read())

  return {
    load,
    status,
    secrets: () => (typeof found === 'object' ? copyOf(found) : null),

    create: () =>
      exclusive(async () => {
        await load()
        if (typeof found === 'object') return copyOf(found)
        const now = status()
        if (now !== 'none' && now !== 'ready') throw new Error(REFUSED[now])
        const made: DeviceSecrets = {
          signSeed: new Uint8Array(randomBytes(SECRET_BYTES)),
          receiveSecret: new Uint8Array(randomBytes(SECRET_BYTES)),
        }
        const sealed: Sealed = {
          signSeed: Buffer.from(made.signSeed).toString('base64url'),
          receiveSecret: Buffer.from(made.receiveSecret).toString('base64url'),
        }
        await mkdir(dirname(path), { recursive: true })
        // Flushed before it is renamed into place (KV-223), and its own user's from before a
        // byte is in it (KV-257), as the history and the household's key are.
        await replaceFile(
          path,
          JSON.stringify({ version: FILE_VERSION, sealed: cipher.seal(JSON.stringify(sealed)) }),
          OWN_USER_ONLY,
        )
        // Held only once written: a write refused leaves no keys the file does not have.
        found = made
        return copyOf(made)
      }),
  }
}
