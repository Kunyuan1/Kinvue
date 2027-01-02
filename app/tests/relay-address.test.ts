import { afterEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TrustCipher } from '../main/cipher'
import { createRelayAddressStore } from '../main/relay-address'

/**
 * Where the household's relay is (KV-290), kept as the list of viewers is: sealed with the
 * operating system's own key, read only when it is, and never written over a file that
 * will not open. With a stand-in cipher that marks its own seals `v11:`, as Linux's
 * keyring does, and opens any seal whatever its mark.
 */

function cipher(
  name: string,
  state: {
    holds?: boolean
    landed?: boolean
    reachable?: boolean
    lockedLooksLikeForeign?: boolean
    sealRefused?: boolean
    /** Seals under a key anyone could seal with, marked as Linux's `v10`. */
    unkeyed?: boolean
  } = {},
) {
  const s = {
    holds: true,
    landed: true,
    reachable: true,
    lockedLooksLikeForeign: false,
    sealRefused: false,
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
      const text = Buffer.from(sealed, 'base64').toString().replace(/^v1[01]:/, '')
      if (!text.startsWith(`${name}:`)) throw new Error('not this key')
      return text.slice(name.length + 1)
    },
    keyed: (sealed) => Buffer.from(sealed, 'base64').toString().startsWith('v11:'),
  }
  return c
}

const dirs: string[] = []
async function addressPath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'kinvue-relay-address-'))
  dirs.push(dir)
  return join(dir, 'relay.json')
}
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })))
})

const exists = (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    () => false,
  )

/** What `cipher(name)` seals `text` to, without waiting for it. */
const sealedBy = (name: string, text: string): string =>
  Buffer.from(`v11:${name}:${text}`).toString('base64')

/** A file as `cipher('ours')` would seal `inside`, marked `mark`. */
const sealedFile = (inside: unknown, mark = 'v11', version: unknown = 1): string =>
  JSON.stringify({
    version,
    sealed: Buffer.from(`${mark}:ours:${JSON.stringify(inside)}`).toString('base64'),
  })

const RELAY = 'https://relay.example'

