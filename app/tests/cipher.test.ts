import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  localStateHoldsKey,
  osCipher,
  protectionOf,
  reached,
  sealedWithKey,
  tryKey,
  type SafeStorageLike,
} from '../main/cipher'
import {
  createJsonSessionStore,
  LockedStoreError,
  UndecryptableStoreError,
} from '@kinvue/core/session/store'
import { classifyDashboardError } from '@kinvue/core/capture/failure'
import { session } from '../../core/tests/helpers'

/**
 * Which key store counts as one (KV-175, review of #186), against a stand-in
 * for `safeStorage` — the rule, not Electron, is what is under test.
 */

function storage(over: Partial<SafeStorageLike> = {}, mark = 'v11'): SafeStorageLike {
  return {
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptStringAsync: async (text) => Buffer.from(`${mark}${text}`),
    decryptStringAsync: async (bytes) => ({ result: bytes.toString().replace(/^v1[01]/, '') }),
    ...over,
  }
}

/** What Electron answers once a key store has refused: nothing sealed, and nothing opened. */
const refused = (over: Partial<SafeStorageLike> = {}): SafeStorageLike =>
  storage({
    encryptStringAsync: () => Promise.reject(new Error('Error while encrypting')),
    decryptStringAsync: () => Promise.reject(new Error('temporarily unavailable')),
    ...over,
  })

/** Linux with no key from a keyring: every seal is under the key any install holds. */
const fixed = (backend: string, over: Partial<SafeStorageLike> = {}): SafeStorageLike =>
  storage({ getSelectedStorageBackend: () => backend, ...over }, 'v10')

/** `getSelectedStorageBackend` is there on Linux alone: asked anywhere else, it throws. */
const elsewhere = (s: SafeStorageLike): SafeStorageLike => ({
  ...s,
  getSelectedStorageBackend: () => {
    throw new TypeError('safeStorage.getSelectedStorageBackend is not a function')
  },
})

const ON_DISK = async (): Promise<boolean> => true

describe('tryKey: whose key the key store seals with (KV-378)', () => {
  it('is this account’s own wherever a seal is made, on Windows and macOS', async () => {
    for (const platform of ['win32', 'darwin'] as const) {
      expect(await tryKey(elsewhere(storage({}, 'v10')), platform)).toBe('own')
      expect(await tryKey(elsewhere(refused()), platform)).toBe('none')
    }
  })

  it('on Linux is told by what the seal is marked with, whatever backend is selected', async () => {
    expect(await tryKey(storage(), 'linux')).toBe('own')
    expect(await tryKey(storage({ getSelectedStorageBackend: () => 'basic_text' }), 'linux')).toBe('own')
    expect(await tryKey(fixed('basic_text'), 'linux')).toBe('fixed')
    // A keyring selected, and locked: Chromium seals all the same, with the fixed key.
    expect(await tryKey(fixed('gnome_libsecret'), 'linux')).toBe('fixed')
    expect(await tryKey(refused(), 'linux')).toBe('none')
  })
})

describe('osCipher', () => {
  it('seals as base64 and opens what it sealed', async () => {
    const cipher = osCipher(storage({}, 'v10'), 'win32', ON_DISK)
    const sealed = await cipher.seal('a history')
    expect(Buffer.from(sealed, 'base64').toString()).toBe('v10a history')
    expect(await cipher.open(sealed)).toBe('a history')
  })

  it('asks the key store nothing when made, so no prompt comes before a window', async () => {
    const encryptStringAsync = vi.fn(storage().encryptStringAsync)
    for (const platform of ['win32', 'darwin', 'linux'] as const) {
      const cipher = osCipher(storage({ encryptStringAsync }), platform, ON_DISK)
      expect([cipher.holdsKey, cipher.encrypts]).toEqual([true, false])
    }
    for (const backend of ['basic_text', 'unknown']) {
      expect(osCipher(fixed(backend, { encryptStringAsync }), 'linux', ON_DISK).holdsKey).toBe(false)
    }
    expect(encryptStringAsync).not.toHaveBeenCalled()
  })

  it('asks once for everyone waiting, and never again once it holds the key', async () => {
    const encryptStringAsync = vi.fn(storage().encryptStringAsync)
    const cipher = osCipher(storage({ encryptStringAsync }), 'darwin', ON_DISK)
    expect(await Promise.all([cipher.available(), cipher.available(), cipher.keyLanded()])).toEqual([
      true,
      true,
      true,
    ])
    await cipher.available()
    expect(encryptStringAsync).toHaveBeenCalledTimes(1)
  })

  it('holds no key once refused one, and takes one given later', async () => {
    let up = false
    const s = storage({
      encryptStringAsync: async (text) => {
        if (!up) throw new Error('Error while encrypting')
        return Buffer.from(`v10${text}`)
      },
    })
    const cipher = osCipher(elsewhere(s), 'darwin', ON_DISK)
    expect(await cipher.available()).toBe(false)
    expect(await cipher.keyLanded()).toBe(false)
    expect([cipher.holdsKey, cipher.encrypts]).toEqual([false, false])
    up = true
    expect(await cipher.keyLanded()).toBe(true)
    expect([cipher.holdsKey, cipher.encrypts, await cipher.available()]).toEqual([true, true, true])
  })

  it('says only macOS can mistake a locked key store for a foreign key', () => {
    expect(osCipher(storage(), 'darwin', ON_DISK).lockedLooksLikeForeign).toBe(true)
    expect(osCipher(storage(), 'win32', ON_DISK).lockedLooksLikeForeign).toBe(false)
    expect(osCipher(storage(), 'linux', ON_DISK).lockedLooksLikeForeign).toBe(false)
  })
})

