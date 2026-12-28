import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FIRST_LINK, MAX_SIGNED_BYTES } from '@kinvue/core/sync/envelope'
import type { TrustCipher } from '../main/cipher'
import { deletionMessage } from '@kinvue/core/sync/message'
import { linkOf } from '../main/envelope-seal'
import { createOutboxStore, deletionAt, LAPSED_AFTER_MS, type Stream } from '../main/outbox'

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
const sealedFile = (inside: unknown, version: unknown = 2): string =>
  JSON.stringify({ version, sealed: cipher('ours').seal(JSON.stringify(inside)) })

/** Each entry's link, worked out again: the chain as a viewer would check it. */
function checkChain(stream: Stream): void {
  let link = stream.entries[0]?.stream === 1 ? FIRST_LINK : stream.entries[0]?.previous
  for (const entry of stream.entries) {
    expect(entry.previous).toBe(link)
    link = entry.record === null ? entry.link! : linkOf({ viewer: stream.viewer, ...entry, record: entry.record })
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
    expect(JSON.parse(text)).toEqual({ version: 3, sealed: expect.any(String) as unknown })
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
      JSON.stringify({ version: 4, sealed: cipher('ours').seal('{"streams":[]}') }),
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
    const s = await good()
    const [second, third] = s.entries
    const sealedOnly = { ...s, entries: [{ ...second, sealed: 'AAAA' }, third] }
    expect(await readsAs([sealedOnly])).toBe('ready')
    const offered = { ...s, entries: [{ ...second, sealed: 'AAAA', offered: true, offeredAt: 5 }, third] }
    expect(await readsAs([offered])).toBe('ready')
    const posted = { ...s, entries: [{ ...second, sealed: 'AAAA', offered: true, offeredAt: 5, postedAt: 6 }, third] }
    expect(await readsAs([posted])).toBe('ready')
    // Offered once and sealed anew since, as a renewal leaves it.
    const resealed = { ...s, entries: [{ ...second, sealed: 'BBBB', offered: true }, third] }
    expect(await readsAs([resealed])).toBe('ready')
  })

  it('reads a version 1 file, from before anything was sent, with nothing sealed or offered (review of #305)', async () => {
    const s = await good()
    const bare = { ...s, entries: s.entries.map(({ stream, previous, record }) => ({ stream, previous, record })) }
    const path = await outboxPath()
    await writeFile(path, sealedFile({ streams: [bare] }, 1))
    const store = createOutboxStore(path, cipher('ours'))
    expect(await store.load()).toBe('ready')
    expect(store.streams()![0]!.entries.map((e) => [e.sealed, e.offered, e.offeredAt, e.postedAt])).toEqual([
      [null, false, null, null],
      [null, false, null, null],
    ])
    // Written again as this version.
    await store.give(ANA, items('d'))
    expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({ version: 3 })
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
      // A seal that is not one, or what the relay was given out of shape or out of step:
      // offered without a seal, or not offered with a time; posted without being offered
      // (KV-304; review of #305).
      { ...s, entries: [{ ...second, sealed: 'not base64url!' }, third] },
      { ...s, entries: [{ ...second, sealed: 'A'.repeat(64 * 1024 + 1) }, third] },
      { ...s, entries: [{ ...second, sealed: undefined }, third] },
      { ...s, entries: [{ ...second, offered: undefined }, third] },
      { ...s, entries: [{ ...second, offered: 'yes' }, third] },
      { ...s, entries: [{ ...second, offered: true, offeredAt: 5 }, third] },
      { ...s, entries: [{ ...second, sealed: 'AAAA', offeredAt: 5 }, third] },
      { ...s, entries: [{ ...second, sealed: 'AAAA', offered: true, offeredAt: -1 }, third] },
      { ...s, entries: [{ ...second, sealed: 'AAAA', offered: true, offeredAt: 1.5 }, third] },
      { ...s, entries: [{ ...second, sealed: 'AAAA', postedAt: 5 }, third] },
      { ...s, entries: [{ ...second, sealed: 'AAAA', offered: true, postedAt: 5 }, third] },
      { ...s, entries: [{ ...second, sealed: 'AAAA', offered: true, offeredAt: 5, postedAt: -1 }, third] },
    ]
    for (const stream of broken) expect(await readsAs([stream])).toBe('unreadable')
  })

  it('refuses two streams for one viewer, by share id or by key', async () => {
    const s = await good()
    expect(await readsAs([s, { ...s, viewer: BEN.key }])).toBe('unreadable')
    expect(await readsAs([s, { ...s, shareId: BEN.shareId }])).toBe('unreadable')
  })
})

