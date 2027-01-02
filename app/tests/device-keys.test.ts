import { afterEach, describe, expect, it, vi } from 'vitest'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type { TrustCipher } from '../main/cipher'
import { createDeviceKeyStore } from '../main/device-keys'
import sodium from 'libsodium-wrappers'
import { FIRST_LINK, fromSealed } from '@kinvue/core/sync/envelope'
import { VIEWER } from '@kinvue/core/sync/vectors'
import { publicKeys, sealEnvelope, signEnding, signRequest } from '../main/envelope-seal'

/** Every buffer the store fills with secrets, to see what it leaves in them (review of #289). */
const filled = vi.hoisted(() => [] as Uint8Array[])
vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>()
  return {
    ...actual,
    randomFillSync: <T extends NodeJS.ArrayBufferView>(buffer: T): T => {
      if (buffer instanceof Uint8Array) filled.push(buffer)
      return actual.randomFillSync(buffer)
    },
  }
})

/**
 * The check-in device's own keys (KV-280), with a stand-in for the operating system's
 * cipher whose readiness the test controls, as `api-key.test.ts` has: whether it holds a
 * key at all, whether that key is on disk yet, whether it can be reached now, and whether
 * what it seals is under that key.
 */

function cipher(
  name: string,
  state: {
    holds?: boolean
    landed?: boolean
    reachable?: boolean
    /** macOS's: a locked key store can fail like a key that is not ours. */
    lockedLooksLikeForeign?: boolean
    /** The key store refuses to seal, as a dismissed prompt or a locked keyring may. */
    sealRefused?: boolean
    /** It seals, and what it sealed will not open again. */
    opensNothing?: boolean
    /** Seals under a key anyone could seal with, marked as Linux's `v10` (KV-288). */
    unkeyed?: boolean
  } = {},
) {
  const s = {
    holds: true,
    landed: true,
    reachable: true,
    lockedLooksLikeForeign: false,
    sealRefused: false,
    opensNothing: false,
    unkeyed: false,
    ...state,
  }
  const c: TrustCipher & { s: typeof s } = {
    s,
    get holdsKey() {
      return s.holds
    },
    get encrypts() {
      return s.holds && s.landed
    },
    available: async () => s.reachable,
    get lockedLooksLikeForeign() {
      return s.lockedLooksLikeForeign
    },
    seal: async (text) => {
      if (s.sealRefused) throw new Error('Error while encrypting the text provided to encryptStringAsync.')
      return Buffer.from(`${s.unkeyed ? 'v10' : 'v11'}:${name}:${text}`).toString('base64')
    },
    open: async (sealed) => {
      // Any seal opens whatever its mark, or none, as Linux's `v10` does: what `keyed` is
      // there for.
      const text = Buffer.from(sealed, 'base64').toString().replace(/^v1[01]:/, '')
      if (s.opensNothing || !text.startsWith(`${name}:`)) throw new Error('not this key')
      return text.slice(name.length + 1)
    },
    // Only the operating system's own mark is keyed, as `sealedWithKey` allows only `v11`
    // (review of #289): anything else is not, whatever it is.
    keyed: (sealed) => Buffer.from(sealed, 'base64').toString().startsWith('v11:'),
  }
  return c
}

const dirs: string[] = []
async function keysPath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'kinvue-device-keys-'))
  dirs.push(dir)
  return join(dir, 'device-keys.json')
}
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })))
})

const exists = (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    () => false,
  )

const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url')

/** What `cipher(name)` seals `text` to, without waiting for it. */
const sealedBy = (name: string, text: string): string =>
  Buffer.from(`v11:${name}:${text}`).toString('base64')

/** A keys file as `cipher('ours')` would seal `inside`. */
const sealedFile = (inside: string, version: unknown = 1): string =>
  JSON.stringify({ version, sealed: sealedBy('ours', inside) })

const SEED = b64(new Uint8Array(32).fill(1))
const SECRET = b64(new Uint8Array(32).fill(2))