describe('a history meeting a key store that refused (KV-378)', () => {
  // A Keychain prompt dismissed, or a keyring locked: the two ways it is said.
  it.each([
    ['macOS, its prompt dismissed', 'darwin', elsewhere(refused())],
    ['Linux, its keyring locked', 'linux', fixed('gnome_libsecret', { decryptStringAsync: refused().decryptStringAsync })],
  ] as const)('is locked on %s, never offered to be set aside, and not written over', async (_, platform, shut) => {
    const dir = mkdtempSync(join(tmpdir(), 'kinvue-refused-'))
    try {
      const path = join(dir, 'sessions.json')
      const open = osCipher(storage(), platform, ON_DISK)
      await open.keyLanded()
      await createJsonSessionStore(path, undefined, open).append(session({ id: 'a' }))
      const before = readFileSync(path, 'utf8')
      const store = createJsonSessionStore(path, undefined, osCipher(shut, platform, ON_DISK))
      expect(classifyDashboardError(await store.list('test-person').catch((e: unknown) => e))).toBe('store-locked')
      await expect(store.startNewHistory()).rejects.toBeInstanceOf(LockedStoreError)
      await expect(store.append(session({ id: 'b' }))).rejects.toBeInstanceOf(LockedStoreError)
      expect(readFileSync(path, 'utf8')).toBe(before)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('sealedWithKey: a seal only this account could make (review of #287)', () => {
  const marked = (prefix: string): string => Buffer.from(`${prefix}ciphertext`).toString('base64')

  it('on Linux takes the keyring’s v11, and never v10, which any install opens', () => {
    expect(sealedWithKey(marked('v11'), 'linux')).toBe(true)
    expect(sealedWithKey(marked('v10'), 'linux')).toBe(false)
    expect(sealedWithKey(marked(''), 'linux')).toBe(false)
    expect(sealedWithKey(marked('v1'), 'linux')).toBe(false)
  })

  it('takes every seal on Windows and macOS, where the key is the account’s', () => {
    for (const platform of ['win32', 'darwin'] as const) {
      expect(sealedWithKey(marked('v10'), platform)).toBe(true)
    }
  })

  it('is what osCipher answers, on its own platform', () => {
    expect(osCipher(storage(), 'linux', ON_DISK).keyed(marked('v10'))).toBe(false)
    expect(osCipher(storage(), 'linux', ON_DISK).keyed(marked('v11'))).toBe(true)
    expect(osCipher(storage(), 'win32', ON_DISK).keyed(marked('v10'))).toBe(true)
  })
})

describe('the key on disk before anything is sealed (KV-175)', () => {
  it('seals nothing until the key is on disk, then seals, and stops asking', async () => {
    let onDisk = false
    let asked = 0
    const cipher = osCipher(storage(), 'win32', async () => {
      asked++
      return onDisk
    })
    expect(await cipher.keyLanded()).toBe(false)
    expect(cipher.encrypts).toBe(false)
    onDisk = true
    // Reading `encrypts` asks nothing (review of #187): only `keyLanded` looks.
    expect(cipher.encrypts).toBe(false)
    expect(asked).toBe(1)
    expect(await cipher.keyLanded()).toBe(true)
    expect(cipher.encrypts).toBe(true)
    const after = asked
    onDisk = false
    expect(await cipher.keyLanded()).toBe(true)
    expect(cipher.encrypts).toBe(true)
    expect(asked).toBe(after)
  })

  it('never encrypts with a key any install holds, whatever backend is selected or is on disk', async () => {
    for (const backend of ['basic_text', 'gnome_libsecret']) {
      const cipher = osCipher(fixed(backend), 'linux', ON_DISK)
      expect(await cipher.keyLanded()).toBe(false)
      expect(cipher.holdsKey).toBe(false)
      expect(cipher.encrypts).toBe(false)
    }
  })
})

describe('a sealed history meeting basic_text on Linux (review of #187)', () => {
  it('is reached, so it is never "locked", while it still never seals', async () => {
    const on = (backend: string) => () => backend
    expect(reached('fixed', 'linux', on('basic_text'))).toBe(true)
    expect(reached('fixed', 'linux', on('unknown'))).toBe(false)
    expect(reached('fixed', 'linux', on('kwallet6'))).toBe(false)
    expect(reached('none', 'linux', on('basic_text'))).toBe(false)
    expect(reached('none', 'win32', on('basic_text'))).toBe(false)
    const cipher = osCipher(fixed('basic_text'), 'linux', ON_DISK)
    expect(await cipher.available()).toBe(true)
    expect(cipher.holdsKey).toBe(false)
  })

  it('will not open here, with set-aside offered, rather than locked forever', async () => {
    // Sealed under a keyring; then the keyring is gone and basic_text answers,
    // with a key that is not the one that sealed it.
    const dir = mkdtempSync(join(tmpdir(), 'kinvue-basic-'))
    try {
      const path = join(dir, 'sessions.json')
      const keyring = osCipher(storage(), 'linux', ON_DISK)
      expect(await keyring.keyLanded()).toBe(true)
      await createJsonSessionStore(path, undefined, keyring).append(session({ id: 'a' }))
      const basic = osCipher(
        fixed('basic_text', {
          decryptStringAsync: () => Promise.reject(new Error('not this key')),
        }),
        'linux',
        ON_DISK,
      )
      const store = createJsonSessionStore(path, undefined, basic)
      const listed = await store.list('test-person').catch((e: unknown) => e)
      expect(listed).toBeInstanceOf(UndecryptableStoreError)
      expect(listed).not.toBeInstanceOf(LockedStoreError)
      expect(classifyDashboardError(listed)).toBe('store-undecryptable')
      // The way out exists: the file is set aside, kept, and a new history starts.
      expect(await store.startNewHistory()).not.toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('protectionOf: what the line says, from the file on disk (review of #187)', () => {
  it('says encrypted only of a sealed file, or of nothing the next write would seal', () => {
    expect(protectionOf(true, true, 'sealed')).toBe('encrypted')
    expect(protectionOf(true, true, 'nothing')).toBe('encrypted')
    // The key ready and the file still plain: the seal not landed, or failed.
    expect(protectionOf(true, true, 'plain')).toBe('not-yet-encrypted')
    expect(protectionOf(true, false, 'plain')).toBe('not-yet-encrypted')
    expect(protectionOf(true, false, 'nothing')).toBe('not-yet-encrypted')
  })

  it('says no key store of a plain file, and encrypted of a sealed one regardless', () => {
    expect(protectionOf(false, false, 'plain')).toBe('no-key-store')
    expect(protectionOf(false, false, 'nothing')).toBe('no-key-store')
    expect(protectionOf(false, false, 'sealed')).toBe('encrypted')
  })
})

describe('localStateHoldsKey: whether Chromium has written the key down (Windows)', () => {
  it('answers true only once Local State holds a key, and false for anything less', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kinvue-state-'))
    try {
      const path = join(dir, 'Local State')
      const onDisk = localStateHoldsKey(path)
      expect(await onDisk()).toBe(false)
      writeFileSync(path, JSON.stringify({ browser: {} }))
      expect(await onDisk()).toBe(false)
      writeFileSync(path, '{ not json')
      expect(await onDisk()).toBe(false)
      writeFileSync(path, JSON.stringify({ os_crypt: { encrypted_key: '' } }))
      expect(await onDisk()).toBe(false)
      writeFileSync(path, JSON.stringify({ os_crypt: { encrypted_key: 'RFBBUEkBAAAA' } }))
      expect(await onDisk()).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