describe('keeping each entry’s seal, and what the relay was given (KV-304)', () => {
  const sealOf = (stream: Stream, n: number, sealed: string) => {
    const e = stream.entries.find((x) => x.stream === n)!
    return { stream: n, previous: e.previous, record: e.record!, sealed }
  }

  it('keeps a seal once, notes it offered before it is posted, and keeps the first times', async () => {
    const path = await outboxPath()
    const store = createOutboxStore(path, cipher('ours'))
    await store.give(ANA, items('a', 'b'))
    const s = store.streams()![0]!
    const shape = () => store.streams()![0]!.entries.map((e) => [e.sealed, e.offered, e.offeredAt, e.postedAt])
    expect(shape()).toEqual([
      [null, false, null, null],
      [null, false, null, null],
    ])
    await store.keepSealed(ANA.shareId, [sealOf(s, 1, 'AAAA')])
    // A second seal for the same entry is not kept: every post is the bytes first made.
    await store.keepSealed(ANA.shareId, [sealOf(s, 1, 'BBBB')])
    // Only one sealed is offered, or posted.
    await store.offering(ANA.shareId, [1, 2], 1000)
    await store.posted(ANA.shareId, [1, 2], 1500)
    // Offered and posted again, as a repost after a lost answer: the first times stay, as
    // the relay's own does for bytes it already holds (review of #305).
    await store.offering(ANA.shareId, [1], 9000)
    await store.posted(ANA.shareId, [1], 9500)
    expect(shape()).toEqual([
      ['AAAA', true, 1000, 1500],
      [null, false, null, null],
    ])
    const again = createOutboxStore(path, cipher('ours'))
    await again.load()
    expect(again.streams()![0]!.entries[0]).toMatchObject({ sealed: 'AAAA', offered: true, offeredAt: 1000, postedAt: 1500 })
  })

  it('takes a renewed seal in place of the kept one, with no times, and still offered', async () => {
    const store = createOutboxStore(await outboxPath(), cipher('ours'))
    await store.give(ANA, items('a'))
    const s = store.streams()![0]!
    await store.keepSealed(ANA.shareId, [sealOf(s, 1, 'AAAA')])
    await store.offering(ANA.shareId, [1], 1000)
    await store.posted(ANA.shareId, [1], 1000)
    await store.keepSealed(ANA.shareId, [{ ...sealOf(s, 1, 'BBBB'), renewed: true }])
    expect(store.streams()![0]!.entries[0]).toMatchObject({ sealed: 'BBBB', offered: true, offeredAt: null, postedAt: null })
  })

  it('keeps no seal made over what the entry no longer says (review of #305)', async () => {
    const store = createOutboxStore(await outboxPath(), cipher('ours'))
    await store.give(ANA, items('a', 'b', 'c'))
    const s = store.streams()![0]!
    // Sealed as 3 was; then 2 is taken out, and 3 is now 2 under another link.
    await store.withdraw(ANA.shareId, ['b'])
    await store.keepSealed(ANA.shareId, [sealOf(s, 2, 'AAAA'), sealOf(s, 3, 'BBBB')])
    expect(store.streams()![0]!.entries.map((e) => e.sealed)).toEqual([null, null])
  })

  it('refuses a seal that is not one, writing nothing, and ignores entries it does not hold', async () => {
    const path = await outboxPath()
    const store = createOutboxStore(path, cipher('ours'))
    await store.give(ANA, items('a'))
    const s = store.streams()![0]!
    const before = await readFile(path, 'utf8')
    await expect(store.keepSealed(ANA.shareId, [sealOf(s, 1, 'no good!')])).rejects.toThrow(/not a sealed/)
    await expect(store.keepSealed(ANA.shareId, [{ ...sealOf(s, 1, 'AAAA'), stream: 0 }])).rejects.toThrow(/not a sealed/)
    await store.keepSealed(ANA.shareId, [{ ...sealOf(s, 1, 'AAAA'), stream: 9 }])
    await store.keepSealed(BEN.shareId, [sealOf(s, 1, 'AAAA')])
    await expect(store.offering(ANA.shareId, [1], -1)).rejects.toThrow(/not a time/)
    await expect(store.posted(ANA.shareId, [1], -1)).rejects.toThrow(/not a time/)
    expect(await readFile(path, 'utf8')).toBe(before)
  })
})

