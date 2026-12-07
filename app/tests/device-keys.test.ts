import { afterEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDeviceKeyStore, type DeviceKeysCipher } from '../main/device-keys'
import { publicKeys } from '../main/envelope-seal'

/**
 * The check-in device's own keys (KV-280), with a stand-in for the operating system's
 * cipher whose readiness the test controls, as `api-key.test.ts` has: whether it holds a
 * key at all, whether that key is on disk yet, whether it can be reached now.
 */

function cipher(
  name: string,
  state: { holds?: boolean; landed?: boolean; reachable?: boolean } = {},
) {
  const s = { holds: true, landed: true, reachable: true, ...state }
  const c: DeviceKeysCipher & { s: typeof s } = {
    s,
    get holdsKey() {
      return s.holds
    },
    get encrypts() {
      return s.holds && s.landed
    },
    available: () => s.reachable,
    lockedLooksLikeForeign: false,
    seal: (text) => Buffer.from(`${name}:${text}`).toString('base64'),
    open: (sealed) => {
      const text = Buffer.from(sealed, 'base64').toString()
      if (!text.startsWith(`${name}:`)) throw new Error('not this key')
      return text.slice(name.length + 1)
    },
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
    expect(keys.status()).toBe('none')
    expect(keys.secrets()).toBeNull()
    expect(await exists(path)).toBe(false)
    await rm(`${path}.tmp`, { recursive: true })
    const made = await keys.create()
    expect(keys.secrets()).toEqual(made)
  })

  it('removes a temporary file a crash left, before reading', async () => {
    const path = await keysPath()
    await writeFile(`${path}.tmp`, 'half a file', 'utf8')
    await createDeviceKeyStore(path, cipher('ours')).load()
    expect(await exists(`${path}.tmp`)).toBe(false)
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
})

describe('a keys file that will not open', () => {
  it('is locked while the key store is out of reach, kept, and never replaced', async () => {
    const path = await keysPath()
    await createDeviceKeyStore(path, cipher('ours')).create()
    const before = await readFile(path, 'utf8')
    const keys = createDeviceKeyStore(path, cipher('ours', { reachable: false }))
    expect(await keys.load()).toBe('locked')
    await expect(keys.create()).rejects.toThrow(/read again next start/)
    expect(keys.secrets()).toBeNull()
    expect(await readFile(path, 'utf8')).toBe(before)
  })

  it('is read once: a key store that comes back is asked again next start, not mid-run', async () => {
    const path = await keysPath()
    await createDeviceKeyStore(path, cipher('ours')).create()
    const os = cipher('ours', { reachable: false })
    const keys = createDeviceKeyStore(path, os)
    expect(await keys.load()).toBe('locked')
    os.s.reachable = true
    expect(await keys.load()).toBe('locked')
    await expect(keys.create()).rejects.toThrow(/read again next start/)
    expect(await createDeviceKeyStore(path, os).load()).toBe('ready')
  })

  it('is locked when it cannot be read for any reason but being missing', async () => {
    const path = await keysPath()
    // A folder at the file's name: reading it fails, and not as missing.
    await mkdir(path, { recursive: true })
    expect(await createDeviceKeyStore(path, cipher('ours')).load()).toBe('locked')
  })

  it.each([
    ['sealed with another key', () => JSON.stringify({ version: 1, sealed: cipher('theirs').seal('{}') })],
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
