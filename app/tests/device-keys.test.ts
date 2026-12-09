import { afterEach, describe, expect, it } from 'vitest'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { TrustCipher } from '../main/cipher'
import { createDeviceKeyStore } from '../main/device-keys'
import { publicKeys, signRequest } from '../main/envelope-seal'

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
    /** Seals under a key anyone could seal with: Linux's `v10` (KV-288). */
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
    available: () => s.reachable,
    get lockedLooksLikeForeign() {
      return s.lockedLooksLikeForeign
    },
    seal: (text) => {
      if (s.sealRefused) throw new Error('Error while encrypting the text provided to encryptString.')
      return Buffer.from(`${name}:${text}`).toString('base64')
    },
    open: (sealed) => {
      // A seal marked as Linux's `v10` opens like any other: what `keyed` is there for.
      const text = Buffer.from(sealed, 'base64').toString().replace(/^v10:/, '')
      if (s.opensNothing || !text.startsWith(`${name}:`)) throw new Error('not this key')
      return text.slice(name.length + 1)
    },
    keyed: (sealed) => !s.unkeyed && !Buffer.from(sealed, 'base64').toString().startsWith('v10:'),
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

/** A keys file as `cipher('ours')` would seal `inside`. */
const sealedFile = (inside: string, version: unknown = 1): string =>
  JSON.stringify({ version, sealed: cipher('ours').seal(inside) })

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
    expect(JSON.parse(cipher('ours').open(file.sealed))).toEqual({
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
    await expect(keys.create()).rejects.toThrow(/could not be reached, so the device's keys were not made/)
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
    await expect(keys.create()).rejects.toThrow(/read again when asked/)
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

  it('is not read again once it is unreadable: that does not pass', async () => {
    const path = await keysPath()
    await writeFile(path, 'nope', 'utf8')
    const keys = createDeviceKeyStore(path, cipher('ours'))
    expect(await keys.load()).toBe('unreadable')
    await writeFile(path, sealedFile(JSON.stringify({ signSeed: SEED, receiveSecret: SECRET })), 'utf8')
    expect(await keys.load()).toBe('unreadable')
  })

  it('reads a file that will not open as locked where a locked store can look foreign (macOS)', async () => {
    const path = await keysPath()
    await createDeviceKeyStore(path, cipher('ours')).create()
    const before = await readFile(path, 'utf8')
    const keys = createDeviceKeyStore(path, cipher('theirs', { lockedLooksLikeForeign: true }))
    expect(await keys.load()).toBe('locked')
    await expect(keys.create()).rejects.toThrow(/read again when asked/)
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
    expect(await readFile(path, 'utf8')).toBe(written)
  })

  it.each([
    ['sealed with another key', () => JSON.stringify({ version: 1, sealed: cipher('theirs').seal('{}') })],
    // Secrets that would be ready under `v11`: the seal alone is what is refused.
    [
      'sealed under a key anyone could seal with (Linux’s `v10`, KV-288)',
      () =>
        JSON.stringify({
          version: 1,
          sealed: Buffer.from(`v10:ours:${JSON.stringify({ signSeed: SEED, receiveSecret: SECRET })}`).toString('base64'),
        }),
    ],
    ['not JSON', () => 'nope'],
    ['JSON but not an object', () => '7'],
    ['of another version', () => sealedFile(JSON.stringify({ signSeed: SEED, receiveSecret: SECRET }), 2)],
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
  ])('is unreadable %s, kept as it is, and never replaced', async (_, text) => {
    const path = await keysPath()
    const written = text()
    await writeFile(path, written, 'utf8')
    const keys = createDeviceKeyStore(path, cipher('ours'))
    expect(await keys.load()).toBe('unreadable')
    await expect(keys.create()).rejects.toThrow(/not replaced/)
    expect(keys.secrets()).toBeNull()
    expect(await readFile(path, 'utf8')).toBe(written)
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