describe('keeping the relay’s address', () => {
  it('has none until one is set, then keeps its origin, sealed', async () => {
    const path = await addressPath()
    const store = createRelayAddressStore(path, cipher('ours'))
    expect(await store.load()).toBe('none')
    expect(store.address()).toBeNull()
    expect(await store.set('  https://relay.example/  ')).toBe(RELAY)
    expect(store.status()).toBe('ready')
    expect(store.address()).toBe(RELAY)
    const text = await readFile(path, 'utf8')
    expect(text).not.toContain('relay.example')
    const file = JSON.parse(text) as { version: number; sealed: string }
    expect(file.version).toBe(1)
    expect(JSON.parse(await cipher('ours').open(file.sealed))).toEqual({ address: RELAY })
  })

  it('reads the same address back after a restart', async () => {
    const path = await addressPath()
    await createRelayAddressStore(path, cipher('ours')).set(RELAY)
    const again = createRelayAddressStore(path, cipher('ours'))
    expect(await again.load()).toBe('ready')
    expect(again.address()).toBe(RELAY)
  })

  it('replaces one address with another, written whole', async () => {
    const path = await addressPath()
    const store = createRelayAddressStore(path, cipher('ours'))
    await store.set(RELAY)
    await store.set('https://other.example')
    expect(store.address()).toBe('https://other.example')
    expect(await createRelayAddressStore(path, cipher('ours')).load()).toBe('ready')
  })

  it('refuses what is not a relay’s address, in addressProblem’s words, and writes nothing', async () => {
    const path = await addressPath()
    const store = createRelayAddressStore(path, cipher('ours'))
    await expect(store.set('relay.example')).rejects.toThrow(/not a web address/)
    await expect(store.set('http://relay.example')).rejects.toThrow(/https:\/\//)
    await expect(store.set('https://relay.example/path')).rejects.toThrow(/its name alone/)
    expect(await exists(path)).toBe(false)
    // Refused before the file is read: an address that is not one touches nothing.
    expect(await store.load()).toBe('none')
  })

  it.each([
    ['the operating system holds no key', { holds: false }, /keeps no key/],
    ['its key is not on disk yet', { landed: false }, /not saved yet/],
    ['the key store will not seal', { sealRefused: true }, /could not be reached/],
    ['the key store is out of reach', { reachable: false }, /could not be reached/],
    ['the key store seals under a key anyone could open', { unkeyed: true }, /fixed key, not this computer's own/],
  ])('keeps nothing where %s, and says why', async (_, state, words) => {
    const path = await addressPath()
    const store = createRelayAddressStore(path, cipher('ours', state))
    await expect(store.set(RELAY)).rejects.toThrow(words)
    expect(await exists(path)).toBe(false)
    expect(store.address()).toBeNull()
  })
})

describe('an address file that will not open', () => {
  it.each([
    ['sealed under a key anyone could seal with (`v10`)', () => sealedFile({ address: RELAY }, 'v10')],
    ['sealed with no mark at all', () => JSON.stringify({ version: 1, sealed: Buffer.from(`ours:${JSON.stringify({ address: RELAY })}`).toString('base64') })],
    ['sealed with another key', () => JSON.stringify({ version: 1, sealed: sealedBy('theirs', JSON.stringify({ address: RELAY })) })],
    ['not JSON', () => 'nope'],
    ['of another version', () => sealedFile({ address: RELAY }, 'v11', 2)],
    ['kept plain', () => JSON.stringify({ version: 1, address: RELAY })],
    ['opening to something not JSON', () => JSON.stringify({ version: 1, sealed: sealedBy('ours', 'nope') })],
    ['opening to no address', () => sealedFile({ relay: RELAY })],
    ['opening to an empty address', () => sealedFile({ address: '' })],
  ])('is unreadable %s, kept as it is, and never replaced', async (_, text) => {
    const path = await addressPath()
    const written = text()
    await writeFile(path, written, 'utf8')
    const store = createRelayAddressStore(path, cipher('ours'))
    expect(await store.load()).toBe('unreadable')
    expect(store.address()).toBeNull()
    await expect(store.set(RELAY)).rejects.toThrow(/not replaced/)
    expect(await readFile(path, 'utf8')).toBe(written)
  })

  it('is unreadable where the operating system holds no key: anyone could have written it', async () => {
    const path = await addressPath()
    await writeFile(path, sealedFile({ address: RELAY }))
    const store = createRelayAddressStore(path, cipher('ours', { holds: false }))
    expect(await store.load()).toBe('unreadable')
  })

  it('is locked while the key store is out of reach, read again, and found once it is back', async () => {
    const path = await addressPath()
    await writeFile(path, sealedFile({ address: RELAY }))
    // Out of reach at start: `OsCipher` then holds no key for now, either.
    const os = cipher('ours', { holds: false, reachable: false })
    const store = createRelayAddressStore(path, os)
    expect(await store.load()).toBe('locked')
    await expect(store.set('https://other.example')).rejects.toThrow(/close Kinvue and open it again/)
    os.s.holds = true
    os.s.reachable = true
    expect(await store.load()).toBe('ready')
    expect(store.address()).toBe(RELAY)
  })

  it('reads a file that will not open as locked where a locked store can look foreign (macOS)', async () => {
    const path = await addressPath()
    await writeFile(path, JSON.stringify({ version: 1, sealed: sealedBy('theirs', '{}') }))
    const store = createRelayAddressStore(path, cipher('ours', { lockedLooksLikeForeign: true }))
    expect(await store.load()).toBe('locked')
  })

  it('is unreadable when a folder is at its name', async () => {
    const path = await addressPath()
    await mkdir(path, { recursive: true })
    expect(await createRelayAddressStore(path, cipher('ours')).load()).toBe('unreadable')
  })

  it('reads an address only as text, so a rule that moved between builds does not lose it', async () => {
    const path = await addressPath()
    // Refused by `addressProblem` now: kept, and said when it is used (`sharing.ts`).
    await writeFile(path, sealedFile({ address: 'http://relay.example' }))
    const store = createRelayAddressStore(path, cipher('ours'))
    expect(await store.load()).toBe('ready')
    expect(store.address()).toBe('http://relay.example')
  })
})

describe('before the key store has answered (review of #384)', () => {
  it('refuses an address because no key is held, not as one to try again in a minute', async () => {
    const os = cipher('ours', { landed: false })
    os.available = async () => (os.s.holds = false)
    const store = createRelayAddressStore(await addressPath(), os)
    await expect(store.set('https://relay.example')).rejects.toThrow(/keeps no key/)
  })
})
