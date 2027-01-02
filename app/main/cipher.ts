import { readFile } from 'node:fs/promises'
import type { AtRest, StoreCipher } from '@kinvue/core/session/store'
import type { Protection } from '../shared/protection'

/**
 * The history's cipher, from Electron's `safeStorage` (KV-175): the key is the
 * operating system's — DPAPI on Windows, the Keychain on macOS, a desktop
 * keyring on Linux — and nothing for the person to remember.
 *
 * Takes the parts of `safeStorage` it uses rather than importing Electron, so
 * the rules below are tested in plain node.
 */

/** The parts of Electron's `safeStorage` this reads: the asynchronous ones (KV-378). */
export interface SafeStorageLike {
  /** Linux only; `unknown` before the app's `ready` event. */
  getSelectedStorageBackend(): string
  encryptStringAsync(plainText: string): Promise<Buffer>
  decryptStringAsync(encrypted: Buffer): Promise<{ result: string }>
}

/**
 * What the key store sealed a trial word with: the operating system's `own` key for this
 * account, the `fixed` key any Linux install holds, or `none` at all.
 */
export type Trial = 'own' | 'fixed' | 'none'

/**
 * Asks the key store for its key by sealing a word, which also makes a key where there is
 * none yet (KV-378).
 *
 * **Not `isAsyncEncryptionAvailable()`**: it answers true once the key store has been asked,
 * whatever the key store said — a Keychain prompt dismissed included. From Electron 45's
 * source, where the synchronous one it replaces did look for a key. On Linux a seal is made
 * with the fixed key when the keyring gives none, and only what it is marked with says so
 * (review of #186: obfuscation, not encryption).
 */
export async function tryKey(storage: SafeStorageLike, platform: NodeJS.Platform): Promise<Trial> {
  let sealed: Buffer
  try {
    sealed = await storage.encryptStringAsync('kinvue')
  } catch {
    return 'none'
  }
  return sealedWithKey(sealed.toString('base64'), platform) ? 'own' : 'fixed'
}

/**
 * Whether the key store that answered `trial` was reached — a narrower question than whether
 * it holds a real key (review of #187). On Linux, `basic_text` is reached: it is an answer,
 * with a key that was never the one that sealed a history, so a sealed history meeting it
 * "will not open here" — set-aside offered — rather than "locked", which would refuse the way
 * out for good. The fixed key where a keyring was selected is that keyring locked, or not
 * there just now; and `unknown`, asked before `ready`, is not an answer yet. After it, the
 * backend is known whichever methods are called: Electron 45 and 46 both select it as they
 * start (from their source, review of #384; not run on Linux).
 */
export function reached(trial: Trial, platform: NodeJS.Platform, backend: () => string): boolean {
  if (trial === 'fixed') return platform === 'linux' && backend() === 'basic_text'
  return trial === 'own'
}

/**
 * Whether `sealed` was sealed with the operating system's own key, and not with one anyone
 * could seal with (review of #287). On Linux, Chromium's key store opens text marked `v10`
 * with the fixed key `basic_text` uses, whatever backend is selected, so that files from
 * before a keyring still open; only `v11` is the keyring's. A `v10` file opens on any Linux
 * install, and anyone who can write it could have made it. That is from Chromium's OSCrypt
 * source, not measured here. On Windows and macOS every seal is under the operating
 * system's key, which only this account can use.
 *
 * Asked by the stores whose files decide who is trusted: the device's keys
 * (`device-keys.ts`, KV-288) and its viewers (`device-viewers.ts`). Not by the history's: a
 * forged history misleads only its own reader. Nor by the household's key (`api-key.ts`),
 * considered in the review of #289: a planted one would send the licence meter, when
 * check-ins happen, to whoever planted it (T10), but trusts no one with a check-in, and
 * where there is no key store it is kept plain already (T15).
 */
export function sealedWithKey(sealed: string, platform: NodeJS.Platform): boolean {
  if (platform !== 'linux') return true
  return Buffer.from(sealed, 'base64').subarray(0, 3).toString('latin1') === 'v11'
}

/**
 * Whether Chromium has written `safeStorage`'s key to the `Local State` file at
 * `path` — on Windows, where it lives, DPAPI-wrapped, as `os_crypt.encrypted_key`.
 * Read fresh each time it is asked, until the cipher has seen it there once;
 * asynchronously, so the wait for it never blocks the process that drives a
 * capture (review of #187).
 */
export const localStateHoldsKey =
  (path: string) =>
  async (): Promise<boolean> => {
    try {
      const state = JSON.parse(await readFile(path, 'utf8')) as {
        os_crypt?: { encrypted_key?: unknown }
      }
      const key = state.os_crypt?.encrypted_key
      return typeof key === 'string' && key !== ''
    } catch {
      return false
    }
  }