describe('taking out a check-in deleted before it was ever offered to the relay (KV-304; review of #305)', () => {
  /** A stream with entries 1 to `offered` sealed and offered, the rest neither. */
  async function withOffered(ids: string[], offered: number) {
    const path = await outboxPath()
    const store = createOutboxStore(path, cipher('ours'))
    await store.give(ANA, items(...ids))
    const s = store.streams()![0]!
    const first = s.entries.slice(0, offered)
    await store.keepSealed(ANA.shareId, first.map((e) => ({ stream: e.stream, previous: e.previous, record: e.record!, sealed: 'AAAA' })))
    await store.offering(ANA.shareId, first.map((e) => e.stream), 1000)
    return { store, path }
  }

  it('takes it out and numbers again what came after, as if it had never been given', async () => {
    const { store } = await withOffered(['a', 'b', 'c', 'd'], 1)
    const was = store.streams()![0]!
    expect(await store.withdraw(ANA.shareId, ['b'])).toBe(1)
    const now = store.streams()![0]!
    checkChain(now)
    expect(now.entries.map((e) => e.stream)).toEqual([1, 2, 3])
    expect(now.entries.map((e) => e.record)).toEqual([was.entries[0]!.record, was.entries[2]!.record, was.entries[3]!.record])
    expect(now.given).toEqual(['a', 'c', 'd'])
    expect(now.next).toBe(4)
    // What was offered is as it was; nothing after it is sealed or offered.
    expect(now.entries[0]).toEqual(was.entries[0])
    expect(now.entries.slice(1).map((e) => [e.sealed, e.offered])).toEqual([
      [null, false],
      [null, false],
    ])
  })

  it('never changes an entry offered, nor one before an entry offered', async () => {
    const { store, path } = await withOffered(['a', 'b', 'c', 'd'], 3)
    const before = await readFile(path, 'utf8')
    // b and c were offered, so the phone may hold them: left as they are.
    expect(await store.withdraw(ANA.shareId, ['b', 'c'])).toBe(0)
    expect(await readFile(path, 'utf8')).toBe(before)
    // d never was: it goes, alone.
    expect(await store.withdraw(ANA.shareId, ['b', 'd'])).toBe(1)
    const now = store.streams()![0]!
    expect(now.given).toEqual(['a', 'b', 'c'])
    expect(now.entries.every((e) => e.sealed === 'AAAA')).toBe(true)
    checkChain(now)
  })

  it('keeps one offered whose answer was lost: the relay may hold it all the same', async () => {
    const { store } = await withOffered(['a', 'b'], 2)
    expect(store.streams()![0]!.entries.map((e) => e.postedAt)).toEqual([null, null])
    expect(await store.withdraw(ANA.shareId, ['b'])).toBe(0)
  })

  it('takes out several, the last included, and the next given links from the new last link', async () => {
    const { store } = await withOffered(['a', 'b', 'c'], 0)
    expect(await store.withdraw(ANA.shareId, ['a', 'c', 'x'])).toBe(2)
    expect(store.streams()![0]!.given).toEqual(['b'])
    await store.give(ANA, items('d'))
    const now = store.streams()![0]!
    checkChain(now)
    expect(now.entries.map((e) => e.stream)).toEqual([1, 2])
    expect(now.given).toEqual(['b', 'd'])
  })

  it('takes out every one, leaving the stream where its acknowledged part ends', async () => {
    const { store } = await withOffered(['a', 'b', 'c'], 0)
    await store.acknowledged(ANA.shareId, 1)
    const link = store.streams()![0]!.entries[0]!.previous
    expect(await store.withdraw(ANA.shareId, ['b', 'c'])).toBe(2)
    const now = store.streams()![0]!
    expect([now.next, now.acknowledged, now.entries.length, now.link]).toEqual([2, 1, 0, link])
    expect(now.given).toEqual(['a'])
  })

  it('cannot reach what was acknowledged, writes nothing when nothing changes, and takes out once', async () => {
    const path = await outboxPath()
    const store = createOutboxStore(path, cipher('ours'))
    await store.give(ANA, items('a', 'b'))
    await store.acknowledged(ANA.shareId, 1)
    const before = await readFile(path, 'utf8')
    expect(await store.withdraw(ANA.shareId, ['a'])).toBe(0)
    expect(await store.withdraw(BEN.shareId, ['b'])).toBe(0)
    expect(await readFile(path, 'utf8')).toBe(before)
    expect(await store.withdraw(ANA.shareId, ['b'])).toBe(1)
    const after = await readFile(path, 'utf8')
    expect(await store.withdraw(ANA.shareId, ['b'])).toBe(0)
    expect(await readFile(path, 'utf8')).toBe(after)
  })

  it('reads back a stream with entries taken out as kept', async () => {
    const path = await outboxPath()
    const store = createOutboxStore(path, cipher('ours'))
    await store.give(ANA, items('a', 'b', 'c'))
    await store.withdraw(ANA.shareId, ['b'])
    const again = createOutboxStore(path, cipher('ours'))
    expect(await again.load()).toBe('ready')
    expect(again.streams()).toEqual(store.streams())
  })
})