describe('making the device’s keys', () => {
  it('makes two 32-byte secrets, different from each other, when there are none', async () => {
    const path = await keysPath()
    const keys = createDeviceKeyStore(path, cipher('ours'))
    expect(await keys.load()).toBe('none')
    const made = await keys.create()
    expect(made.signSeed).toHaveLength(32)
    expect(made.receiveSecret).toHaveLength(32)
    expect(b64(made.signSeed)).not.toBe(b64(made.receiveSecret))
    expect(keys.status()).toBe('ready')
    // They are keys the envelope code takes: what the device is known by.
    const known = await publicKeys(made)
    expect(known.key).not.toBe(known.receiveKey)
  })

  it('makes new secrets for every device', async () => {
    const one = await createDeviceKeyStore(await keysPath(), cipher('ours')).create()
    const two = await createDeviceKeyStore(await keysPath(), cipher('ours')).create()
    expect(b64(one.signSeed)).not.toBe(b64(two.signSeed))
    expect(b64(one.receiveSecret)).not.toBe(b64(two.receiveSecret))
  })

  it('writes them sealed, and never as themselves', async () => {
    const path = await keysPath()
    const made = await createDeviceKeyStore(path, cipher('ours')).create()
    const text = await readFile(path, 'utf8')
    expect(text).not.toContain(b64(made.signSeed))
    expect(text).not.toContain(b64(made.receiveSecret))
    const file = JSON.parse(text) as { version: unknown; sealed: string }
    expect(Object.keys(file).sort()).toEqual(['sealed', 'version'])
    expect(file.version).toBe(1)
    expect(JSON.parse(await cipher('ours').open(file.sealed))).toEqual({
      signSeed: b64(made.signSeed),
      receiveSecret: b64(made.receiveSecret),
    })
  })

  it('reads the same keys back after a restart', async () => {
    const path = await keysPath()
    const made = await createDeviceKeyStore(path, cipher('ours')).create()
    const again = createDeviceKeyStore(path, cipher('ours'))
    expect(await again.load()).toBe('ready')
    expect(again.secrets()).toEqual(made)
    // And `create` gives them, rather than making others over them.
    expect(await again.create()).toEqual(made)
  })

  it('makes one pair when asked twice at once', async () => {
    const path = await keysPath()
    const keys = createDeviceKeyStore(path, cipher('ours'))
    const [one, two] = await Promise.all([keys.create(), keys.create()])
    expect(two).toEqual(one)
    expect(await createDeviceKeyStore(path, cipher('ours')).create()).toEqual(one)
  })

  it('says it has not read the file before it has, rather than that there is none (review of #281)', async () => {
    const path = await keysPath()
    await createDeviceKeyStore(path, cipher('ours')).create()
    const keys = createDeviceKeyStore(path, cipher('ours'))
    expect(keys.status()).toBe('unread')
    expect(keys.secrets()).toBeNull()
    expect(await keys.load()).toBe('ready')
  })

  it('makes them only when asked: loading writes nothing', async () => {
    const path = await keysPath()
    const keys = createDeviceKeyStore(path, cipher('ours'))
    expect(await keys.load()).toBe('none')
    expect(keys.secrets()).toBeNull()
    expect(await exists(path)).toBe(false)
  })

  it('hands out copies, so a caller’s changes never reach the keys kept', async () => {
    const keys = createDeviceKeyStore(await keysPath(), cipher('ours'))
    const made = await keys.create()
    const kept = b64(made.signSeed)
    made.signSeed.fill(0)
    const read = keys.secrets()
    expect(read).not.toBeNull()
    expect(b64(read?.signSeed ?? new Uint8Array())).toBe(kept)
    read?.receiveSecret.fill(0)
    expect(keys.secrets()?.receiveSecret).not.toEqual(new Uint8Array(32))
  })

  it.skipIf(process.platform === 'win32')('keeps the file to its own user (KV-257)', async () => {
    const path = await keysPath()
    await createDeviceKeyStore(path, cipher('ours')).create()
    expect((await stat(path)).mode & 0o777).toBe(0o600)
  })

  it('holds nothing when the write is refused, and makes them on the next ask', async () => {
    const path = await keysPath()
    // A folder at the temporary file's name: the write fails before anything is in place.
    await mkdir(`${path}.tmp`, { recursive: true })
    const keys = createDeviceKeyStore(path, cipher('ours'))
    await expect(keys.create()).rejects.toThrow()
    expect(keys.secrets()).toBeNull()
    expect(await keys.load()).toBe('none')
    expect(await exists(path)).toBe(false)
    await rm(`${path}.tmp`, { recursive: true })
    const made = await keys.create()
    expect(keys.secrets()).toEqual(made)
  })

  it('never writes over a file that appeared after it read, and reads it next (review of #281)', async () => {
    const path = await keysPath()
    const keys = createDeviceKeyStore(path, cipher('ours'))
    expect(await keys.load()).toBe('none')
    // Another copy of the app, or a restore, put one there in between.
    const theirs = sealedFile(JSON.stringify({ signSeed: SEED, receiveSecret: SECRET }))
    await writeFile(path, theirs, 'utf8')
    await expect(keys.create()).rejects.toThrow(/EEXIST/)
    expect(await readFile(path, 'utf8')).toBe(theirs)
    expect(await keys.load()).toBe('ready')
    expect(b64(keys.secrets()?.signSeed ?? new Uint8Array())).toBe(SEED)
  })

  it('says a key store that will not seal in words, and writes nothing (review of #281)', async () => {
    const path = await keysPath()
    const os = cipher('ours', { sealRefused: true })
    const keys = createDeviceKeyStore(path, os)
    await expect(keys.create()).rejects.toThrow(/could not be reached, so the device's keys were not made/)
    expect(await exists(path)).toBe(false)
    expect(keys.status()).toBe('none')
    // Out of reach when asked: refused before anything is sealed.
    os.s.sealRefused = false
    os.s.reachable = false
    await expect(keys.create()).rejects.toThrow(/could not be reached/)
    expect(await exists(path)).toBe(false)
  })

  it('keeps no keys that do not read back from the disk, and leaves no file (review of #281)', async () => {
    const path = await keysPath()
    const os = cipher('ours', { opensNothing: true })
    const keys = createDeviceKeyStore(path, os)
    await expect(keys.create()).rejects.toThrow(/did not read back/)
    expect(await exists(path)).toBe(false)
    expect(await exists(`${path}.tmp`)).toBe(false)
    expect(keys.secrets()).toBeNull()
    os.s.opensNothing = false
    expect(await keys.load()).toBe('none')
    await keys.create()
    expect(keys.status()).toBe('ready')
  })

  it.each([
    ['the key store will not seal', { sealRefused: true }],
    ['it seals under a key anyone could seal with', { unkeyed: true }],
    ['they do not read back', { opensNothing: true }],
  ])('overwrites the secrets it made when %s (review of #289)', async (_, state) => {
    filled.length = 0
    await expect(createDeviceKeyStore(await keysPath(), cipher('ours', state)).create()).rejects.toThrow()
    expect(filled).toHaveLength(2)
    for (const bytes of filled) expect(bytes.every((b) => b === 0)).toBe(true)
  })

  it('leaves the secrets it keeps as they were made', async () => {
    filled.length = 0
    const keys = createDeviceKeyStore(await keysPath(), cipher('ours'))
    const made = await keys.create()
    expect(filled).toHaveLength(2)
    expect(filled.map((bytes) => b64(bytes))).toEqual([b64(made.signSeed), b64(made.receiveSecret)])
    expect(made.signSeed.some((b) => b !== 0)).toBe(true)
    expect(keys.secrets()).toEqual(made)
  })

  it('removes a temporary file a crash left, before reading', async () => {
    const path = await keysPath()
    await writeFile(`${path}.tmp`, 'half a file', 'utf8')
    await createDeviceKeyStore(path, cipher('ours')).load()
    expect(await exists(`${path}.tmp`)).toBe(false)
  })
})

describe('signing for the relay client (review of #284)', () => {
  const request = { method: 'GET', path: '/v1/deliveries', at: 1, nonce: 'n', bodyHash: 'h' }

  it('has no signer before there are keys', async () => {
    const keys = createDeviceKeyStore(await keysPath(), cipher('ours'))
    expect(keys.signer()).toBeNull()
    expect(await keys.load()).toBe('none')
    expect(keys.signer()).toBeNull()
  })

  it('signs with the keys it holds, and gives their public halves', async () => {
    const keys = createDeviceKeyStore(await keysPath(), cipher('ours'))
    const made = await keys.create()
    const signer = keys.signer()
    if (signer === null) throw new Error('no signer')
    expect(await signer.keys()).toEqual(await publicKeys(made))
    expect(await signer.sign(request)).toBe(await signRequest(made, request))
    expect(await signer.signEnding(VIEWER.key)).toBe(await signEnding(made, VIEWER.key))
  })

  it('signs with its own, whatever a caller does to the copies it was given', async () => {
    const keys = createDeviceKeyStore(await keysPath(), cipher('ours'))
    const made = await keys.create()
    const kept = { signSeed: new Uint8Array(made.signSeed), receiveSecret: new Uint8Array(made.receiveSecret) }
    made.signSeed.fill(0)
    keys.secrets()?.signSeed.fill(0)
    const signer = keys.signer()
    expect(await signer?.sign(request)).toBe(await signRequest(kept, request))
  })
})

describe('sealing for the outbox (KV-304)', () => {
  const viewer = { key: VIEWER.key, receiveKey: VIEWER.receiveKey }
  const entry = { stream: 1, previous: FIRST_LINK, record: '{"kind":"check-in"}' }

  it('has no sealer before there are keys', async () => {
    const keys = createDeviceKeyStore(await keysPath(), cipher('ours'))
    expect(keys.sealer()).toBeNull()
    expect(await keys.load()).toBe('none')
    expect(keys.sealer()).toBeNull()
  })

  it('seals with the keys it holds: what the viewer opens is signed by this device', async () => {
    const keys = createDeviceKeyStore(await keysPath(), cipher('ours'))
    const made = await keys.create()
    const sealer = keys.sealer()
    if (sealer === null) throw new Error('no sealer')
    const sealed = await sealer.seal(viewer, entry)
    expect(sealed.link).toBe((await sealEnvelope(made, viewer, entry)).link)
    expect(sealed.envelope).toMatchObject({ viewer: VIEWER.key, stream: 1 })
    await sodium.ready
    const opened = sodium.crypto_box_seal_open(
      Buffer.from(sealed.envelope.sealed, 'base64url'),
      Buffer.from(VIEWER.receiveKey, 'base64url'),
      Buffer.from(VIEWER.receiveSecret, 'hex'),
    )
    const parts = fromSealed(opened)
    if (parts === null) throw new Error('nothing sealed')
    const { signature, signed } = parts
    const signer = await publicKeys(made)
    expect(sodium.crypto_sign_verify_detached(signature, signed, Buffer.from(signer.key, 'base64url'))).toBe(true)
  })
})

describe('when the keys are not made', () => {
  it('makes none where the operating system holds no key, and writes nothing', async () => {
    const path = await keysPath()
    const keys = createDeviceKeyStore(path, cipher('ours', { holds: false }))
    expect(await keys.load()).toBe('no-key-store')
    await expect(keys.create()).rejects.toThrow(/does not share/)
    expect(await exists(path)).toBe(false)
    expect(keys.secrets()).toBeNull()
  })

  it('makes none before the operating system’s key is on disk, then makes them once it is', async () => {
    const path = await keysPath()
    const os = cipher('ours', { landed: false })
    const keys = createDeviceKeyStore(path, os)
    expect(await keys.load()).toBe('not-yet')
    await expect(keys.create()).rejects.toThrow(/not saved yet/)
    expect(await exists(path)).toBe(false)
    expect(keys.secrets()).toBeNull()
    os.s.landed = true
    expect(keys.status()).toBe('none')
    await keys.create()
    expect(keys.status()).toBe('ready')
  })

  it('makes none when the key store seals under a key anyone could seal with, and writes nothing (KV-288)', async () => {
    const path = await keysPath()
    const keys = createDeviceKeyStore(path, cipher('ours', { unkeyed: true }))
    // Said as what happened: the store was reached, and sealed under the wrong key (review of #289).
    await expect(keys.create()).rejects.toThrow(/sealed the device's keys under a fixed key, not this computer's own/)
    expect(await exists(path)).toBe(false)
    expect(keys.secrets()).toBeNull()
    expect(keys.status()).toBe('none')
  })
})

describe('a keys file that will not open', () => {
  it('is locked while the key store is out of reach, kept, and never replaced', async () => {
    const path = await keysPath()
    await createDeviceKeyStore(path, cipher('ours')).create()
    const before = await readFile(path, 'utf8')
    const keys = createDeviceKeyStore(path, cipher('ours', { reachable: false }))
    expect(await keys.load()).toBe('locked')
    await expect(keys.create()).rejects.toThrow(/close Kinvue and open it again/)
    expect(keys.secrets()).toBeNull()
    expect(await readFile(path, 'utf8')).toBe(before)
  })

  it('is read again while locked, and found once the key store is back (review of #281)', async () => {
    const path = await keysPath()
    const made = await createDeviceKeyStore(path, cipher('ours')).create()
    const os = cipher('ours', { reachable: false })
    const keys = createDeviceKeyStore(path, os)
    expect(await keys.load()).toBe('locked')
    os.s.reachable = true
    expect(await keys.load()).toBe('ready')
    expect(keys.secrets()).toEqual(made)
    // And by `create`, which reads before it decides.
    const again = createDeviceKeyStore(path, cipher('ours', { reachable: false }))
    expect(await again.load()).toBe('locked')
    const back = cipher('ours')
    const later = createDeviceKeyStore(path, back)
    expect(await later.create()).toEqual(made)
  })

  it('is not read again once it is lost: that does not pass', async () => {
    const path = await keysPath()
    await writeFile(path, 'nope', 'utf8')
    const keys = createDeviceKeyStore(path, cipher('ours'))
    expect(await keys.load()).toBe('lost')
    await writeFile(path, sealedFile(JSON.stringify({ signSeed: SEED, receiveSecret: SECRET })), 'utf8')
    expect(await keys.load()).toBe('lost')
  })

  it.each([
    ['sealed under another key', (theirs: string) => theirs],
    ['damaged', () => 'nope'],
    ['holding something else', () => '7'],
    ['from no version', () => JSON.stringify({ sealed: 'x' })],
    ['holding no keys', () => sealedFile('{}')],
    ['sealed under a key any install holds', () => JSON.stringify({ version: 1, sealed: 'djEwOng=' })],
  ])('is lost %s: set aside whole, and new keys are then made (KV-357)', async (_, text) => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const path = await keysPath()
    await createDeviceKeyStore(path, cipher('theirs')).create()
    const before = text(await readFile(path, 'utf8'))
    await writeFile(path, before, 'utf8')
    const keys = createDeviceKeyStore(path, cipher('ours'))
    expect(await keys.load()).toBe('lost')
    const folder = await mkdtemp(join(dirname(path), 'aside-'))
    await keys.setAside(folder)
    expect(await readFile(join(folder, basename(path)), 'utf8')).toBe(before)
    expect(keys.status()).toBe('none')
    await keys.create()
    expect(keys.status()).toBe('ready')
  })

  it.each([
    ['the key store is out of reach', { reachable: false }, null],
    ['no key is held here now, which another start may hold', { holds: false }, null],
    ['a prompt dismissed looks the same (macOS)', { lockedLooksLikeForeign: true }, null],
    ['it is damaged, and no key is held here to make new ones with', { holds: false }, 'nope'],
    ['a newer version wrote it', {}, JSON.stringify({ version: 2, sealed: 'x' })],
  ])('is not lost where %s, and is not set aside (KV-357)', async (_, state, text) => {
    const path = await keysPath()
    await createDeviceKeyStore(path, cipher('theirs')).create()
    if (text !== null) await writeFile(path, text, 'utf8')
    const before = await readFile(path, 'utf8')
    const keys = createDeviceKeyStore(path, cipher('ours', state))
    expect(await keys.load()).not.toBe('lost')
    await expect(keys.setAside(dirname(path))).rejects.toThrow(/may still open/)
    expect(await readFile(path, 'utf8')).toBe(before)
  })

  it('is read again when asked whether it is lost still, and opened keys are kept as held (review of #358)', async () => {
    const path = await keysPath()
    const made = await createDeviceKeyStore(path, cipher('ours')).create()
    const written = await readFile(path, 'utf8')
    await writeFile(path, 'nope', 'utf8')
    const keys = createDeviceKeyStore(path, cipher('ours'))
    expect(await keys.recheck()).toBe('lost')
    await writeFile(path, written, 'utf8')
    expect(await keys.recheck()).toBe('ready')
    await writeFile(path, 'nope', 'utf8')
    expect(await keys.recheck()).toBe('ready')
    expect(keys.secrets()).toEqual(made)
  })

  it('is not lost once a key store that answered is out of reach again (KV-357)', async () => {
    const path = await keysPath()
    await writeFile(path, 'nope', 'utf8')
    const os = cipher('ours')
    const keys = createDeviceKeyStore(path, os)
    expect(await keys.load()).toBe('lost')
    os.s.reachable = false
    expect(await keys.load()).toBe('unreadable')
    os.s.reachable = true
    expect(await keys.load()).toBe('lost')
  })

  it('keeps keys that open, held as they were, when asked to set them aside (KV-357)', async () => {
    const path = await keysPath()
    const keys = createDeviceKeyStore(path, cipher('ours'))
    const made = await keys.create()
    await expect(keys.setAside(dirname(path))).rejects.toThrow(/may still open/)
    expect(keys.secrets()).toEqual(made)
  })

  it('reads a file that will not open as locked where a locked store can look foreign (macOS)', async () => {
    const path = await keysPath()
    await createDeviceKeyStore(path, cipher('ours')).create()
    const before = await readFile(path, 'utf8')
    const keys = createDeviceKeyStore(path, cipher('theirs', { lockedLooksLikeForeign: true }))
    expect(await keys.load()).toBe('locked')
    await expect(keys.create()).rejects.toThrow(/close Kinvue and open it again/)
    expect(await readFile(path, 'utf8')).toBe(before)
  })

  // POSIX only: a mode that refuses its own user, as a file another account restored
  // may. The same answer as Windows gives for a file a scanner or a backup agent holds.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'is locked when it cannot be read for a reason that may pass',
    async () => {
      const path = await keysPath()
      await createDeviceKeyStore(path, cipher('ours')).create()
      // The folder, not the file: the store gives a file back to its own user as it
      // reads (`keepToOwnUser`), and nothing it does can open a folder that refuses it.
      const folder = dirname(path)
      await chmod(folder, 0o000)
      try {
        const keys = createDeviceKeyStore(path, cipher('ours'))
        expect(await keys.load()).toBe('locked')
        await chmod(folder, 0o700)
        expect(await keys.load()).toBe('ready')
      } finally {
        await chmod(folder, 0o700)
      }
    },
  )

  // POSIX only: Windows answers a path under a file as missing.
  it.skipIf(process.platform === 'win32')(
    'is unreadable when its name is under a file, which no read will ever open',
    async () => {
      const file = await keysPath()
      await writeFile(file, 'a file', 'utf8')
      expect(await createDeviceKeyStore(join(file, 'keys.json'), cipher('ours')).load()).toBe(
        'unreadable',
      )
    },
  )

  it('is unreadable, not lost, where a newer version wrote it, which opens it still', async () => {
    const path = await keysPath()
    const written = sealedFile(JSON.stringify({ signSeed: SEED, receiveSecret: SECRET }), 2)
    await writeFile(path, written, 'utf8')
    const keys = createDeviceKeyStore(path, cipher('ours'))
    expect(await keys.load()).toBe('unreadable')
    await expect(keys.create()).rejects.toThrow(/not replaced/)
    expect(await readFile(path, 'utf8')).toBe(written)
  })

  it('is unreadable when a folder is at its name, which no read will ever open (review of #281)', async () => {
    const path = await keysPath()
    await mkdir(path, { recursive: true })
    const keys = createDeviceKeyStore(path, cipher('ours'))
    expect(await keys.load()).toBe('unreadable')
    await expect(keys.create()).rejects.toThrow(/not replaced/)
  })

  it('is unreadable where the operating system holds no key, kept as it is, and never replaced (KV-288)', async () => {
    const path = await keysPath()
    const written = sealedFile(JSON.stringify({ signSeed: SEED, receiveSecret: SECRET }))
    await writeFile(path, written, 'utf8')
    const keys = createDeviceKeyStore(path, cipher('ours', { holds: false }))
    expect(await keys.load()).toBe('unreadable')
    await expect(keys.create()).rejects.toThrow(/not replaced/)
    expect(keys.secrets()).toBeNull()
    expect(keys.signer()).toBeNull()
    expect(keys.sealer()).toBeNull()
    expect(await readFile(path, 'utf8')).toBe(written)
  })

  it('is locked, not unreadable, when the key store was out of reach at start (review of #289)', async () => {
    // `OsCipher` asks the same call for both, once at start and again when reading: out of
    // reach then holds no key and is not reachable now.
    const path = await keysPath()
    const written = sealedFile(JSON.stringify({ signSeed: SEED, receiveSecret: SECRET }))
    await writeFile(path, written, 'utf8')
    const keys = createDeviceKeyStore(path, cipher('ours', { holds: false, reachable: false }))
    expect(await keys.load()).toBe('locked')
    await expect(keys.create()).rejects.toThrow(/close Kinvue and open it again/)
    expect(await readFile(path, 'utf8')).toBe(written)
  })

  it.each([
    ['sealed with another key', () => JSON.stringify({ version: 1, sealed: sealedBy('theirs', '{}') })],
    // Secrets that would be ready under `v11`: the seal alone is what is refused.
    [
      'sealed under a key anyone could seal with (Linux’s `v10`, KV-288)',
      () =>
        JSON.stringify({
          version: 1,
          sealed: Buffer.from(`v10:ours:${JSON.stringify({ signSeed: SEED, receiveSecret: SECRET })}`).toString('base64'),
        }),
    ],
    // Not `v10`, and still not the operating system's mark (review of #289).
    [
      'sealed with no mark at all',
      () =>
        JSON.stringify({
          version: 1,
          sealed: Buffer.from(`ours:${JSON.stringify({ signSeed: SEED, receiveSecret: SECRET })}`).toString('base64'),
        }),
    ],
    ['not JSON', () => 'nope'],
    ['JSON but not an object', () => '7'],
    ['of no version there ever was', () => sealedFile(JSON.stringify({ signSeed: SEED, receiveSecret: SECRET }), 0)],
    ['with nothing sealed', () => JSON.stringify({ version: 1 })],
    ['kept plain', () => JSON.stringify({ version: 1, plain: { signSeed: SEED, receiveSecret: SECRET } })],
    ['opening to something not JSON', () => sealedFile('nope')],
    ['opening to something not an object', () => sealedFile('null')],
    ['without its receiving secret', () => sealedFile(JSON.stringify({ signSeed: SEED }))],
    ['without its signing seed', () => sealedFile(JSON.stringify({ receiveSecret: SECRET }))],
    // Spelled the one way their bytes are, so only their length is wrong.
    ['with a secret too short', () => sealedFile(JSON.stringify({ signSeed: b64(new Uint8Array(31)), receiveSecret: SECRET }))],
    ['with a secret too long', () => sealedFile(JSON.stringify({ signSeed: SEED, receiveSecret: b64(new Uint8Array(33)) }))],
    ['with a secret spelled another way', () => sealedFile(JSON.stringify({ signSeed: SEED, receiveSecret: `${SECRET.slice(0, -1)}D` }))],
  ])('is lost %s, kept as it is, and never replaced', async (_, text) => {
    const path = await keysPath()
    const written = text()
    await writeFile(path, written, 'utf8')
    const keys = createDeviceKeyStore(path, cipher('ours'))
    expect(await keys.load()).toBe('lost')
    await expect(keys.create()).rejects.toThrow(/not replaced/)
    expect(keys.secrets()).toBeNull()
    expect(await readFile(path, 'utf8')).toBe(written)
  })

  it('says in the log that a file is sealed under a key anyone could seal with, apart from a damaged one (review of #289)', async () => {
    const said = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const unkeyed = await keysPath()
      const inside = JSON.stringify({ signSeed: SEED, receiveSecret: SECRET })
      await writeFile(unkeyed, JSON.stringify({ version: 1, sealed: Buffer.from(`v10:ours:${inside}`).toString('base64') }))
      expect(await createDeviceKeyStore(unkeyed, cipher('ours')).load()).toBe('lost')
      expect(said).toHaveBeenCalledTimes(1)
      expect(String(said.mock.calls[0]?.[0])).toMatch(/not sealed under this computer's own key/)
      // Nothing of what it holds is in the log.
      expect(said.mock.calls.flat().join(' ')).not.toContain(SEED)

      said.mockClear()
      const damaged = await keysPath()
      await writeFile(damaged, sealedFile('nope'))
      expect(await createDeviceKeyStore(damaged, cipher('ours')).load()).toBe('lost')
      expect(said).not.toHaveBeenCalled()
    } finally {
      said.mockRestore()
    }
  })

  it('reads a well-formed file with these secrets as ready', async () => {
    const path = await keysPath()
    await writeFile(path, sealedFile(JSON.stringify({ signSeed: SEED, receiveSecret: SECRET })), 'utf8')
    const keys = createDeviceKeyStore(path, cipher('ours'))
    expect(await keys.load()).toBe('ready')
    expect(keys.secrets()).toEqual({
      signSeed: new Uint8Array(32).fill(1),
      receiveSecret: new Uint8Array(32).fill(2),
    })
  })
})

describe('before the key store has answered (review of #384)', () => {
  it('says there is no key store once it has, not that a key is on its way', async () => {
    const os = cipher('ours', { landed: false })
    os.available = async () => (os.s.holds = false)
    expect(await createDeviceKeyStore(await keysPath(), os).load()).toBe('no-key-store')
  })
})