/**
 * A cipher, and whether the operating system holds a real key at all: what the household's
 * key (`api-key.ts`) is kept with. `OsCipher` is one; its tests give a stand-in.
 */
export type KeyCipher = StoreCipher & { readonly holdsKey: boolean }

/**
 * A key cipher that can also say whether a sealed text is under the operating system's own
 * key (`sealedWithKey`): what a file that decides who is trusted is read with, the device's
 * keys (`device-keys.ts`) and its viewers (`device-viewers.ts`).
 */
export type TrustCipher = KeyCipher & { keyed(sealed: string): boolean }

/** The store's cipher on this device, as `osCipher` makes it. */
export interface OsCipher extends TrustCipher {
  /**
   * Whether the operating system holds a real key here, as last found: read at any time
   * without waiting, and settled by the first thing that asks the key store. Until then it
   * is what the platform says of itself: on Linux the backend selected, and elsewhere yes.
   */
  readonly holdsKey: boolean
  /**
   * Whether the key is held and on disk, asking for both until they are and remembering
   * once they have been. Asked by main's own timer, never by a query the renderer makes
   * (review of #187): `encrypts` only reads what this found.
   */
  keyLanded(): Promise<boolean>
}

/**
 * The store's cipher on this device.
 *
 * **It seals nothing with a key that is not yet on disk** (KV-175). On Windows,
 * `safeStorage`'s key is wrapped by DPAPI and kept in the app's own `Local
 * State` file, which Chromium writes some seconds after the key is made —
 * measured: absent five seconds after start, there by fifteen, and the same of the
 * asynchronous methods (KV-378). A history sealed in that gap, then a crash or a forced
 * quit, and the next start makes a new key that opens nothing: the whole history lost, on
 * the same account. So `encrypts` is true only once `keyLanded()` has found the key on
 * disk, and until then writes stay plain; the seal lands once the key has. On macOS and
 * Linux the Keychain or the keyring keeps the key itself, and `keyOnDisk` answers true at
 * once.
 *
 * **Making one asks the key store nothing**, so no prompt comes before something needs it.
 * Chromium asks for the key once a run and keeps the answer: a key held is held until the
 * app closes, and one refused is refused until then too. So this asks once as well and
 * keeps what it heard (review of #384): a refusal is settled for the run, never half
 * waited for. Measured on Windows, with a key in `Local State` that is not one: every
 * seal of the run refused. On macOS and Linux it is from Chromium's source.
 */
export function osCipher(
  storage: SafeStorageLike,
  platform: NodeJS.Platform,
  keyOnDisk: () => Promise<boolean>,
): OsCipher {
  const backend = (): string => storage.getSelectedStorageBackend()
  let holds = platform !== 'linux' || !['basic_text', 'unknown'].includes(backend())
  let asked: Promise<Trial> | null = null
  let landed = false
  const ask = (): Promise<Trial> =>
    (asked ??= tryKey(storage, platform).then((trial) => {
      holds = trial === 'own'
      return trial
    }))
  return {
    get holdsKey() {
      return holds
    },
    get encrypts() {
      return landed
    },
    async keyLanded() {
      // Once on disk, it stays there: asked until then, not after.
      if (!landed) landed = (await ask()) === 'own' && (await keyOnDisk())
      return landed
    },
    // Reached, not "holds a real key": see `reached`. Whether to seal is
    // `holdsKey`'s question; whether a sealed file is locked or foreign is this.
    available: async () => reached(await ask(), platform, backend),
    // A dismissed Keychain prompt can fail like a key that is not ours.
    lockedLooksLikeForeign: platform === 'darwin',
    seal: async (text) => (await storage.encryptStringAsync(text)).toString('base64'),
    open: async (sealed) => (await storage.decryptStringAsync(Buffer.from(sealed, 'base64'))).result,
    keyed: (sealed) => sealedWithKey(sealed, platform),
  }
}

/**
 * What the dashboard says about the history's protection: worked out from the
 * file on disk, not from the key (review of #187). The key can be ready while
 * the file is still plain — the seal not yet landed, or failed and being tried
 * again — and "encrypted" is said only of a file that is.
 *
 * A sealed file is encrypted whatever the key store says now. One that holds
 * nothing yet counts once the next write would be sealed: there is nothing
 * plain to describe.
 */
export function protectionOf(holdsKey: boolean, encrypts: boolean, onDisk: AtRest): Protection {
  if (onDisk === 'sealed') return 'encrypted'
  if (!holdsKey) return 'no-key-store'
  return onDisk === 'nothing' && encrypts ? 'encrypted' : 'not-yet-encrypted'
}
