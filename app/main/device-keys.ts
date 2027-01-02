import { randomFillSync } from 'node:crypto'
import { mkdir, readFile, unlink } from 'node:fs/promises'
import { dirname } from 'node:path'
import { keepToOwnUser, OWN_USER_ONLY, writeOnce } from '@kinvue/core/session/replace'
import type { TrustCipher } from './cipher'
import { putBackBy, setAsideBy } from './set-aside'
import {
  type DeviceSealer,
  type DeviceSecrets,
  type DeviceSigner,
  publicKeys,
  signCard,
  signVoidCard,
  signEnding,
  sealEnvelope,
  signRequest,
} from './envelope-seal'
import { oneAtATime } from './one-at-a-time'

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
 * - **Read only from a seal under the operating system's own key** (KV-288). On Linux,
 *   Chromium's key store opens text marked `v10` with the fixed key `basic_text` uses,
 *   whatever backend is selected (`sealedWithKey`), so a keys file anyone could write
 *   would open, and whoever wrote it could sign as this device. Such a file, and any file
 *   found where the operating system holds no key, is not read; nothing is written that
 *   would not be.
 * - **Never made before the operating system's key is on disk.** `api-key.ts` holds a key
 *   typed in that gap in memory and asks again after a crash. These cannot be held that
 *   way: once the relay knows the public halves, losing the secrets to a crash would
 *   leave a device enrolled that nothing can sign for. So until the key has landed they
 *   are not made at all, and `status` says so.
 * - **Made only when asked for**, by `create`, never at start: a household that never
 *   shares has no keys file.
 * - **Written once, and read back before they are handed out** (review of #281). The
 *   file is made where none is, never over one (`writeOnce`), so "never replaced" is the
 *   file system's rule as well as this store's, and is flushed with its name. Then it is
 *   read and opened again: keys that would not open from the disk are removed, before
 *   anything could have told the relay of them.
 * - **A file that will not open is never replaced here.** New keys are a new device: the
 *   relay would not know it, and every viewer would have to be approved again. So `create`
 *   refuses over a locked or unreadable file, and the file is left as it is. The one way past
 *   it is the person's, asked in a dialog (KV-357): `setAside` moves a `lost` file out of the
 *   way, and keeps it. A locked one is read again each time it is asked
 *   for (review of #281): reading cannot replace anything, so there is nothing to wait for.
 *
 * Takes the cipher rather than building it, so the rules are tested in plain node with a
 * stand-in, as `api-key.ts`'s are.
 */

/**
 * Where the keys stand:
 * - `unread`: the file not read yet; `load` reads it (review of #281).
 * - `none`: no keys file, and keys can be made now.
 * - `not-yet`: none, and the operating system's key is not on disk yet; asked again later.
 * - `no-key-store`: none, and the operating system holds no key here, so none are made.
 * - `ready`: made, opened and held.
 * - `locked`: a keys file, and the key store out of reach now, or on macOS perhaps a
 *   Keychain prompt dismissed; kept, and read again when next asked.
 * - `unreadable`: a keys file the key store answered for and would not open, or not one
 *   this app wrote, or not sealed under the operating system's own key (KV-288); kept as
 *   it is, and never replaced here.
 * - `lost`: an `unreadable` one that nothing here will ever open (KV-357). The key store is
 *   here and answered, and the file is damaged or sealed under a key that is not this
 *   account's now. Not where no key is held, which another start may hold; nor for a file a
 *   newer version wrote, or something that is no file. On macOS never for a seal that will
 *   not open, which looks the same as a prompt dismissed (`locked`).
 */
export type DeviceKeysStatus =
  | 'unread'
  | 'none'
  | 'not-yet'
  | 'no-key-store'
  | 'ready'
  | 'locked'
  | 'unreadable'
  | 'lost'

export interface DeviceKeyStore {
  /**
   * Reads the file, once it is there to read: again only while `locked`, or after a
   * `create` that failed. Never throws: what it found is the status.
   */
  load(): Promise<DeviceKeysStatus>
  status(): DeviceKeysStatus
  /** A copy of the secrets once `ready`, or null: a caller's changes never reach the store's. */
  secrets(): DeviceSecrets | null
  /**
   * A signer over the secrets this store holds, once `ready`, or null (review of #284): the
   * relay client signs through it and keeps no copy, so the seed stays here. It reads them
   * as it signs, and throws once they are no longer held.
   */
  signer(): DeviceSigner | null
  /**
   * A sealer over the secrets this store holds, once `ready`, or null (KV-304): the outbox
   * seals each entry to its viewer through it, as the relay client signs, and keeps no
   * copy. It reads them as it seals, and throws once they are no longer held.
   */
  sealer(): DeviceSealer | null
  /**
   * The device's secrets: those kept, when there are some, or new ones made, sealed,
   * written and read back when there are none. Throws for every other status, and when
   * the key store will not seal; and writes nothing then.
   */
  create(): Promise<DeviceSecrets>
  /** Reads a `lost` file again, and says where it stands now. Any other is as `load` says. */
  recheck(): Promise<DeviceKeysStatus>
  /**
   * Moves a file last read as `lost` into `folder`, so that new keys can be made (KV-357).
   * Refused in words for any other: nothing else moves keys that may open. Not asked again of
   * the key store, which the caller did before the first of the files went (second review of
   * #358): one briefly out of reach now makes the file no less lost.
   */
  setAside(folder: string): Promise<void>
  /** Puts back what `setAside` moved into `folder`, where starting again stopped part way. */
  putBack(folder: string): Promise<void>
}

const FILE_VERSION = 1

const SECRET_BYTES = 32

/** What is sealed: each secret as base64url. */
interface Sealed {
  signSeed: string
  receiveSecret: string
}

/**
 * 32 bytes from `text`, or null unless it is their one base64url spelling. The decoded
 * buffer is zeroed once copied (review of #281); `text` itself is a string, and cannot be.
 */
function secretOf(text: unknown): Uint8Array | null {
  if (typeof text !== 'string') return null
  const bytes = Buffer.from(text, 'base64url')
  try {
    if (bytes.length !== SECRET_BYTES || bytes.toString('base64url') !== text) return null
    return new Uint8Array(bytes)
  } finally {
    bytes.fill(0)
  }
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

/** A Buffer over `bytes` itself, never a copy, so no other buffer holds a secret (review of #289). */
const viewOf = (bytes: Uint8Array): Buffer => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)

const same = (a: DeviceSecrets, b: DeviceSecrets): boolean =>
  viewOf(a.signSeed).equals(b.signSeed) && viewOf(a.receiveSecret).equals(b.receiveSecret)

/** Overwrites both secrets: what `create` made and did not keep, or read back to compare. */
const zero = (secrets: DeviceSecrets): void => {
  secrets.signSeed.fill(0)
  secrets.receiveSecret.fill(0)
}

/** Why `create` will not make or give keys, by status. */
function refusal(status: Exclude<DeviceKeysStatus, 'none' | 'ready'>): string {
  switch (status) {
    case 'not-yet':
      return "The operating system's key is not saved yet, so the device's keys are not made."
    case 'no-key-store':
      return (
        'This computer keeps no key for the app, so the device has no keys and does not ' +
        'share.'
      )
    case 'locked':
      return (
        "The device's keys could not be read just now. They are kept. If this " +
        'goes on, close Kinvue and open it again.'
      )
    case 'unread':
    case 'unreadable':
    case 'lost':
      return "The device's keys will not open here. They are kept as they are, not replaced."
  }
}

/** The key store refused to seal: nothing was made or written (review of #281). */
const NOT_SEALED = "The key store could not be reached, so the device's keys were not made."

/**
 * The key store was reached, and sealed under a key any Linux install opens: nothing was
 * written (KV-288), and said as its own refusal, not as a store out of reach (review of
 * #289).
 */
const NOT_KEYED =
  "This computer's key store sealed the device's keys under a fixed key, not this " +
  "computer's own, so they were not made."

/**
 * A keys file sealed under a key anyone could seal with. This app never writes one, so it
 * was written by something else: logged, without its contents, apart from a file that is
 * merely damaged (review of #289).
 */
const FOUND_UNKEYED =
  "The device's keys file is not sealed under this computer's own key, and this app never " +
  'writes one that way. It is kept as it is, and not read.'

/** Written, and would not open from the disk: removed again, never handed out. */
const NOT_READ_BACK = "The device's keys did not read back as written, so they were not kept."

const NOT_LOST =
  "This computer's sharing keys may still open here, so they were left as they are."

export function createDeviceKeyStore(path: string, cipher: TrustCipher): DeviceKeyStore {
  /**
   * What the file held when last read: not read yet, nothing, kept unread, or the secrets.
   * `lost` is said only with a key store here to have asked, and to make new keys with (`status`).
   */
  let found: 'unread' | 'nothing' | 'locked' | 'unreadable' | 'lost' | DeviceSecrets = 'unread'
  // Whether the key store answered when a lost file was last asked about: kept, so `status`
  // waits on nothing (KV-378), and asked again by every `load`, which starting sharing
  // again does before it sets anything aside.
  let answered = false
  let reading: Promise<DeviceKeysStatus> | null = null
  // Two `create`s arriving together would make two pairs: one at a time.
  const exclusive = oneAtATime()

  const status = (): DeviceKeysStatus => {
    if (found === 'unread' || found === 'locked' || found === 'unreadable') return found
    if (found === 'lost') return cipher.holdsKey && answered ? 'lost' : 'unreadable'
    if (found !== 'nothing') return 'ready'
    if (!cipher.holdsKey) return 'no-key-store'
    return cipher.encrypts ? 'none' : 'not-yet'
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
      // Something at the name that no read will ever open, rather than out of reach now.
      if (code === 'EISDIR' || code === 'ENOTDIR') return 'unreadable'
      return 'locked'
    }
    let file: { version?: unknown; sealed?: unknown }
    try {
      file = JSON.parse(text) as typeof file
    } catch {
      return 'lost'
    }
    if (typeof file !== 'object' || file === null) return 'lost'
    // A newer version's keys are not lost: that version opens them.
    if (typeof file.version === 'number' && file.version > FILE_VERSION) return 'unreadable'
    if (file.version !== FILE_VERSION || typeof file.sealed !== 'string') return 'lost'
    // Opened only under a key anyone could not seal with (KV-288): a seal any Linux install
    // opens, or one found where no key is held, could have been written by anyone, who
    // could then sign as this device. Kept, as any file that will not open is. Whether a
    // key is held is asked after whether the store is reachable (review of #289): one out
    // of reach at start holds none for now, and its file is locked, not unreadable.
    if (!cipher.keyed(file.sealed)) {
      console.error(FOUND_UNKEYED)
      return 'lost'
    }
    if (!(await cipher.available())) return 'locked'
    if (!cipher.holdsKey) return 'unreadable'
    let opened: string
    try {
      opened = await cipher.open(file.sealed)
    } catch {
      // On macOS a dismissed Keychain prompt fails like a key that is not ours (review of
      // #281): read as locked there, and asked again, since nothing here replaces it.
      return cipher.lockedLooksLikeForeign ? 'locked' : 'lost'
    }
    return secretsIn(opened) ?? 'lost'
  }

  const load = (): Promise<DeviceKeysStatus> => {
    if (reading !== null) return reading
    if (found !== 'unread' && found !== 'locked' && found !== 'lost') return Promise.resolve(status())
    reading = (found === 'lost' ? Promise.resolve(found) : read()).then(async (what) => {
      // Nothing here, too: `no-key-store` or `not-yet` is told once the key store has
      // answered, not by the guess before it (review of #384).
      if (what === 'lost' || what === 'nothing') answered = await cipher.available()
      found = what
      reading = null
      return status()
    })
    return reading
  }

  /** Whether the file at `path` opens to `made`, read from the disk as a restart would. */
  const readsBack = async (made: DeviceSecrets): Promise<boolean> => {
    try {
      const file = JSON.parse(await readFile(path, 'utf8')) as { sealed?: unknown }
      if (typeof file.sealed !== 'string') return false
      const back = secretsIn(await cipher.open(file.sealed))
      if (back === null) return false
      try {
        return same(back, made)
      } finally {
        zero(back)
      }
    } catch {
      return false
    }
  }

  return {
    load,
    status,
    secrets: () => (typeof found === 'object' ? copyOf(found) : null),

    signer: () => {
      if (typeof found !== 'object') return null
      const held = (): DeviceSecrets => {
        if (typeof found !== 'object') throw new Error("The device's keys are no longer held.")
        return found
      }
      return {
        keys: () => publicKeys(held()),
        sign: (request) => signRequest(held(), request),
        signEnding: (viewer) => signEnding(held(), viewer),
        signCard: (card) => signCard(held(), card),
        signVoidCard: (card) => signVoidCard(held(), card),
      }
    },

    sealer: () => {
      if (typeof found !== 'object') return null
      return {
        seal: (viewer, entry) => {
          if (typeof found !== 'object') throw new Error("The device's keys are no longer held.")
          return sealEnvelope(found, viewer, entry)
        },
      }
    },

    create: () =>
      exclusive(async () => {
        await load()
        if (typeof found === 'object') return copyOf(found)
        const now = status()
        if (now !== 'none' && now !== 'ready') throw new Error(refusal(now))
        // Asked before sealing, so a key store out of reach is said in words, not in the
        // error Electron's `safeStorage` gives (review of #281).
        if (!(await cipher.available())) throw new Error(NOT_SEALED)
        // Filled in place, so no other buffer ever held them (review of #281).
        const made: DeviceSecrets = {
          signSeed: randomFillSync(new Uint8Array(SECRET_BYTES)),
          receiveSecret: randomFillSync(new Uint8Array(SECRET_BYTES)),
        }
        // Overwritten on every way out but one: kept, where they are held from then on
        // (review of #289). The base64 strings below are JavaScript's, and cannot be.
        try {
          const sealed: Sealed = {
            signSeed: viewOf(made.signSeed).toString('base64url'),
            receiveSecret: viewOf(made.receiveSecret).toString('base64url'),
          }
          let seal: string
          try {
            seal = await cipher.seal(JSON.stringify(sealed))
          } catch {
            throw new Error(NOT_SEALED)
          }
          // Never written in a form it would refuse to read (KV-288).
          if (!cipher.keyed(seal)) throw new Error(NOT_KEYED)
          const text = JSON.stringify({ version: FILE_VERSION, sealed: seal })
          try {
            await mkdir(dirname(path), { recursive: true })
            // Its own user's from before a byte is in it (KV-257), flushed, and never over a
            // file already there (`writeOnce`).
            await writeOnce(path, text, OWN_USER_ONLY)
            if (!(await readsBack(made))) {
              await unlink(path).catch(() => undefined)
              throw new Error(NOT_READ_BACK)
            }
          } catch (err) {
            // Whatever is on disk now is read again before anything else is decided: a file
            // that appeared meanwhile is never written over, and one left by a write that
            // failed late is read for what it is.
            found = 'unread'
            throw err
          }
          found = made
          return copyOf(made)
        } finally {
          if (found !== made) zero(made)
        }
      }),

    recheck: () =>
      exclusive(async () => {
        await load()
        // Only what is lost: keys that opened are not dropped to look.
        if (found === 'lost') found = 'unread'
        return load()
      }),

    setAside: (folder) =>
      exclusive(async () => {
        await load()
        if (found !== 'lost' || !cipher.holdsKey) throw new Error(NOT_LOST)
        const reset = (): unknown => (found = 'unread')
        await setAsideBy({ path, load, reset, locked: refusal('locked') }, folder)
      }),

    putBack: (folder) => exclusive(() => putBackBy({ path, reset: () => (found = 'unread') }, folder)),
  }
}
