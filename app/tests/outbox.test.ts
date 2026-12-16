import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FIRST_LINK, MAX_SIGNED_BYTES } from '@kinvue/core/sync/envelope'
import type { TrustCipher } from '../main/cipher'
import { linkOf } from '../main/envelope-seal'
import { createOutboxStore, type Stream } from '../main/outbox'

/**
 * The outbox's streams (KV-302), with a stand-in for the operating system's cipher, as
 * `device-viewers.test.ts` has.
 */

function cipher(
  name: string,
  state: { holds?: boolean; landed?: boolean; reachable?: boolean; sealRefused?: boolean; unkeyed?: boolean } = {},
) {
  const s = { holds: true, landed: true, reachable: true, sealRefused: false, unkeyed: false, ...state }
  const c: TrustCipher & { s: typeof s } = {
    s,
    get holdsKey() {
      return s.holds
    },
    get encrypts() {
      return s.holds && s.landed
    },
    available: () => s.reachable,
    lockedLooksLikeForeign: false,
    seal: (text) => {
      if (s.sealRefused) throw new Error('Error while encrypting the text provided to encryptString.')
      return Buffer.from(`${s.unkeyed ? 'v10:' : ''}${name}:${text}`).toString('base64')
    },
    open: (sealed) => {
      const text = Buffer.from(sealed, 'base64').toString().replace(/^v10:/, '')
      if (!text.startsWith(`${name}:`)) throw new Error('not this key')
      return text.slice(name.length + 1)
    },
    keyed: (sealed) => !Buffer.from(sealed, 'base64').toString().startsWith('v10:'),
  }
  return c
}

const dirs: string[] = []
async function outboxPath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'kinvue-outbox-'))
  dirs.push(dir)
  return join(dir, 'outbox.json')
}
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })))
})