describe('following a check-in offered already with its deletion (KV-325)', () => {
  /** Entries 1 to `offered` sealed and offered, 1 to `acknowledged` let go of. */
  async function sent(ids: string[], offered: number, acknowledged = 0) {
    const path = await outboxPath()
    const store = createOutboxStore(path, cipher('ours'))
    await store.give(ANA, items(...ids))
    const first = store.streams()![0]!.entries.slice(0, offered)
    await store.keepSealed(ANA.shareId, first.map((e) => ({ stream: e.stream, previous: e.previous, record: e.record!, sealed: 'AAAA' })))
    await store.offering(ANA.shareId, first.map((e) => e.stream), 1000)
    await store.posted(ANA.shareId, first.map((e) => e.stream), 1000)
    if (acknowledged > 0) await store.acknowledged(ANA.shareId, acknowledged)
    return { store, path, now: () => store.streams()![0]! }
  }

  it('gives the deletion the next number, linked, and lets go of the text of one still waiting', async () => {
    const { store, path, now } = await sent(['a', 'b', 'c'], 3)
    const was = now()
    expect(await store.followDeleted(ANA.shareId, ['b'])).toBe(1)
    const s = now()
    checkChain(s)
    expect(s.given).toEqual(['a', 'b', 'c', 'b'])
    expect(deletionAt(s, 'b')).toBe(4)
    expect(deletionAt(s, 'a')).toBeNull()
    expect(s.entries[3]).toMatchObject({ stream: 4, record: deletionMessage('b'), sealed: null, offered: false })
    // The rest of the entry is as it was: its place, and the bytes only that phone opens.
    expect(s.entries[1]).toEqual({ ...was.entries[1], record: null, link: was.entries[2]!.previous })
    expect(s.entries[0]).toEqual(was.entries[0])
    // Nothing of it is left in the file, opened.
    const inside = cipher('ours').open((JSON.parse(await readFile(path, 'utf8')) as { sealed: string }).sealed)
    expect(inside).not.toContain(JSON.stringify(items('b')[0]!.message).slice(1, -1))
    expect(inside).toContain(JSON.stringify(items('a')[0]!.message).slice(1, -1))
  })

  it('gives one for a check-in acknowledged long ago, and none for one never given', async () => {
    const { store, now } = await sent(['a', 'b'], 2, 2)
    expect(await store.followDeleted(ANA.shareId, ['a', 'x'])).toBe(1)
    expect(now().given).toEqual(['a', 'b', 'a'])
    expect(now().entries.map((e) => [e.stream, e.record])).toEqual([[3, deletionMessage('a')]])
  })

  it('gives each once, writing nothing the second time, across a restart', async () => {
    const { store, path } = await sent(['a', 'b'], 2)
    await store.followDeleted(ANA.shareId, ['a'])
    const before = await readFile(path, 'utf8')
    expect(await store.followDeleted(ANA.shareId, ['a'])).toBe(0)
    const again = createOutboxStore(path, cipher('ours'))
    expect(await again.load()).toBe('ready')
    expect(again.streams()).toEqual(store.streams())
    expect(await again.followDeleted(ANA.shareId, ['a'])).toBe(0)
    expect(await readFile(path, 'utf8')).toBe(before)
    expect(await again.followDeleted(BEN.shareId, ['a'])).toBe(0)
  })

  it('keeps the text of one not sealed yet, whose place could not be filled without it, until it is', async () => {
    // a's seal is thrown away by a change to the store, never by this app: kept safe anyway.
    const { store, now } = await sent(['a', 'b'], 0)
    expect(await store.followDeleted(ANA.shareId, ['a'])).toBe(1)
    expect(now().entries[0]!.record).toBe(items('a')[0]!.message)
    const e = now().entries[0]!
    await store.keepSealed(ANA.shareId, [{ stream: 1, previous: e.previous, record: e.record!, sealed: 'AAAA' }])
    expect(await store.followDeleted(ANA.shareId, ['a'])).toBe(0)
    expect(now().entries[0]!.record).toBeNull()
    checkChain(now())
  })

  it('never takes out a deletion, though its check-in is gone, and renumbers it with the rest', async () => {
    const { store, now } = await sent(['a', 'b'], 1)
    await store.followDeleted(ANA.shareId, ['a'])
    expect(now().given).toEqual(['a', 'b', 'a'])
    // b was never offered: it goes, and the deletion after it moves up.
    expect(await store.withdraw(ANA.shareId, ['a', 'b'])).toBe(1)
    expect(now().given).toEqual(['a', 'a'])
    expect(now().entries.map((e) => [e.stream, e.record])).toEqual([[1, null], [2, deletionMessage('a')]])
    checkChain(now())
    expect(await store.withdraw(ANA.shareId, ['a'])).toBe(0)
  })

  it('takes out a deletion with its check-in, when neither was ever offered', async () => {
    const { store, now } = await sent(['a', 'b', 'c'], 1)
    await store.followDeleted(ANA.shareId, ['b'])
    expect(await store.withdraw(ANA.shareId, ['b'])).toBe(2)
    expect(now().given).toEqual(['a', 'c'])
    checkChain(now())
  })

  it('counts a textless entry as offered again only once the relay has dropped it', async () => {
    const { store, now } = await sent(['a', 'b'], 2)
    await store.followDeleted(ANA.shareId, ['a'])
    await store.offering(ANA.shareId, [1, 2], 1000 + LAPSED_AFTER_MS - 1)
    expect(now().entries[0]).toMatchObject({ offeredAt: 1000, postedAt: 1000 })
    await store.offering(ANA.shareId, [1, 2], 1000 + LAPSED_AFTER_MS)
    expect(now().entries[0]).toMatchObject({ offeredAt: 1000 + LAPSED_AFTER_MS, postedAt: null, sealed: 'AAAA' })
    // One with its text is sealed anew instead, and its times are not moved by an offer.
    expect(now().entries[1]).toMatchObject({ offeredAt: 1000, postedAt: 1000 })
  })

  it('refuses a stream whose textless entry is not a deleted check-in that can still be posted', async () => {
    const { store, now } = await sent(['a', 'b'], 2)
    await store.followDeleted(ANA.shareId, ['a'])
    const good = now()
    const [first, ...rest] = good.entries
    const reads = async (stream: unknown, version = 3): Promise<string> => {
      const path = await outboxPath()
      await writeFile(path, sealedFile({ streams: [stream] }, version))
      return createOutboxStore(path, cipher('ours')).load()
    }
    expect(await reads(good)).toBe('ready')
    const broken: unknown[] = [
      { ...good, entries: [{ ...first, link: null }, ...rest] },
      { ...good, entries: [{ ...first, link: 'f'.repeat(64) }, ...rest] },
      { ...good, entries: [{ ...first, sealed: null, offered: false, offeredAt: null, postedAt: null }, ...rest] },
      // No deletion of it was given, or one was given twice over.
      { ...good, given: ['a', 'b', 'b'] },
      { ...good, given: ['a', 'a', 'a'] },
    ]
    for (const stream of broken) expect(await reads(stream)).toBe('unreadable')
    // A version 2 file held neither.
    expect(await reads(good, 2)).toBe('unreadable')
  })
})
