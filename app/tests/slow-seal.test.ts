import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createAccessShownStore } from '../main/access-shown'
import { createApiKeyStore } from '../main/api-key'
import type { TrustCipher } from '../main/cipher'
import { createDeviceKeyStore } from '../main/device-keys'
import { createViewerStore } from '../main/device-viewers'
import { createOutboxStore } from '../main/outbox'
import { createRelayAddressStore } from '../main/relay-address'

/**
 * Two saves at once, the first one's seal the slower (KV-378). Sealing answers later since
 * Electron's synchronous methods went, so a save that did not wait its turn would be finished
 * by the one before it, and what was asked for last would be lost. The history's own is in
 * `core/tests/encryption.test.ts`.
 */

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kinvue-slow-seal-'))
})
afterEach(() => rm(dir, { recursive: true, force: true }))

/** Each seal quicker than the one before it. */
function slowing(): TrustCipher {
  let wait = 45
  return {
    holdsKey: true,
    encrypts: true,
    lockedLooksLikeForeign: false,
    available: async () => true,
    keyed: () => true,
    seal: async (text) => {
      await new Promise((done) => setTimeout(done, Math.max(0, (wait -= 15))))
      return Buffer.from(text).toString('base64')
    },
    open: async (sealed) => Buffer.from(sealed, 'base64').toString(),
  }
}

const keyOf = (n: number): string => Buffer.alloc(32, n).toString('base64url')
const ANA = { shareId: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d', key: keyOf(2) }

describe('two saves at once, the first one slower to seal', () => {
  it('keep the household’s key typed last, in use and on disk', async () => {
    const path = join(dir, 'api-key.json')
    const store = createApiKeyStore(path, slowing())
    await store.load()
    await Promise.all([store.set('ss-first-key-0000'), store.set('ss-second-key-0000')])
    const again = createApiKeyStore(path, slowing())
    await again.load()
    expect([store.current(), again.current()]).toEqual(['ss-second-key-0000', 'ss-second-key-0000'])
  })

  it('keep the relay’s address set last', async () => {
    const path = join(dir, 'relay.json')
    const store = createRelayAddressStore(path, slowing())
    await Promise.all([store.set('https://one.example'), store.set('https://two.example')])
    const again = createRelayAddressStore(path, slowing())
    await again.load()
    expect([store.address(), again.address()]).toEqual(['https://two.example', 'https://two.example'])
  })

  it('keep what both gave the outbox', async () => {
    const path = join(dir, 'outbox.json')
    const store = createOutboxStore(path, slowing())
    await Promise.all(['a', 'b'].map((id) => store.give(ANA, [{ id, message: `{"id":"${id}"}` }])))
    const again = createOutboxStore(path, slowing())
    await again.load()
    for (const s of [store, again]) {
      expect(s.streams()).toMatchObject([{ given: ['a', 'b'], entries: [{ stream: 1 }, { stream: 2 }] }])
    }
  })

  it('make one pair of sharing keys between them', async () => {
    const store = createDeviceKeyStore(join(dir, 'device-keys.json'), slowing())
    const [a, b] = await Promise.all([store.create(), store.create()])
    expect(a).toEqual(b)
  })

  it('keep both people given access on the list of who has it (review of #384)', async () => {
    const path = join(dir, 'viewers.json')
    const isPerson = async (): Promise<boolean> => true
    const store = createViewerStore(path, slowing(), { isPerson })
    await Promise.all(
      ['Ana', 'Ben'].map((name, i) =>
        store.add(
          { personId: 'pat', viewer: { key: keyOf(2 * i + 2), receiveKey: keyOf(2 * i + 3) }, name, painNote: false },
          async () => ({ from: null }),
        ),
      ),
    )
    const again = createViewerStore(path, slowing(), { isPerson })
    await again.load()
    for (const s of [store, again]) expect(s.pending()?.map((v) => v.name)).toEqual(['Ana', 'Ben'])
  })

  it('keep when the list was shown for both people', async () => {
    const path = join(dir, 'access-shown.json')
    const at = new Date('2026-12-01T10:00:00.000Z')
    const long = '2026-10-01T10:00:00.000Z'
    const list = ['pat', 'sam'].map((personId) => ({ personId, name: 'Ana', approvedAt: long }))
    const store = createAccessShownStore(path, slowing())
    await Promise.all(list.map(({ personId }) => store.mark(personId, at, list as never, at.toISOString())))
    const shown = await createAccessShownStore(path, slowing()).read()
    expect([shown('pat'), shown('sam')]).toEqual([at.toISOString(), at.toISOString()])
  })
})