const keyOf = (n: number): string => Buffer.alloc(32, n).toString('base64url')
const ANA = { shareId: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d', key: keyOf(2) }
const BEN = { shareId: '1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e', key: keyOf(4) }
const items = (...ids: string[]) => ids.map((id) => ({ id, message: `{"kind":"check-in","id":"${id}"}` }))

/** A file as `cipher('ours')` would seal `inside`. */
const sealedFile = (inside: unknown, version: unknown = 1): string =>
  JSON.stringify({ version, sealed: cipher('ours').seal(JSON.stringify(inside)) })

/** Each entry's link, worked out again: the chain as a viewer would check it. */
function checkChain(stream: Stream): void {
  let link = stream.entries[0]?.stream === 1 ? FIRST_LINK : stream.entries[0]?.previous
  for (const entry of stream.entries) {
    expect(entry.previous).toBe(link)
    link = linkOf({ viewer: stream.viewer, ...entry })
  }
  if (stream.entries.length > 0) expect(stream.link).toBe(link)
}

describe('giving a stream its check-ins', () => {
  it('opens a stream at 1, linked from FIRST_LINK, each entry naming the one before', async () => {
    const store = createOutboxStore(await outboxPath(), cipher('ours'))
    expect(await store.load()).toBe('ready')
    expect(store.streams()).toEqual([])
    expect(await store.give(ANA, items('a', 'b', 'c'))).toEqual({ given: 3, skipped: [] })
    const [stream] = store.streams()!
    expect(stream).toMatchObject({ shareId: ANA.shareId, viewer: ANA.key, next: 4, acknowledged: 0 })
    expect(stream!.given).toEqual(['a', 'b', 'c'])
    expect(stream!.entries.map((e) => [e.stream, e.record])).toEqual(items('a', 'b', 'c').map((x, i) => [i + 1, x.message]))
    expect(stream!.entries[0]!.previous).toBe(FIRST_LINK)
    checkChain(stream!)
  })

  it('gives nothing twice, and writes nothing when there is nothing new', async () => {
    const path = await outboxPath()
    const store = createOutboxStore(path, cipher('ours'))
    await store.give(ANA, items('a', 'b'))
    const before = await readFile(path, 'utf8')
    expect(await store.give(ANA, items('a', 'b'))).toEqual({ given: 0, skipped: [] })
    expect(await readFile(path, 'utf8')).toBe(before)
    // A new one among old ones goes on the end, once.
    expect(await store.give(ANA, items('a', 'c', 'b', 'c'))).toEqual({ given: 1, skipped: [] })
    const [stream] = store.streams()!
    expect(stream!.given).toEqual(['a', 'b', 'c'])
    expect(stream!.next).toBe(4)
    checkChain(stream!)
  })

  it('keeps each viewer\u2019s stream apart, linked over their own key', async () => {
    const store = createOutboxStore(await outboxPath(), cipher('ours'))
    await store.give(ANA, items('a'))
    await store.give(BEN, items('a'))
    const [ana, ben] = store.streams()!
    expect(ana!.entries[0]!.record).toBe(ben!.entries[0]!.record)
    expect(ana!.link).not.toBe(ben!.link)
    checkChain(ana!)
    checkChain(ben!)
  })

  it('is written sealed, never plain, and read back as it was kept', async () => {
    const path = await outboxPath()
    const store = createOutboxStore(path, cipher('ours'))
    await store.give(ANA, items('a', 'b'))
    const text = await readFile(path, 'utf8')
    expect(text).not.toContain('check-in')
    expect(text).not.toContain(ANA.shareId)
    expect(JSON.parse(text)).toEqual({ version: 1, sealed: expect.any(String) as unknown })
    const again = createOutboxStore(path, cipher('ours'))
    expect(await again.load()).toBe('ready')
    expect(again.streams()).toEqual(store.streams())
  })

  it('refuses keys another stream is kept under, or a stream under other keys, writing nothing', async () => {
    const path = await outboxPath()
    const store = createOutboxStore(path, cipher('ours'))
    await store.give(ANA, items('a'))
    const before = await readFile(path, 'utf8')
    await expect(store.give({ shareId: BEN.shareId, key: ANA.key }, items('b'))).rejects.toThrow(
      'Another stream is kept for that viewer.',
    )
    await expect(store.give({ shareId: ANA.shareId, key: BEN.key }, items('b'))).rejects.toThrow(
      /kept for other keys/,
    )
    await expect(store.give({ ...ANA, key: 'not a key' }, items('b'))).rejects.toThrow(/not a viewer/)
    expect(await readFile(path, 'utf8')).toBe(before)
  })

  it('leaves out a check-in too long to seal and send, gives the rest, and never tries it again (review of #303)', async () => {
    const path = await outboxPath()
    const store = createOutboxStore(path, cipher('ours'))
    await store.give(ANA, items('a'))
    const long = { id: 'long', message: 'x'.repeat(MAX_SIGNED_BYTES) }
    expect(await store.give(ANA, [...items('b'), long, ...items('c')])).toEqual({ given: 2, skipped: ['long'] })
    let [stream] = store.streams()!
    expect(stream!.given).toEqual(['a', 'b', 'c'])
    expect(stream!.skipped).toEqual(['long'])
    expect(stream!.entries.map((e) => e.stream)).toEqual([1, 2, 3])
    checkChain(stream!)
    // Asked again, it is not tried again, and nothing is written.
    const before = await readFile(path, 'utf8')
    expect(await store.give(ANA, [long, ...items('c')])).toEqual({ given: 0, skipped: [] })
    expect(await readFile(path, 'utf8')).toBe(before)
    // Kept as left out across a restart.
    const again = createOutboxStore(path, cipher('ours'))
    await again.load()
    ;[stream] = again.streams()!
    expect(stream!.skipped).toEqual(['long'])
  })

  it('writes a stream whose only change is one left out', async () => {
    const store = createOutboxStore(await outboxPath(), cipher('ours'))
    expect(await store.give(ANA, [{ id: 'long', message: 'x'.repeat(MAX_SIGNED_BYTES) }])).toEqual({
      given: 0,
      skipped: ['long'],
    })
    expect(store.streams()).toMatchObject([{ next: 1, given: [], skipped: ['long'], entries: [] }])
  })
})

describe('letting go of what was acknowledged', () => {
  it('drops entries up to the number acknowledged, and keeps the chain going from the last link', async () => {
    const store = createOutboxStore(await outboxPath(), cipher('ours'))
    await store.give(ANA, items('a', 'b', 'c'))
    const link = store.streams()![0]!.link
    await store.acknowledged(ANA.shareId, 2)
    let [stream] = store.streams()!
    expect(stream!.acknowledged).toBe(2)
    expect(stream!.entries.map((e) => e.stream)).toEqual([3])
    expect(stream!.link).toBe(link)
    expect(stream!.given).toEqual(['a', 'b', 'c'])
    await store.acknowledged(ANA.shareId, 3)
    await store.give(ANA, items('a', 'd'))
    ;[stream] = store.streams()!
    expect(stream!.entries.map((e) => [e.stream, e.previous])).toEqual([[4, link]])
    checkChain(stream!)
  })

  it('does nothing for a number acknowledged already or a stream not kept, and refuses one past what was given', async () => {
    const path = await outboxPath()
    const store = createOutboxStore(path, cipher('ours'))
    await store.give(ANA, items('a', 'b'))
    await store.acknowledged(ANA.shareId, 1)
    const before = await readFile(path, 'utf8')
    await store.acknowledged(ANA.shareId, 1)
    await store.acknowledged(BEN.shareId, 5)
    await expect(store.acknowledged(ANA.shareId, 3)).rejects.toThrow(/not given/)
    await expect(store.acknowledged(ANA.shareId, 0)).rejects.toThrow(/not a stream number/)
    expect(await readFile(path, 'utf8')).toBe(before)
  })

  it('reads back a stream with everything acknowledged', async () => {
    const path = await outboxPath()
    const store = createOutboxStore(path, cipher('ours'))
    await store.give(ANA, items('a', 'b'))
    await store.acknowledged(ANA.shareId, 2)
    const again = createOutboxStore(path, cipher('ours'))
    expect(await again.load()).toBe('ready')
    expect(again.streams()).toEqual(store.streams())
  })
})

describe('dropping streams', () => {
  it('keeps only the streams of the share ids given', async () => {
    const path = await outboxPath()
    const store = createOutboxStore(path, cipher('ours'))
    await store.give(ANA, items('a'))
    await store.give(BEN, items('a'))
    await store.keepOnly([ANA.shareId, BEN.shareId])
    const before = await readFile(path, 'utf8')
    await store.keepOnly([BEN.shareId, ANA.shareId])
    expect(await readFile(path, 'utf8')).toBe(before)
    await store.keepOnly([BEN.shareId])
    expect(store.streams()!.map((s) => s.shareId)).toEqual([BEN.shareId])
    expect(await readFile(path, 'utf8')).not.toContain(Buffer.from(ANA.shareId).toString('base64'))
  })
})

describe('an outbox that cannot be kept or read', () => {
  it('keeps none where the operating system holds no key, or before its key is saved', async () => {
    const none = createOutboxStore(await outboxPath(), cipher('ours', { holds: false }))
    expect(await none.load()).toBe('no-key-store')
    await expect(none.give(ANA, items('a'))).rejects.toThrow(/keeps no outbox/)
    const early = createOutboxStore(await outboxPath(), cipher('ours', { landed: false }))
    expect(await early.load()).toBe('not-yet')
    await expect(early.give(ANA, items('a'))).rejects.toThrow(/not saved yet/)
    expect(early.streams()).toEqual([])
  })

  it('is locked while the key store is out of reach, and read once it is back', async () => {
    const path = await outboxPath()
    await createOutboxStore(path, cipher('ours')).give(ANA, items('a'))
    const c = cipher('ours', { reachable: false })
    const store = createOutboxStore(path, c)
    expect(await store.load()).toBe('locked')
    expect(store.streams()).toBeNull()
    c.s.reachable = true
    expect(await store.load()).toBe('ready')
    expect(store.streams()!.map((s) => s.given)).toEqual([['a']])
  })

  it('keeps a file that will not open as it is, and writes nothing over it', async () => {
    for (const text of [
      'not json',
      JSON.stringify({ version: 2, sealed: cipher('ours').seal('{"streams":[]}') }),
      JSON.stringify({ version: 1, sealed: cipher('theirs').seal('{"streams":[]}') }),
      sealedFile({ streams: 'none' }),
    ]) {
      const path = await outboxPath()
      await writeFile(path, text)
      const store = createOutboxStore(path, cipher('ours'))
      expect(await store.load()).toBe('unreadable')
      expect(store.streams()).toBeNull()
      await expect(store.give(ANA, items('a'))).rejects.toThrow(/will not open here/)
      await expect(store.keepOnly([])).rejects.toThrow(/will not open here/)
      expect(await readFile(path, 'utf8')).toBe(text)
    }
  })

  it('never reads a file sealed under a key any install opens, nor writes one', async () => {
    const path = await outboxPath()
    const unkeyed = cipher('ours', { unkeyed: true })
    await writeFile(path, JSON.stringify({ version: 1, sealed: unkeyed.seal('{"streams":[]}') }))
    expect(await createOutboxStore(path, cipher('ours')).load()).toBe('unreadable')
    const fresh = await outboxPath()
    const store = createOutboxStore(fresh, unkeyed)
    await expect(store.give(ANA, items('a'))).rejects.toThrow(/fixed key/)
    expect(store.streams()).toEqual([])
  })

  it('changes nothing it holds when the key store will not seal', async () => {
    const path = await outboxPath()
    const c = cipher('ours')
    const store = createOutboxStore(path, c)
    await store.give(ANA, items('a'))
    const before = await readFile(path, 'utf8')
    c.s.sealRefused = true
    await expect(store.give(ANA, items('b'))).rejects.toThrow(/could not be reached/)
    expect(store.streams()![0]!.given).toEqual(['a'])
    expect(await readFile(path, 'utf8')).toBe(before)
  })
})

describe('reading a stream whole or not at all', () => {
  /** A good stream as kept, to break one field of at a time. */
  async function good(): Promise<Stream> {
    const store = createOutboxStore(await outboxPath(), cipher('ours'))
    await store.give(ANA, items('a', 'b', 'c'))
    await store.acknowledged(ANA.shareId, 1)
    return store.streams()![0]!
  }
  const readsAs = async (streams: unknown[]): Promise<string> => {
    const path = await outboxPath()
    await writeFile(path, sealedFile({ streams }))
    return createOutboxStore(path, cipher('ours')).load()
  }

  it('reads a stream as kept', async () => {
    expect(await readsAs([await good()])).toBe('ready')
  })

  it('refuses a chain that does not hold', async () => {
    const s = await good()
    const [second, third] = s.entries
    const broken: unknown[] = [
      { ...s, entries: [third, second] },
      { ...s, entries: [second, { ...third, previous: s.link }] },
      { ...s, entries: [second, { ...third, record: 'changed' }] },
      { ...s, entries: [second, { ...third, stream: 4 }] },
      { ...s, link: FIRST_LINK },
      { ...s, entries: [second] },
      { ...s, acknowledged: 0 },
      { ...s, next: 5 },
      { ...s, viewer: BEN.key },
      { ...s, given: ['a', 'b'] },
      { ...s, given: ['a', 'a', 'b'] },
      // An id more than was numbered: that check-in would never be given (review of #303).
      { ...s, given: ['a', 'b', 'c', 'd'] },
      { ...s, skipped: ['c'] },
      { ...s, skipped: ['x', 'x'] },
      { ...s, skipped: undefined },
      { ...s, acknowledged: -1 },
      { ...s, acknowledged: 1.5 },
      { ...s, shareId: '' },
      { ...s, next: 1, acknowledged: 0, entries: [], given: [] },
    ]
    for (const stream of broken) expect(await readsAs([stream])).toBe('unreadable')
  })

  it('refuses two streams for one viewer, by share id or by key', async () => {
    const s = await good()
    expect(await readsAs([s, { ...s, viewer: BEN.key }])).toBe('unreadable')
    expect(await readsAs([s, { ...s, shareId: BEN.shareId }])).toBe('unreadable')
  })
})
