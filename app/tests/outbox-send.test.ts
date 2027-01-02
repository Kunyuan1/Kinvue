import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sodium from 'libsodium-wrappers'
import { envelopeBytes, fromSealed } from '@kinvue/core/sync/envelope'
import {
  type Envelope,
  ENVELOPE_RETENTION_MS,
  MAX_ENVELOPES_PER_POST,
  MAX_POST_BYTES_AT_MIN_UPLINK,
  type Keys,
  type Posted,
  REFUSED,
} from '@kinvue/core/sync/protocol'
import { DEVICE } from '@kinvue/core/sync/vectors'
import type { TrustCipher } from '../main/cipher'
import type { ApprovedViewer, CardsKept, Removed } from '../main/device-viewers'
import { type DeviceSealer, publicKeys, sealEnvelope } from '../main/envelope-seal'
import { createOutboxStore, type OutboxStore } from '../main/outbox'
import {
  ASK_AGAIN_MS,
  ASK_BACKUP_MS,
  ASK_TROUBLED_MS,
  batchesOf,
  createOutboxSender,
  deletedThere,
  deliveryOf,
  type Later,
  onPhones,
  RENEW_AFTER_MS,
  RETRY_FIRST_MS,
  RETRY_MOST_MS,
  type SendSteps,
  sendOnce,
  standingsIn,
} from '../main/outbox-send'
import { agreeing } from '../main/relay-agrees'
import type { RelayAnswer, RelayClient } from '../main/relay-client'

/**
 * Sending the outbox (KV-304): what is posted, to whom, and when. The outbox is the real
 * store over a stand-in cipher; the sealing is the real `sealEnvelope` over the vectors'
 * device keys; the relay is a stand-in that keeps a viewer's mailbox by the relay store's
 * rules (`relay/store.ts`): a stream at or below the acknowledged one is not taken, the
 * same bytes are held once, different bytes replace a waiting stream, and a post naming a
 * viewer it does not hold is refused whole.
 */

const ours: TrustCipher = {
  holdsKey: true,
  encrypts: true,
  available: async () => true,
  lockedLooksLikeForeign: false,
  seal: async (text) => Buffer.from(`ours:${text}`).toString('base64'),
  open: async (sealed) => Buffer.from(sealed, 'base64').toString().slice('ours:'.length),
  keyed: () => true,
}

const dirs: string[] = []
async function outbox(): Promise<OutboxStore> {
  const dir = await mkdtemp(join(tmpdir(), 'kinvue-outbox-send-'))
  dirs.push(dir)
  return createOutboxStore(join(dir, 'outbox.json'), ours)
}
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })))
})

const secrets = {
  signSeed: Buffer.from(DEVICE.signSeed, 'hex'),
  receiveSecret: Buffer.from(DEVICE.receiveSecret, 'hex'),
}
const sealer: DeviceSealer = { seal: (viewer, entry) => sealEnvelope(secrets, viewer, entry) }

interface PhoneKeys {
  key: string
  receiveKey: string
  receiveSecret: Uint8Array
}
let phones: PhoneKeys[] = []
beforeAll(async () => {
  await sodium.ready
  phones = [1, 2].map(() => {
    const sign = sodium.crypto_sign_keypair()
    const box = sodium.crypto_box_keypair()
    return {
      key: Buffer.from(sign.publicKey).toString('base64url'),
      receiveKey: Buffer.from(box.publicKey).toString('base64url'),
      receiveSecret: box.privateKey,
    }
  })
})

const viewer = (n: 1 | 2, changes: Partial<ApprovedViewer> = {}): ApprovedViewer => ({
  shareId: `share-${n}`,
  personId: 'p',
  viewer: { key: phones[n - 1]!.key, receiveKey: phones[n - 1]!.receiveKey },
  name: n === 1 ? 'Ana' : 'Ben',
  painNote: false,
  approvedAt: '2026-12-01T09:00:00.000Z',
  from: null,
  confirmed: true,
  ending: null,
  ...changes,
})

const items = (...ids: string[]) =>
  ids.map((id) => ({ id, message: `{"kind":"check-in","record":{"id":"${id}"}}` }))

/** A viewer's mailbox at the stand-in relay. */
interface Mailbox {
  ackedThrough: number
  waiting: Map<number, string>
}

/** A relay keeping mailboxes by the relay store's rules, and what it was asked. */
function relay() {
  const r = {
    boxes: new Map<string, Mailbox>(),
    /** Null: no answer to deliveries. A number: that status instead of the list. */
    deliveries: 'list' as 'list' | null | number | 'ended' | 'not-enrolled' | 'clock',
    /** What it says is wrong there (KV-361). */
    troubles: undefined as unknown,
    /** Null: no answer to a post, though it was taken (`lostAnswers`) or not. */
    postAnswer: 'ok' as 'ok' | null | number,
    lostAnswers: false,
    /** How a viewer put back is answered (KV-351): refused unless a test says it takes them. */
    putBack: 409 as 204 | null | number,
    /** Who was put back, how far, and whose share was ended, in order. */
    putsBack: [] as { key: string; ackedThrough: number }[],
    ends: [] as string[],
    /** How an ending is answered: done, unless a test says otherwise. */
    end: 204 as number | null,
    /** Run as each is asked, before it is answered. */
    onAsk: (): void => undefined,
    posts: [] as Envelope[][],
    tally: [] as Posted[],
    hold(key: string) {
      r.boxes.set(key, { ackedThrough: 0, waiting: new Map() })
    },
    ack(key: string, through: number) {
      const box = r.boxes.get(key)!
      box.ackedThrough = through
      for (const stream of [...box.waiting.keys()]) if (stream <= through) box.waiting.delete(stream)
    },
  }
  const client = {
    address: 'https://relay.example',
    deliveries: (): Promise<RelayAnswer | null> => {
      if (r.deliveries === null) return Promise.resolve(null)
      if (r.deliveries === 'not-enrolled') return Promise.resolve({ status: 401, body: { error: REFUSED.notEnrolled } })
      if (r.deliveries === 'clock') return Promise.resolve({ status: 401, body: { error: REFUSED.clock } })
      if (r.deliveries === 'ended') return Promise.resolve({ status: 410, body: { error: REFUSED.retired } })
      if (typeof r.deliveries === 'number') return Promise.resolve({ status: r.deliveries, body: null })
      const viewers = [...r.boxes].map(([key, box]) => ({
        viewer: key,
        fetchedAt: [],
        ackedThrough: box.ackedThrough,
        highestWaiting: box.waiting.size === 0 ? null : Math.max(...box.waiting.keys()),
      }))
      return Promise.resolve({ status: 200, body: { viewers, ...(r.troubles === undefined ? {} : { troubles: r.troubles }) } })
    },
    putBack: ({ key }: Keys, ackedThrough: number): Promise<RelayAnswer | null> => {
      r.putsBack.push({ key, ackedThrough })
      r.onAsk()
      if (r.putBack === null) return Promise.resolve(null)
      if (r.putBack === 204) {
        const box = r.boxes.get(key) ?? { ackedThrough: 0, waiting: new Map<number, string>() }
        r.boxes.set(key, box)
        r.ack(key, Math.max(box.ackedThrough, ackedThrough))
      }
      return Promise.resolve({ status: r.putBack, body: null })
    },
    endViewer: (key: string): Promise<RelayAnswer | null> => {
      r.ends.push(key)
      r.onAsk()
      if (r.end === null) return Promise.resolve(null)
      if (r.end === 204) r.boxes.delete(key)
      return Promise.resolve({ status: r.end, body: null })
    },
    postEnvelopes: (envelopes: readonly Envelope[]): Promise<RelayAnswer | null> => {
      r.posts.push([...envelopes])
      if (typeof r.postAnswer === 'number') return Promise.resolve({ status: r.postAnswer, body: null })
      if (envelopes.some((e) => !r.boxes.has(e.viewer))) return Promise.resolve({ status: 422, body: null })
      const posted: Posted = { added: 0, replaced: 0, held: 0, acknowledged: 0 }
      for (const e of envelopes) {
        const box = r.boxes.get(e.viewer)!
        const there = box.waiting.get(e.stream)
        if (e.stream <= box.ackedThrough) posted.acknowledged += 1
        else if (there === e.sealed) posted.held += 1
        else if (there !== undefined) posted.replaced += 1
        else posted.added += 1
        if (e.stream > box.ackedThrough) box.waiting.set(e.stream, e.sealed)
      }
      r.tally.push(posted)
      if (r.postAnswer === null) return Promise.resolve(null)
      return Promise.resolve({ status: 200, body: posted })
    },
  } as unknown as RelayClient
  return { r, client }
}

/** The list, with nobody taken off it unless given, and what was noted of the relay. */
function listOf(
  list: () => ApprovedViewer[] | null,
  removed: Removed[] = [],
): SendSteps['viewers'] & { noted: { times: number; ended: string[] } } {
  const noted = { times: 0, ended: [] as string[] }
  return {
    noted,
    load: () => Promise.resolve('ready' as const),
    list,
    removed: () => removed,
    endedAtRelay: (key: string) => {
      noted.ended.push(key)
      return Promise.resolve()
    },
    disagreed: {
      now: () => null,
      note: () => {
        noted.times += 1
        return Promise.resolve()
      },
      clear: () => Promise.resolve(),
    },
    // No card known: `card-agrees.test.ts` has what is done with one (KV-352).
    cards: {
      now: () => null,
      making: () => Promise.resolve(),
      made: () => Promise.resolve(),
      settled: () => Promise.resolve(),
      voided: () => Promise.resolve(),
      used: () => Promise.resolve(),
    },
  }
}

function steps(
  box: OutboxStore,
  list: ApprovedViewer[] | null,
  client: RelayClient | null,
  clock = { now: 1_000_000 },
): SendSteps & { failures: string[]; clock: { now: number }; viewers: ReturnType<typeof listOf> } {
  const s = {
    failures: [] as string[],
    clock,
    viewers: listOf(() => list),
    outbox: box,
    relay: () => Promise.resolve(client),
    sealer: (): DeviceSealer | null => sealer,
    now: () => clock.now,
    failed: (err: unknown) => {
      s.failures.push(err instanceof Error ? err.message : String(err))
    },
  }
  return s
}

/** What `sealed` opens to with phone `n`'s secret, as the caregiver client would read it. */
function opened(sealed: string, n: 1 | 2): string {
  const phone = phones[n - 1]!
  const plain = sodium.crypto_box_seal_open(
    Buffer.from(sealed, 'base64url'),
    Buffer.from(phone.receiveKey, 'base64url'),
    phone.receiveSecret,
  )
  const parts = fromSealed(plain)
  if (parts === null) throw new Error('nothing sealed')
  return Buffer.from(parts.signed).toString('utf8')
}

describe('sendOnce: what is posted (KV-304)', () => {
  it('posts each waiting entry sealed to its viewer, signed by this device, and keeps the seal and when', async () => {
    const box = await outbox()
    const ana = viewer(1)
    await box.give({ shareId: ana.shareId, key: ana.viewer.key }, items('a', 'b'))
    const { r, client } = relay()
    r.hold(ana.viewer.key)
    const s = steps(box, [ana], client)
    expect(await sendOnce(s)).toEqual({ kind: 'sent', posted: 2, waiting: 2, stuck: [] })
    const [post] = r.posts
    expect(post!.map((e) => [e.viewer, e.stream])).toEqual([
      [ana.viewer.key, 1],
      [ana.viewer.key, 2],
    ])
    const entries = box.streams()![0]!.entries
    for (const [i, e] of post!.entries()) {
      const entry = entries[i]!
      expect(opened(e.sealed, 1)).toBe(envelopeBytes({ viewer: ana.viewer.key, ...entry, record: entry.record! }))
      expect(entry).toMatchObject({ sealed: e.sealed, postedAt: s.clock.now })
      // Signed by this device: what the phone checks against the key it paired with.
      const phone = phones[0]!
      const plain = sodium.crypto_box_seal_open(
        Buffer.from(e.sealed, 'base64url'),
        Buffer.from(phone.receiveKey, 'base64url'),
        phone.receiveSecret,
      )
      const parts = fromSealed(plain)!
      const device = await publicKeys(secrets)
      expect(sodium.crypto_sign_verify_detached(parts.signature, parts.signed, Buffer.from(device.key, 'base64url'))).toBe(
        true,
      )
    }
    // A phone holding the other keys opens none of it.
    expect(() => opened(post![0]!.sealed, 2)).toThrow()
  })

  it('posts nothing the relay already holds, and lets go of what it says was acknowledged', async () => {
    const box = await outbox()
    const ana = viewer(1)
    await box.give({ shareId: ana.shareId, key: ana.viewer.key }, items('a', 'b', 'c'))
    const { r, client } = relay()
    r.hold(ana.viewer.key)
    const s = steps(box, [ana], client)
    await sendOnce(s)
    expect(await sendOnce(s)).toEqual({ kind: 'sent', posted: 0, waiting: 3, stuck: [] })
    r.ack(ana.viewer.key, 2)
    expect(await sendOnce(s)).toEqual({ kind: 'sent', posted: 0, waiting: 1, stuck: [] })
    expect(box.streams()![0]!.entries.map((e) => e.stream)).toEqual([3])
    r.ack(ana.viewer.key, 3)
    expect(await sendOnce(s)).toEqual({ kind: 'sent', posted: 0, waiting: 0, stuck: [] })
    expect(await sendOnce(s)).toEqual({ kind: 'sent', posted: 0, waiting: 0, stuck: [] })
    expect(r.posts).toHaveLength(1)
  })

  it('posts the same bytes again after an answer lost on the way back, which the relay holds once (#30)', async () => {
    const box = await outbox()
    const ana = viewer(1)
    await box.give({ shareId: ana.shareId, key: ana.viewer.key }, items('a', 'b'))
    const { r, client } = relay()
    r.hold(ana.viewer.key)
    r.postAnswer = null
    const s = steps(box, [ana], client)
    expect(await sendOnce(s)).toEqual({ kind: 'unreachable' })
    // Taken by the relay, though the answer never came: the seal was kept before posting.
    expect(box.streams()![0]!.entries.every((e) => e.sealed !== null && e.postedAt === null)).toBe(true)
    r.postAnswer = 'ok'
    // And not sealed again to get there: a kept seal is what is posted.
    let sealed = 0
    s.sealer = () => ({
      seal: (v, e) => {
        sealed += 1
        return sealer.seal(v, e)
      },
    })
    await sendOnce(s)
    expect(sealed).toBe(0)
    expect(r.posts[1]).toEqual(r.posts[0])
    expect(r.tally[1]).toEqual({ added: 0, replaced: 0, held: 2, acknowledged: 0 })
  })

  it('posts again, as the same bytes, what the relay no longer holds', async () => {
    const box = await outbox()
    const ana = viewer(1)
    await box.give({ shareId: ana.shareId, key: ana.viewer.key }, items('a', 'b', 'c'))
    const { r, client } = relay()
    r.hold(ana.viewer.key)
    const s = steps(box, [ana], client)
    await sendOnce(s)
    // The relay lost the last two: restarted from a backup taken after the first post.
    r.boxes.get(ana.viewer.key)!.waiting.delete(3)
    r.boxes.get(ana.viewer.key)!.waiting.delete(2)
    expect(await sendOnce(s)).toMatchObject({ posted: 2 })
    expect(r.posts[1]).toEqual(r.posts[0]!.slice(1))
    // And all of them when it holds none.
    r.boxes.get(ana.viewer.key)!.waiting.clear()
    expect(await sendOnce(s)).toMatchObject({ posted: 3 })
  })

  it('seals again, a day before it would expire at the relay, what has waited that long', async () => {
    const box = await outbox()
    const ana = viewer(1)
    await box.give({ shareId: ana.shareId, key: ana.viewer.key }, items('a', 'b'))
    const { r, client } = relay()
    r.hold(ana.viewer.key)
    const s = steps(box, [ana], client)
    await sendOnce(s)
    s.clock.now += RENEW_AFTER_MS - 1
    expect(await sendOnce(s)).toMatchObject({ posted: 0 })
    s.clock.now += 1
    expect(await sendOnce(s)).toMatchObject({ posted: 2 })
    expect(r.tally.at(-1)).toEqual({ added: 0, replaced: 2, held: 0, acknowledged: 0 })
    expect(box.streams()![0]!.entries.every((e) => e.postedAt === s.clock.now)).toBe(true)
    expect(RENEW_AFTER_MS).toBeLessThan(ENVELOPE_RETENTION_MS)
  })

  it('counts that day from when the bytes were first offered, not from a repost the relay only held (review of #305)', async () => {
    const box = await outbox()
    const ana = viewer(1)
    await box.give({ shareId: ana.shareId, key: ana.viewer.key }, items('a'))
    const { r, client } = relay()
    r.hold(ana.viewer.key)
    const s = steps(box, [ana], client)
    const first = s.clock.now
    // Taken, but the answer lost; two days on, the same bytes again, which the relay holds.
    r.postAnswer = null
    await sendOnce(s)
    r.postAnswer = 'ok'
    s.clock.now += 2 * 24 * 60 * 60 * 1000
    await sendOnce(s)
    expect(r.tally.at(-1)).toEqual({ added: 0, replaced: 0, held: 1, acknowledged: 0 })
    expect(box.streams()![0]!.entries[0]).toMatchObject({ offeredAt: first, postedAt: s.clock.now })
    // Sealed again on the relay's clock, which started at the first offer.
    s.clock.now = first + RENEW_AFTER_MS
    expect(await sendOnce(s)).toMatchObject({ posted: 1 })
    expect(r.tally.at(-1)).toEqual({ added: 0, replaced: 1, held: 0, acknowledged: 0 })
  })

  it('posts what was offered as it was, after a deletion, and never shows the relay one taken out (review of #305)', async () => {
    const box = await outbox()
    const ana = viewer(1)
    await box.give({ shareId: ana.shareId, key: ana.viewer.key }, items('a', 'b'))
    const { r, client } = relay()
    r.hold(ana.viewer.key)
    const s = steps(box, [ana], client)
    await sendOnce(s)
    // b was offered: its phone may hold it, so it stays.
    expect(await box.withdraw(ana.shareId, ['b'])).toBe(0)
    await box.give({ shareId: ana.shareId, key: ana.viewer.key }, items('c', 'd'))
    // c never was: it goes, and d takes its number.
    expect(await box.withdraw(ana.shareId, ['c'])).toBe(1)
    expect(await sendOnce(s)).toMatchObject({ posted: 1 })
    expect(r.tally.at(-1)).toEqual({ added: 1, replaced: 0, held: 0, acknowledged: 0 })
    const waiting = r.boxes.get(ana.viewer.key)!.waiting
    const recordOf = (stream: number): string => opened(waiting.get(stream)!, 1).split('\n').at(-1)!
    expect([...waiting.keys()]).toEqual([1, 2, 3])
    expect(recordOf(2)).toBe(items('b')[0]!.message)
    expect(recordOf(3)).toBe(items('d')[0]!.message)
  })

  it('never seals a deleted check-in again, and posts its bytes at every pass from when it would (KV-325, review of #326)', async () => {
    const box = await outbox()
    const ana = viewer(1)
    await box.give({ shareId: ana.shareId, key: ana.viewer.key }, items('a', 'b'))
    const { r, client } = relay()
    r.hold(ana.viewer.key)
    const s = steps(box, [ana], client)
    await sendOnce(s)
    const first = s.clock.now
    const [bytes] = r.posts[0]!
    await box.followDeleted(ana.shareId, ['a'])
    // The deletion goes on its own; the check-in's bytes are not touched, nor posted again yet.
    expect(await sendOnce(s)).toMatchObject({ posted: 1, waiting: 3 })
    expect(JSON.parse(opened(r.posts[1]![0]!.sealed, 1).split('\n').slice(4).join('\n'))).toEqual({ kind: 'deletion', id: 'a' })
    s.clock.now = first + RENEW_AFTER_MS - 1
    expect(await sendOnce(s)).toMatchObject({ posted: 0 })
    s.clock.now = first + RENEW_AFTER_MS
    expect(await sendOnce(s)).toMatchObject({ posted: 3 })
    expect(r.posts.at(-1)![0]).toEqual(bytes)
    // The relay has it still, so nothing of it changes there; the two with their text are new.
    expect(r.tally.at(-1)).toEqual({ added: 0, replaced: 2, held: 1, acknowledged: 0 })
    // Dropped by the relay: the next pass puts the same bytes back, whenever that is.
    r.boxes.get(ana.viewer.key)!.waiting.delete(1)
    s.clock.now += 1
    expect(await sendOnce(s)).toMatchObject({ posted: 1 })
    expect(r.posts.at(-1)).toEqual([bytes])
    expect(r.tally.at(-1)).toMatchObject({ added: 1 })
    r.ack(ana.viewer.key, 1)
    await sendOnce(s)
    expect(await sendOnce(s)).toMatchObject({ posted: 0, waiting: 2 })
  })

  it('counts a deleted one from its first offer, though the relay\'s answer to it was lost (review of #326)', async () => {
    const box = await outbox()
    const ana = viewer(1)
    await box.give({ shareId: ana.shareId, key: ana.viewer.key }, items('a'))
    const { r, client } = relay()
    r.hold(ana.viewer.key)
    const s = steps(box, [ana], client)
    const first = s.clock.now
    // Taken by the relay, whose time for it starts here, and not heard of for three days.
    const lost = { ...client, postEnvelopes: async (e: Envelope[]) => (await client.postEnvelopes(e), null) }
    expect(await sendOnce({ ...s, relay: () => Promise.resolve(lost) })).toEqual({ kind: 'unreachable' })
    s.clock.now = first + 3 * 24 * 60 * 60 * 1000
    await sendOnce(s)
    expect(box.streams()![0]!.entries[0]).toMatchObject({ offeredAt: first, postedAt: s.clock.now })
    await box.followDeleted(ana.shareId, ['a'])
    await sendOnce(s)
    r.boxes.get(ana.viewer.key)!.waiting.delete(1)
    s.clock.now = first + ENVELOPE_RETENTION_MS
    await sendOnce(s)
    expect([...r.boxes.get(ana.viewer.key)!.waiting.keys()].sort()).toEqual([1, 2])
  })

  it('posts each viewer apart: one the relay does not hold stops only their own', async () => {
    const box = await outbox()
    const ana = viewer(1)
    const ben = viewer(2)
    await box.give({ shareId: ana.shareId, key: ana.viewer.key }, items('a'))
    await box.give({ shareId: ben.shareId, key: ben.viewer.key }, items('a'))
    const { r, client } = relay()
    r.hold(ben.viewer.key)
    const s = steps(box, [ana, ben], client)
    expect(await sendOnce(s)).toEqual({
      kind: 'sent',
      posted: 1,
      waiting: 2,
      stuck: [{ shareId: ana.shareId, why: 'not-held' }],
    })
    expect(r.posts.flat().map((e) => e.viewer)).toEqual([ben.viewer.key])
    expect(s.failures).toEqual([
      'The relay has forgotten Ana, or what they had, and answered 409 when told again.',
      'Check-ins for Ana were not sent: the relay does not hold them as a viewer.',
    ])
  })

  it('posts nothing once a recovery card ended every share, and says why for each, not that it is unreachable (KV-342)', async () => {
    const box = await outbox()
    const both = [viewer(1), viewer(2)]
    for (const v of both) await box.give({ shareId: v.shareId, key: v.viewer.key }, items('a'))
    const { r, client } = relay()
    r.deliveries = 'ended'
    const s = steps(box, both, client)
    expect(await sendOnce(s)).toEqual({ kind: 'ended', shareIds: both.map((v) => v.shareId) })
    expect(r.posts).toEqual([])
    // Any other 410 is no such word.
    r.deliveries = 410
    expect(await sendOnce(s)).toEqual({ kind: 'unreachable' })
  })

  it('says a full mailbox, or another refusal, for that viewer alone', async () => {
    const box = await outbox()
    const ana = viewer(1)
    await box.give({ shareId: ana.shareId, key: ana.viewer.key }, items('a'))
    const { r, client } = relay()
    r.hold(ana.viewer.key)
    r.postAnswer = 507
    const s = steps(box, [ana], client)
    expect(await sendOnce(s)).toEqual({ kind: 'sent', posted: 0, waiting: 1, stuck: [{ shareId: ana.shareId, why: 'full' }] })
    r.postAnswer = 401
    expect(await sendOnce(s)).toMatchObject({ stuck: [{ shareId: ana.shareId, why: 'refused' }] })
    expect(s.failures).toEqual([
      'Check-ins for Ana were not sent: their mailbox at the relay is full.',
      'Check-ins for Ana were not sent: the relay refused them (status 401).',
    ])
    expect(box.streams()![0]!.entries[0]!.postedAt).toBeNull()
  })

  it('posts nothing to a viewer the relay says holds less than before, or more than was given (T21)', async () => {
    const box = await outbox()
    const ana = viewer(1)
    await box.give({ shareId: ana.shareId, key: ana.viewer.key }, items('a', 'b', 'c'))
    const { r, client } = relay()
    r.hold(ana.viewer.key)
    const s = steps(box, [ana], client)
    await sendOnce(s)
    r.ack(ana.viewer.key, 2)
    await sendOnce(s)
    // Restored from a backup from before that acknowledgement.
    r.boxes.get(ana.viewer.key)!.ackedThrough = 1
    r.boxes.get(ana.viewer.key)!.waiting.clear()
    const posts = r.posts.length
    expect(await sendOnce(s)).toEqual({ kind: 'sent', posted: 0, waiting: 1, stuck: [{ shareId: ana.shareId, why: 'behind' }] })
    r.boxes.get(ana.viewer.key)!.ackedThrough = 4
    expect(await sendOnce(s)).toEqual({ kind: 'sent', posted: 0, waiting: 1, stuck: [{ shareId: ana.shareId, why: 'ahead' }] })
    expect(r.posts).toHaveLength(posts)
    expect(box.streams()![0]!.acknowledged).toBe(2)
    expect(s.failures).toEqual([
      'The relay has forgotten Ana, or what they had, and answered 409 when told again.',
      'Check-ins for Ana were not sent: the relay says they hold less than it said before, as a relay restored from an older backup would.',
      'Check-ins for Ana were not sent: the relay says they hold more than this computer gave them.',
    ])
  })

  it('posts only to viewers still sent to, read off the list each pass', async () => {
    const box = await outbox()
    const ana = viewer(1)
    await box.give({ shareId: ana.shareId, key: ana.viewer.key }, items('a'))
    const { r, client } = relay()
    r.hold(ana.viewer.key)
    for (const list of [[viewer(1, { ending: '2026-12-02T09:00:00.000Z' })], [viewer(1, { confirmed: false })], []]) {
      expect(await sendOnce(steps(box, list, client))).toEqual({ kind: 'idle' })
    }
    // Nor to a list entry whose keys are not the stream's.
    const other = viewer(1, { viewer: viewer(2).viewer })
    expect(await sendOnce(steps(box, [other], client))).toMatchObject({ kind: 'sent', posted: 0, waiting: 0 })
    expect(r.posts).toHaveLength(0)
  })

  it('does not try without who is sent to, the outbox, the relay or the keys', async () => {
    const box = await outbox()
    const ana = viewer(1)
    await box.give({ shareId: ana.shareId, key: ana.viewer.key }, items('a'))
    const { r, client } = relay()
    r.hold(ana.viewer.key)
    expect(await sendOnce(steps(box, null, client))).toEqual({ kind: 'skipped', why: 'list', later: false })
    expect(await sendOnce(steps(box, [ana], null))).toEqual({ kind: 'skipped', why: 'relay', later: false })
    const keyless = steps(box, [ana], client)
    keyless.sealer = () => null
    expect(await sendOnce(keyless)).toEqual({ kind: 'skipped', why: 'keys', later: false })
    // Kept but not readable yet: said as such, to be tried again soon (review of #305).
    const lockedList = steps(box, null, client)
    lockedList.viewers = { ...listOf(() => null), load: () => Promise.resolve('locked' as const) }
    expect(await sendOnce(lockedList)).toEqual({ kind: 'skipped', why: 'list', later: true })
    const lockedRelay = steps(box, [ana], client)
    lockedRelay.relay = () => Promise.resolve('later' as const)
    expect(await sendOnce(lockedRelay)).toEqual({ kind: 'skipped', why: 'relay', later: true })
    const lockedKeys = steps(box, [ana], client)
    lockedKeys.sealer = () => 'later' as const
    expect(await sendOnce(lockedKeys)).toEqual({ kind: 'skipped', why: 'keys', later: true })
    expect(r.posts).toHaveLength(0)
  })

  it('tries again soon when the relay or the keys cannot be read yet, and not when there are none (review of #305)', async () => {
    const box = await outbox()
    const ana = viewer(1)
    await box.give({ shareId: ana.shareId, key: ana.viewer.key }, items('a'))
    const { r, client } = relay()
    r.hold(ana.viewer.key)
    const s = steps(box, [ana], client)
    let answer: RelayClient | 'later' | null = 'later'
    s.relay = () => Promise.resolve(answer)
    const timers: number[] = []
    const run: Array<() => void> = []
    const sender = createOutboxSender(s, (ms, fire) => {
      timers.push(ms)
      run.push(fire)
      return () => undefined
    })
    await sender.send()
    expect(timers).toEqual([RETRY_FIRST_MS])
    expect(sender.now().unreachableSince).toBeNull()
    answer = client
    run.pop()!()
    await sender.send()
    expect(r.posts).toHaveLength(1)
    // No relay at all: nothing to wait for, and nothing said of one.
    answer = null
    const quiet = createOutboxSender(s, (ms) => {
      timers.push(ms)
      return () => undefined
    })
    const before = timers.length
    await quiet.send()
    expect(timers.length).toBe(before)
  })

  it('stops saying the relay is tried again once there is none to try (review of #305)', async () => {
    const box = await outbox()
    const ana = viewer(1)
    await box.give({ shareId: ana.shareId, key: ana.viewer.key }, items('a'))
    const s = steps(box, [ana], null)
    let answer: RelayClient | null = { ...relay().client, deliveries: () => Promise.resolve(null) }
    s.relay = () => Promise.resolve(answer)
    const sender = createOutboxSender(s, () => () => undefined)
    await sender.send()
    expect(sender.now().unreachableSince).not.toBeNull()
    answer = null
    await sender.send()
    expect(sender.now().unreachableSince).toBeNull()
  })

  it('is unreachable when the relay does not answer, or not as a relay does', async () => {
    const box = await outbox()
    const ana = viewer(1)
    await box.give({ shareId: ana.shareId, key: ana.viewer.key }, items('a'))
    const { r, client } = relay()
    r.hold(ana.viewer.key)
    r.deliveries = null
    const s = steps(box, [ana], client)
    expect(await sendOnce(s)).toEqual({ kind: 'unreachable' })
    r.deliveries = 502
    expect(await sendOnce(s)).toEqual({ kind: 'unreachable' })
    expect(s.failures).toEqual(["The relay's answer about deliveries was not read (status 502)."])
    expect(r.posts).toHaveLength(0)
  })
})

describe('a relay that has forgotten what it was told (KV-351)', () => {
  const given = async (v: ApprovedViewer, ...ids: string[]) => {
    const box = await outbox()
    await box.give({ shareId: v.shareId, key: v.viewer.key }, items(...ids))
    return box
  }
  // Made as each runs: the phones' keys are, before all of them.
  let ana: ApprovedViewer
  let ben: ApprovedViewer
  beforeEach(() => {
    ana = viewer(1)
    ben = viewer(2)
  })

  it('ends again whoever was removed here and is listed there, and nobody else, with nothing to send', async () => {
    const { r, client } = relay()
    const stranger = 'A'.repeat(43)
    for (const key of [ana.viewer.key, ben.viewer.key, stranger]) r.hold(key)
    const list = listOf(() => [ben], [{ key: ana.viewer.key, ended: true }])
    const s = { ...steps(await outbox(), [ben], client), viewers: list }
    expect(await sendOnce(s)).toEqual({ kind: 'sent', posted: 0, waiting: 0, stuck: [] })
    expect(r.ends).toEqual([ana.viewer.key])
    expect(list.noted.times).toBe(1)
    // Agreed now: asked again, nothing more is said.
    await sendOnce(s)
    expect(r.ends).toHaveLength(1)
    expect(list.noted.times).toBe(1)
    expect(r.putsBack).toEqual([])
  })

  it('puts back whoever was approved here and is not held, from where they had got to, and sends the rest', async () => {
    const box = await given(ana, 'a', 'b', 'c')
    const { r, client } = relay()
    r.hold(ana.viewer.key)
    const s = steps(box, [ana, ben], client)
    r.hold(ben.viewer.key)
    await sendOnce(s)
    r.ack(ana.viewer.key, 2)
    await sendOnce(s)
    r.boxes.clear()
    r.putBack = 204
    expect(await sendOnce(s)).toEqual({ kind: 'sent', posted: 1, waiting: 1, stuck: [] })
    // Ben too, with nothing waiting for them: their phone would otherwise be told it is unknown.
    expect(r.putsBack).toEqual([
      { key: ana.viewer.key, ackedThrough: 2 },
      { key: ben.viewer.key, ackedThrough: 0 },
    ])
    expect(r.posts.at(-1)!.map((e) => e.stream)).toEqual([3])
    expect(s.failures).toEqual([])
  })

  it('puts a phone forward to where it had got to, and posts what the relay no longer has', async () => {
    const box = await given(ana, 'a', 'b', 'c', 'd')
    const { r, client } = relay()
    r.hold(ana.viewer.key)
    const s = steps(box, [ana], client)
    await sendOnce(s)
    r.ack(ana.viewer.key, 3)
    await sendOnce(s)
    // As it was with one acknowledged and three waiting nowhere past the second.
    const mailbox = r.boxes.get(ana.viewer.key)!
    mailbox.ackedThrough = 1
    mailbox.waiting = new Map([[2, 'old']])
    r.putBack = 204
    expect(await sendOnce(s)).toEqual({ kind: 'sent', posted: 1, waiting: 1, stuck: [] })
    expect(r.putsBack).toEqual([{ key: ana.viewer.key, ackedThrough: 3 }])
    expect([...mailbox.waiting.keys()]).toEqual([4])
  })

  it('does not take someone the relay lost, and refuses, for put back: they are said as not held', async () => {
    const box = await given(ana, 'a')
    const { r, client } = relay()
    for (const answer of [409, 500, null]) {
      r.putBack = answer
      const s = steps(box, [ana], client)
      expect(await sendOnce(s)).toMatchObject({ posted: 0, stuck: [{ shareId: ana.shareId, why: 'not-held' }] })
      expect(s.viewers.noted.times).toBe(0)
      // Said with the answer (review of #353), beside what the posting says.
      expect(s.failures[0]).toContain(`forgotten Ana, or what they had, and ${answer === null ? 'did not answer' : `answered ${String(answer)}`}`)
    }
  })

  it('says a refusal, and keeps why, with nothing to send them too (review of #353)', async () => {
    const box = await given(ana, 'a')
    const { r, client } = relay()
    r.hold(ana.viewer.key)
    const s = steps(box, [ana, ben], client)
    r.hold(ben.viewer.key)
    await sendOnce(s)
    r.ack(ana.viewer.key, 1)
    await sendOnce(s)
    r.ack(ana.viewer.key, 0)
    r.boxes.delete(ben.viewer.key)
    // Refused for good, as an older relay with no such route does: not asked again and again.
    for (const answer of [409, 404]) {
      r.putBack = answer
      s.failures.length = 0
      expect(await sendOnce(s)).toEqual({
        kind: 'sent',
        posted: 0,
        waiting: 0,
        stuck: [
          { shareId: ana.shareId, why: 'behind' },
          { shareId: ben.shareId, why: 'not-held' },
        ],
      })
      expect(s.failures).toHaveLength(2)
    }
    // It may have done it, or be about to be able to: asked again soon.
    for (const answer of [500, null]) {
      r.putBack = answer
      expect(await sendOnce(s)).toMatchObject({ unfinished: true })
    }
  })

  it('is unfinished until the relay says that it ended someone removed (review of #353)', async () => {
    const { r, client } = relay()
    r.hold(ana.viewer.key)
    const s = { ...steps(await outbox(), [], client), viewers: listOf(() => [], [{ key: ana.viewer.key, ended: true }]) }
    for (const answer of [null, 404, 500]) {
      r.end = answer
      expect(await sendOnce(s)).toMatchObject({ kind: 'sent', unfinished: true })
      expect(s.failures.pop()).toContain('Someone removed here is still at the relay')
    }
    expect(s.viewers.noted.times).toBe(0)
    // Asked again then, a relay that does not answer is not let be.
    r.deliveries = null
    expect(await sendOnce(s, false, true)).toEqual({ kind: 'unreachable' })
    expect(await sendOnce(s)).toEqual({ kind: 'idle' })
  })

  it('is unfinished when someone removed as they were put back may still be there (review of #353)', async () => {
    const { r, client } = relay()
    let list = [ana]
    const s = { ...steps(await outbox(), null, client), viewers: listOf(() => list) }
    r.onAsk = () => (list = [])
    for (const [putBack, end, asked, unfinished] of [
      [204, null, true, true],
      [204, 204, true, false],
      // No word on whether it took them back: it may have.
      [null, 404, true, true],
      [409, 204, false, false],
    ] as const) {
      Object.assign(r, { putBack, end })
      r.ends.length = 0
      r.boxes.clear()
      list = [ana]
      const sent = await sendOnce(s)
      expect(r.ends).toEqual(asked ? [ana.viewer.key] : [])
      expect('unfinished' in sent).toBe(unfinished)
      expect(s.viewers.noted.times).toBe(0)
    }
  })

  it('never ends someone because the list cannot be told as they are put back (review of #353)', async () => {
    const { r, client } = relay()
    r.putBack = 204
    let list: ApprovedViewer[] | null = [ana]
    const s = { ...steps(await outbox(), null, client), viewers: listOf(() => list) }
    r.onAsk = () => (list = null)
    await sendOnce(s)
    expect(r.putsBack).toHaveLength(1)
    expect(r.ends).toEqual([])
    expect(r.boxes.has(ana.viewer.key)).toBe(true)
  })

  it('takes someone taken off without the relay for one never told, not for a restore (review of #353)', async () => {
    const { r, client } = relay()
    r.hold(ana.viewer.key)
    const s = { ...steps(await outbox(), [], client), viewers: listOf(() => [], [{ key: ana.viewer.key, ended: false }]) }
    await sendOnce(s)
    expect(r.ends).toEqual([ana.viewer.key])
    expect(s.viewers.noted).toEqual({ times: 0, ended: [ana.viewer.key] })
  })

  it('does not wait for the list to be written, which waits for an approval’s dialog (review of #353)', async () => {
    const { r, client } = relay()
    r.hold(ana.viewer.key)
    const list = listOf(() => [], [{ key: ana.viewer.key, ended: true }])
    const never = (): Promise<void> => new Promise(() => undefined)
    for (const ended of [true, false]) {
      r.hold(ana.viewer.key)
      const viewers = { ...list, removed: () => [{ key: ana.viewer.key, ended }], endedAtRelay: never, disagreed: { ...list.disagreed, note: never } }
      expect(await sendOnce({ ...steps(await outbox(), [], client), viewers })).toMatchObject({ kind: 'sent' })
    }
  })

  it('needs no key to seal with when nothing is to be sent (review of #353)', async () => {
    const { r, client } = relay()
    r.hold(ana.viewer.key)
    const s = { ...steps(await outbox(), [], client), viewers: listOf(() => [], [{ key: ana.viewer.key, ended: true }]) }
    expect(await sendOnce({ ...s, sealer: () => null })).toMatchObject({ kind: 'sent' })
    expect(r.ends).toHaveLength(1)
  })

  it('says nothing of a card that ended every share with nobody sent to (review of #353)', async () => {
    const { r, client } = relay()
    r.deliveries = 'ended'
    const viewers = listOf(() => [], [{ key: ana.viewer.key, ended: true }])
    expect(await sendOnce({ ...steps(await outbox(), [], client), viewers })).toEqual({ kind: 'idle' })
  })

  // Review of #354: a household with a card and nobody paired yet, or one who was only cancelled.
  describe('the recovery card, with nobody listed and nothing to send (KV-352)', () => {
    const CARD = Buffer.alloc(32, 9).toString('base64url')
    const ADDRESS = 'https://relay.example'
    const kept = (told: boolean | null): CardsKept =>
      told === null
        ? { current: { key: CARD, address: ADDRESS, usedAt: null }, making: null, void: [] }
        : { current: null, making: null, void: [{ key: CARD, address: ADDRESS, told }] }
    const having = async (cards: CardsKept) => {
      const { r, client } = relay()
      const asked = { cards: 0 }
      const list = listOf(() => [])
      const s = {
        ...steps(await outbox(), [], {
          ...client,
          address: ADDRESS,
          card: () => {
            asked.cards += 1
            return Promise.resolve({ status: 200, body: { card: null, use: null, viewers: [] } })
          },
          setCard: () => Promise.resolve({ status: 204, body: null }),
        }),
        viewers: {
          ...list,
          cards: { ...list.cards, now: () => cards },
        },
      }
      return { r, s, asked }
    }

    it('is checked, whether good, called off, or not known to have been heard', async () => {
      for (const told of [null, true, false]) {
        const { s, asked } = await having(kept(told))
        expect(await sendOnce(s)).toMatchObject({ kind: 'sent', posted: 0 })
        expect(asked.cards).toBe(1)
      }
      const { s, asked } = await having({ current: null, making: null, void: [] })
      expect(await sendOnce(s)).toEqual({ kind: 'idle' })
      expect(asked.cards).toBe(0)
    })

    it('is asked of a silent relay again only for one it may not have heard is void', async () => {
      for (const [told, kind] of [[null, 'idle'], [true, 'idle'], [false, 'unreachable']] as const) {
        const { r, s } = await having(kept(told))
        r.deliveries = null
        expect(await sendOnce(s)).toEqual({ kind })
      }
      // Nor for one that was another relay's, which this one cannot settle (second review of #354).
      const elsewhere = [{ key: CARD, address: 'https://before.example', told: false }]
      const { r, s } = await having({ current: null, making: null, void: elsewhere })
      r.deliveries = null
      expect(await sendOnce(s)).toEqual({ kind: 'idle' })
    })

    it('is checked while one is being made, which only the relay can settle', async () => {
      const making = { key: CARD, address: ADDRESS, replaces: null, at: 1 }
      const { s, asked } = await having({ current: null, making, void: [] })
      expect(await sendOnce(s)).toMatchObject({ kind: 'sent' })
      expect(asked.cards).toBe(1)
    })

    // Second review of #354: each pass logged a 401 and, for one unheard, was tried again.
    it('waits, with nothing said, for this computer to enrol at a new relay', async () => {
      for (const told of [null, true, false]) {
        const { r, s, asked } = await having(kept(told))
        r.deliveries = 'not-enrolled'
        expect(await sendOnce(s, false, true)).toEqual({ kind: 'idle' })
        expect(asked.cards).toBe(0)
        expect(s.failures).toEqual([])
      }
    })
  })

  it('says of a phone put forward only what the relay still has after it (review of #353)', async () => {
    const { client, r } = relay()
    r.putBack = 204
    const at = (highestWaiting: number | null) =>
      agreeing({
        client,
        viewers: listOf(() => [ana]),
        sentTo: [ana],
        removed: [],
        cards: null,
        standings: [{ viewer: ana.viewer.key, ackedThrough: 1, highestWaiting }],
        had: () => 3,
        now: 0,
        failed: (err) => {
          throw err
        },
      })
    expect((await at(3)).standings).toEqual([{ viewer: ana.viewer.key, ackedThrough: 3, highestWaiting: null }])
    expect((await at(4)).standings).toEqual([{ viewer: ana.viewer.key, ackedThrough: 3, highestWaiting: 4 }])
  })

  it('runs an unfinished pass again soon, then less often, until it is done (review of #353)', async () => {
    const { r, client } = relay()
    r.hold(ana.viewer.key)
    r.end = null
    const waits: { ms: number; run: () => void }[] = []
    const viewers = listOf(() => [], [{ key: ana.viewer.key, ended: true }])
    const sender = createOutboxSender({ ...steps(await outbox(), [], client), viewers }, (ms, run) => {
      waits.push({ ms, run })
      return () => undefined
    })
    await sender.send()
    await sender.send()
    // The relay gone altogether meanwhile: someone removed may still have access there.
    r.deliveries = null
    await sender.send()
    expect(waits.map((w) => w.ms)).toEqual([RETRY_FIRST_MS, RETRY_FIRST_MS * 2, RETRY_FIRST_MS * 4])
    r.deliveries = 'list'
    r.end = 204
    await sender.send()
    expect(waits).toHaveLength(3)
    await sender.send()
    expect(waits).toHaveLength(3)
  })

  it('asks no less often for a pass unfinished than for one with something waiting (review of #353)', async () => {
    const { r, client } = relay()
    r.hold(ana.viewer.key)
    r.hold(ben.viewer.key)
    r.end = null
    const waits: number[] = []
    const viewers = listOf(() => [ben], [{ key: ana.viewer.key, ended: true }])
    const sender = createOutboxSender({ ...steps(await given(ben, 'a'), [], client), viewers }, (ms) => {
      waits.push(ms)
      return () => undefined
    })
    for (let i = 0; i < 6; i += 1) await sender.send()
    expect(waits.map((ms) => ms / RETRY_FIRST_MS)).toEqual([1, 2, 4, 8, 10, 10])
    expect(waits.at(-1)).toBe(ASK_AGAIN_MS)
  })

  it('puts back nobody removed while the relay was asked, and ends one removed as they were', async () => {
    const { r, client } = relay()
    r.putBack = 204
    let list = [ana]
    const s = { ...steps(await outbox(), null, client), viewers: listOf(() => list) }
    const slow = { ...client, deliveries: () => ((list = []), client.deliveries()) }
    await sendOnce({ ...s, relay: () => Promise.resolve(slow) })
    expect(r.putsBack).toEqual([])

    list = [ana]
    r.onAsk = () => (list = [])
    await sendOnce(s)
    expect(r.putsBack).toHaveLength(1)
    expect(r.ends).toEqual([ana.viewer.key])
    expect(r.boxes.size).toBe(0)
    expect(s.viewers.noted.times).toBe(0)
  })

  it('does not take a removal made while the relay answered for something it had forgotten', async () => {
    const { r, client } = relay()
    r.hold(ana.viewer.key)
    const removed: Removed[] = []
    const s = { ...steps(await outbox(), null, client), viewers: { ...listOf(() => [ana]), removed: () => [...removed] } }
    const slow = { ...client, deliveries: () => (removed.push({ key: ana.viewer.key, ended: true }), client.deliveries()) }
    await sendOnce({ ...s, relay: () => Promise.resolve(slow) })
    expect(r.ends).toEqual([])
    expect(s.viewers.noted.times).toBe(0)
  })

  it('is not tried again and again for that alone, by a relay that does not answer', async () => {
    const { r, client } = relay()
    const s = steps(await outbox(), [ana], client)
    for (const answer of [null, 500]) {
      r.deliveries = answer
      // `silent`: asked now and then all the same, to learn whether it is still there (KV-361).
      expect(await sendOnce(s)).toEqual({ kind: 'idle', silent: true })
    }
    // Nobody ever had access: the relay is not asked at all.
    r.deliveries = 'list'
    let asked = 0
    const counted = { ...client, deliveries: () => ((asked += 1), client.deliveries()) }
    expect(await sendOnce(steps(await outbox(), [], counted))).toEqual({ kind: 'idle' })
    expect(asked).toBe(0)
  })
})

describe('whether the relay is well, as each pass finds it (KV-361)', () => {
  function told() {
    const calls: unknown[] = []
    const health = {
      heard: (troubles: readonly unknown[]) => Promise.resolve(void calls.push(troubles)),
      silent: () => Promise.resolve((calls.push('silent'), 77)),
      clock: () => Promise.resolve(void calls.push('clock')),
      unused: () => Promise.resolve(void calls.push('unused')),
    }
    return { calls, health }
  }

  it('is what it said was wrong there, without what this computer does not know', async () => {
    const { r, client } = relay()
    r.hold(viewer(1).viewer.key)
    const { calls, health } = told()
    const s = { ...steps(await outbox(), [viewer(1)], client), health }
    expect(await sendOnce(s)).not.toHaveProperty('troubled')
    r.troubles = [{ kind: 'saving', since: 5 }, { kind: 'flooded', since: 5 }, { kind: 'saving', since: 6 }, { kind: 'retention', since: 1e300 }, { kind: 'backup', last: 'x' }, null]
    expect(await sendOnce(s)).toHaveProperty('troubled', 'soon')
    r.troubles = 'all is lost'
    expect(await sendOnce(s)).not.toHaveProperty('troubled')
    expect(calls).toEqual([[], [{ kind: 'saving', since: 5 }], []])
  })

  it('is silent for no answer and for one no relay gives, with something waiting or not', async () => {
    const { r, client } = relay()
    const { calls, health } = told()
    const box = await outbox()
    const s = { ...steps(box, [viewer(1)], client), health }
    r.deliveries = null
    await sendOnce(s)
    r.deliveries = 502
    await sendOnce(s)
    await box.give({ shareId: 'share-1', key: viewer(1).viewer.key }, items('a'))
    expect(await sendOnce(s)).toEqual({ kind: 'unreachable', since: 77 })
    expect(calls).toEqual(['silent', 'silent', 'silent'])
    // The line under the check-in gives the same date as the note at the top (review of #362).
    const sender = createOutboxSender(s, () => () => undefined)
    await sender.send()
    expect(sender.now().unreachableSince).toBe(77)
  })

  // Review of #362: it was told as silence, with "check that this computer is online".
  it('is the clock when it refuses for that, and silence for another refusal', async () => {
    const { r, client } = relay()
    const { calls, health } = told()
    const s = { ...steps(await outbox(), [viewer(1)], client), health }
    r.deliveries = 'clock'
    expect(await sendOnce(s)).toEqual({ kind: 'idle', silent: true })
    r.deliveries = 401
    await sendOnce(s)
    expect(calls).toEqual(['clock', 'silent'])
  })

  it('is nothing to anyone with nobody sent to, or once a card ended every share', async () => {
    const { r, client } = relay()
    const { calls, health } = told()
    r.deliveries = null
    const gone = { shareId: 's', viewer: viewer(2).viewer, ending: null } as unknown as Removed
    const s = steps(await outbox(), [viewer(1, { confirmed: false })], client)
    expect(await sendOnce({ ...s, health })).toEqual({ kind: 'idle' })
    // Someone removed is still asked about, and the relay may be gone for good.
    expect(await sendOnce({ ...s, viewers: listOf(() => [], [gone]), health })).toEqual({ kind: 'idle' })
    r.deliveries = 'ended'
    expect((await sendOnce({ ...steps(await outbox(), [viewer(1)], client), health })).kind).toBe('ended')
    expect(calls).toEqual(['unused', 'unused', 'unused'])
    // It answers for the one removed, with what is wrong there: that is nothing to anyone here.
    r.deliveries = 'list'
    r.troubles = [{ kind: 'backup', last: null }]
    const sent = await sendOnce({ ...s, viewers: listOf(() => [], [gone]), health })
    expect(sent).not.toHaveProperty('troubled')
    expect(calls.slice(3)).toEqual(['unused', []])
  })
})

describe('standingsIn and batchesOf', () => {
  it('reads the relay’s answer whole or not at all', () => {
    const key = Buffer.alloc(32, 2).toString('base64url')
    const good = { viewer: key, ackedThrough: 0, highestWaiting: null }
    expect(standingsIn({ status: 200, body: { viewers: [good] } })).toEqual([good])
    for (const bad of [
      { ...good, ackedThrough: -1 },
      { ...good, ackedThrough: '3' },
      { ...good, highestWaiting: 0 },
      { ...good, highestWaiting: undefined },
      { ...good, viewer: 'not a key' },
    ]) {
      expect(standingsIn({ status: 200, body: { viewers: [bad] } })).toBeNull()
    }
    expect(standingsIn({ status: 401, body: { viewers: [good] } })).toBeNull()
    expect(standingsIn(null)).toBeNull()
  })

  it('keeps a post within the envelopes the relay takes, and what a slow line carries in time', () => {
    const small = (stream: number): Envelope => ({ viewer: 'v', stream, sealed: 'A'.repeat(100) })
    const many = Array.from({ length: MAX_ENVELOPES_PER_POST * 2 + 1 }, (_, i) => small(i + 1))
    expect(batchesOf(many).map((b) => b.length)).toEqual([MAX_ENVELOPES_PER_POST, MAX_ENVELOPES_PER_POST, 1])
    const big = (stream: number): Envelope => ({ viewer: 'v', stream, sealed: 'A'.repeat(60 * 1024) })
    const bigs = Array.from({ length: 40 }, (_, i) => big(i + 1))
    const batches = batchesOf(bigs)
    for (const b of batches) {
      expect(b.reduce((n, e) => n + e.sealed.length + 128, 0)).toBeLessThanOrEqual(MAX_POST_BYTES_AT_MIN_UPLINK)
    }
    expect(batches.flat()).toEqual(bigs)
  })
})

describe('createOutboxSender: when it tries again (KV-304)', () => {
  /** A timer that runs nothing by itself: what was set, to run by hand. */
  function timers() {
    const set: { ms: number; run: () => void; cancelled: boolean }[] = []
    const later: Later = (ms, run) => {
      // Gone once run, as a fired timeout is.
      const t = {
        ms,
        run: () => {
          t.cancelled = true
          run()
        },
        cancelled: false,
      }
      set.push(t)
      return () => {
        t.cancelled = true
      }
    }
    return { set, later, live: () => set.filter((t) => !t.cancelled) }
  }

  it('is not asked again by itself once a recovery card ended every share, and says so once (review of #343)', async () => {
    const box = await outbox()
    const both = [viewer(1), viewer(2)]
    await box.give({ shareId: both[0]!.shareId, key: both[0]!.viewer.key }, items('a'))
    const { r, client } = relay()
    r.deliveries = 'ended'
    const s = steps(box, both, client)
    const fills: boolean[] = []
    s.fill = (ended) => Promise.resolve(fills.push(ended))
    const t = timers()
    const sender = createOutboxSender(s, t.later)
    await sender.send()
    await sender.send()
    expect(t.live()).toEqual([])
    expect(fills).toEqual([false, true])
    expect(s.failures).toEqual(['Check-ins are not sent: the relay says a recovery card ended every share.'])
    // Of everyone on the list, whether or not anything waits for them: a new check-in is not given.
    const now = sender.now()
    expect(now.stuck).toEqual({ [both[0]!.shareId]: 'ended', [both[1]!.shareId]: 'ended' })
    expect(now.unreachableSince).toBeNull()
  })

  it('gives and sends what was kept out, in the pass that finds the relay takes it again (review of #343)', async () => {
    const box = await outbox()
    const ana = viewer(1)
    const { r, client } = relay()
    r.hold(ana.viewer.key)
    const s = steps(box, [ana], client)
    let made = items('a')
    s.fill = async (ended) => {
      if (!ended) await box.give({ shareId: ana.shareId, key: ana.viewer.key }, made)
    }
    const sender = createOutboxSender(s, () => () => undefined)
    r.deliveries = 'ended'
    await sender.send()
    // Collected already, so nothing at all waits: the relay is still asked.
    await box.acknowledged(ana.shareId, 1)
    r.ack(ana.viewer.key, 1)
    made = items('a', 'b')
    await sender.send()
    expect(sender.now().stuck).toEqual({ [ana.shareId]: 'ended' })
    expect(box.streams()![0]!.given).toEqual(['a'])
    r.deliveries = null
    await sender.send()
    expect(sender.now().stuck).toEqual({ [ana.shareId]: 'ended' })
    expect(box.streams()![0]!.given).toEqual(['a'])
    r.deliveries = 'list'
    await sender.send()
    expect(r.posts.flat().map((e) => e.stream)).toEqual([2])
    expect(sender.now().stuck).toEqual({})
  })

  it('tries again soon and then less often while the relay does not answer, and says since when', async () => {
    const box = await outbox()
    const ana = viewer(1)
    await box.give({ shareId: ana.shareId, key: ana.viewer.key }, items('a'))
    const { r, client } = relay()
    r.hold(ana.viewer.key)
    r.deliveries = null
    const s = steps(box, [ana], client)
    const t = timers()
    const sender = createOutboxSender(s, t.later)
    const waits: number[] = []
    const first = s.clock.now
    for (let i = 0; i < 8; i += 1) {
      await sender.send()
      const [live] = t.live()
      waits.push(live!.ms)
      s.clock.now += live!.ms
    }
    expect(waits).toEqual([30_000, 60_000, 120_000, 240_000, 480_000, RETRY_MOST_MS, RETRY_MOST_MS, RETRY_MOST_MS])
    expect(waits[0]).toBe(RETRY_FIRST_MS)
    expect(sender.now().unreachableSince).toBe(first)
    // Back: sent, asked again in a few minutes for what was acknowledged, and the wait starts over.
    r.deliveries = 'list'
    await sender.send()
    expect(t.live().map((x) => x.ms)).toEqual([ASK_AGAIN_MS])
    expect(sender.now().unreachableSince).toBeNull()
    r.ack(ana.viewer.key, 1)
    await sender.send()
    expect(t.live()).toEqual([])
    r.deliveries = null
    await box.give({ shareId: ana.shareId, key: ana.viewer.key }, items('b'))
    await sender.send()
    expect(t.live().map((x) => x.ms)).toEqual([RETRY_FIRST_MS])
  })

  it('asks a silent relay again now and then with nothing waiting, and one in trouble each hour (KV-361)', async () => {
    const { r, client } = relay()
    r.hold(viewer(1).viewer.key)
    const t = timers()
    const sender = createOutboxSender(steps(await outbox(), [viewer(1)], client), t.later)
    r.deliveries = null
    await sender.send()
    expect(t.live().map((x) => x.ms)).toEqual([RETRY_MOST_MS])
    // Nothing waits for it, so the line under the check-in does not say that it is waited on.
    expect(sender.now().unreachableSince).toBeNull()
    await sender.send()
    expect(t.live().map((x) => x.ms)).toEqual([RETRY_MOST_MS])
    r.deliveries = 'list'
    r.troubles = [{ kind: 'backup', last: null }, { kind: 'saving', since: 5 }]
    await sender.send()
    expect(t.live().map((x) => x.ms)).toEqual([ASK_TROUBLED_MS])
    // Backups are daily: asked no more often for them alone (review of #362).
    r.troubles = [{ kind: 'backup', last: null }]
    await sender.send()
    expect(t.live().map((x) => x.ms)).toEqual([ASK_BACKUP_MS])
    r.troubles = undefined
    await sender.send()
    expect(t.live()).toEqual([])
  })

  it('keeps one timer at a time, and shares a pass asked for while one is waiting to run', async () => {
    const box = await outbox()
    const ana = viewer(1)
    await box.give({ shareId: ana.shareId, key: ana.viewer.key }, items('a'))
    const { r, client } = relay()
    r.hold(ana.viewer.key)
    const s = steps(box, [ana], client)
    const t = timers()
    const sender = createOutboxSender(s, t.later)
    await sender.send()
    await sender.send()
    expect(t.live()).toHaveLength(1)
    // Run by its timer, it sets the next.
    t.live()[0]!.run()
    await sender.send()
    expect(t.live()).toHaveLength(1)
    const a = sender.send()
    const b = sender.send()
    expect(a).toBe(b)
    await a
  })

  it('fills before each pass, inside it: a fill asked for while one posts waits for it (review of #305)', async () => {
    const box = await outbox()
    const ana = viewer(1)
    await box.give({ shareId: ana.shareId, key: ana.viewer.key }, items('a'))
    const { r, client } = relay()
    r.hold(ana.viewer.key)
    const said: string[] = []
    let release: () => void = () => undefined
    const held = new Promise<void>((done) => {
      release = done
    })
    const s = steps(box, [ana], client)
    const posting = client.postEnvelopes.bind(client)
    client.postEnvelopes = async (batch) => {
      said.push('post starts')
      await held
      said.push('post ends')
      return posting(batch)
    }
    s.fill = () => {
      said.push('fill')
      return Promise.resolve()
    }
    const sender = createOutboxSender(s, () => () => undefined)
    const first = sender.send()
    await new Promise((done) => setTimeout(done, 20))
    const second = sender.send()
    await new Promise((done) => setTimeout(done, 20))
    release()
    await Promise.all([first, second])
    expect(said).toEqual(['fill', 'post starts', 'post ends', 'fill'])
  })

  it('tries again, not saying the relay is unreachable, after a pass the outbox failed', async () => {
    const box = await outbox()
    const ana = viewer(1)
    await box.give({ shareId: ana.shareId, key: ana.viewer.key }, items('a'))
    const { r, client } = relay()
    r.hold(ana.viewer.key)
    const s = steps(box, [ana], client)
    s.viewers.load = () => Promise.reject(new Error('list gone'))
    const t = timers()
    const sender = createOutboxSender(s, t.later)
    await sender.send()
    expect(s.failures).toEqual(['list gone'])
    expect(sender.now().unreachableSince).toBeNull()
    expect(t.live().map((x) => x.ms)).toEqual([RETRY_FIRST_MS])
  })
})

describe('deliveryOf: whether a check-in reached each viewer (KV-304)', () => {
  const checkIn = (id: string, capturedAt = '2026-12-05T09:00:00.000Z') => ({ id, personId: 'p', capturedAt })
  const notTried = { lastAt: null, unreachableSince: null, stuck: {} }

  it('says waiting, then sent, then collected, as the outbox and the relay move', async () => {
    const box = await outbox()
    const ana = viewer(1)
    await box.give({ shareId: ana.shareId, key: ana.viewer.key }, items('a', 'b'))
    const { r, client } = relay()
    r.hold(ana.viewer.key)
    const say = () => deliveryOf(checkIn('b'), [ana], box.streams(), notTried).viewers
    expect(say()).toEqual([{ shareId: 'share-1', name: 'Ana', state: 'waiting' }])
    const s = steps(box, [ana], client)
    await sendOnce(s)
    expect(say()).toEqual([{ shareId: 'share-1', name: 'Ana', state: 'sent' }])
    r.ack(ana.viewer.key, 1)
    await sendOnce(s)
    expect(say()).toEqual([{ shareId: 'share-1', name: 'Ana', state: 'sent' }])
    expect(deliveryOf(checkIn('a'), [ana], box.streams(), notTried).viewers).toEqual([{ shareId: 'share-1', name: 'Ana', state: 'collected' }])
    r.ack(ana.viewer.key, 2)
    await sendOnce(s)
    expect(say()).toEqual([{ shareId: 'share-1', name: 'Ana', state: 'collected' }])
  })

  it('says waiting for one not given yet, and names a check-in left out as too long', async () => {
    const box = await outbox()
    const ana = viewer(1)
    expect(deliveryOf(checkIn('a'), [ana], box.streams(), notTried).viewers).toEqual([{ shareId: 'share-1', name: 'Ana', state: 'waiting' }])
    await box.give({ shareId: ana.shareId, key: ana.viewer.key }, [{ id: 'long', message: 'x'.repeat(70 * 1024) }])
    expect(deliveryOf(checkIn('long'), [ana], box.streams(), notTried).viewers).toEqual([
      { shareId: 'share-1', name: 'Ana', state: 'not-sendable' },
    ])
  })

  it('names only viewers it is sent to: theirs, confirmed, not being removed, from their start on', () => {
    const list = [
      viewer(1),
      viewer(2, { confirmed: false }),
      viewer(1, { shareId: 'share-3', name: 'Cy', ending: '2026-12-02T09:00:00.000Z' }),
      viewer(1, { shareId: 'share-4', name: 'Di', personId: 'q' }),
      viewer(1, { shareId: 'share-5', name: 'Ed', from: '2026-12-06T09:00:00.000Z' }),
      viewer(1, { shareId: 'share-6', name: 'Flo', approvedAt: '2026-12-07T09:00:00.000Z' }),
    ]
    expect(deliveryOf(checkIn('a'), list, [], notTried).viewers.map((v) => v.name)).toEqual(['Ana'])
    expect(deliveryOf(checkIn('a'), null, null, notTried)).toEqual({ viewers: [], unreachableSince: null })
  })

  it('says a viewer the relay would not take as stuck, and why, until a pass finds otherwise (review of #305)', async () => {
    const box = await outbox()
    const ana = viewer(1)
    await box.give({ shareId: ana.shareId, key: ana.viewer.key }, items('a'))
    const { r, client } = relay()
    r.hold(ana.viewer.key)
    r.postAnswer = 507
    const s = steps(box, [ana], client)
    const sender = createOutboxSender(s, () => () => undefined)
    await sender.send()
    expect(sender.now().stuck).toEqual({ [ana.shareId]: 'full' })
    expect(deliveryOf(checkIn('a'), [ana], box.streams(), sender.now()).viewers).toEqual([
      { shareId: ana.shareId, name: 'Ana', state: 'stuck', why: 'full' },
    ])
    r.postAnswer = 'ok'
    await sender.send()
    expect(sender.now().stuck).toEqual({})
    expect(deliveryOf(checkIn('a'), [ana], box.streams(), sender.now()).viewers[0]!.state).toBe('sent')
    // Collected stays collected, whatever the relay says of that viewer now.
    await box.acknowledged(ana.shareId, 1)
    const refusing = { lastAt: 1, unreachableSince: null, stuck: { [ana.shareId]: 'full' as const } }
    expect(deliveryOf(checkIn('a'), [ana], box.streams(), refusing).viewers[0]!.state).toBe('collected')
  })

  it('says since when the relay has not answered, only while something is waiting', async () => {
    const box = await outbox()
    const ana = viewer(1)
    await box.give({ shareId: ana.shareId, key: ana.viewer.key }, items('a'))
    const down = { lastAt: 9, unreachableSince: 5, stuck: {} }
    expect(deliveryOf(checkIn('a'), [ana], box.streams(), down).unreachableSince).toBe(5)
    await box.acknowledged(ana.shareId, 1)
    expect(deliveryOf(checkIn('a'), [ana], box.streams(), down).unreachableSince).toBeNull()
  })
})

describe('deletedThere: whose phones have deleted what was deleted here (KV-325)', () => {
  const notTried = { lastAt: null, unreachableSince: null, stuck: {} }

  it('says waiting from the moment one is deleted, and done only once the phone has taken the deletion', async () => {
    const box = await outbox()
    const ana = viewer(1)
    await box.give({ shareId: ana.shareId, key: ana.viewer.key }, items('a', 'b', 'c'))
    const { r, client } = relay()
    r.hold(ana.viewer.key)
    const s = steps(box, [ana], client)
    const say = (...ids: string[]) => {
      const { done, waiting } = deletedThere('p', ids, [ana], box.streams(), notTried).viewers[0]!
      return { done, waiting }
    }
    // Never offered: on nobody's phone. Nor is one this viewer was never given.
    expect(say('a', 'x')).toEqual({ done: 0, waiting: 0 })
    await sendOnce(s)
    expect(say('a')).toEqual({ done: 0, waiting: 1 })
    r.ack(ana.viewer.key, 3)
    await sendOnce(s)
    // On the phone, and no pass has seen that it was deleted yet: still not done.
    expect(say('a', 'b')).toEqual({ done: 0, waiting: 2 })
    await box.followDeleted(ana.shareId, ['a', 'b'])
    await sendOnce(s)
    expect(say('a', 'b')).toEqual({ done: 0, waiting: 2 })
    r.ack(ana.viewer.key, 4)
    await sendOnce(s)
    expect(say('a', 'b')).toEqual({ done: 1, waiting: 1 })
    r.ack(ana.viewer.key, 5)
    await sendOnce(s)
    expect(say('a', 'b')).toEqual({ done: 2, waiting: 0 })
  })

  it('names those still sent to, whether or not anything was deleted, and why one is not posted to', () => {
    const list = [
      viewer(1),
      viewer(2, { confirmed: false }),
      viewer(1, { shareId: 'share-3', name: 'Cy', ending: '2026-12-02T09:00:00.000Z' }),
      viewer(1, { shareId: 'share-4', name: 'Di', personId: 'q' }),
    ]
    const stuck = { ...notTried, stuck: { 'share-1': 'full' as const } }
    expect(deletedThere('p', [], list, [], stuck)).toEqual({
      known: true,
      deletions: 0,
      viewers: [{ shareId: 'share-1', name: 'Ana', done: 0, waiting: 0, stuck: 'full' }],
    })
    expect(deletedThere('p', ['a'], null, [], notTried)).toEqual({ known: false, deletions: 1, viewers: [] })
    expect(deletedThere('p', ['a'], list, null, notTried)).toMatchObject({ known: false })
    // Sent to nobody: an outbox that will not open is no doubt about them (review of #326).
    expect(deletedThere('r', ['a'], list, null, notTried)).toEqual({ known: true, deletions: 1, viewers: [] })
  })
})

describe('onPhones: whose phones a deletion is about to reach (review of #326)', () => {
  it('names only those who may have one of the check-ins chosen', async () => {
    const box = await outbox()
    const [ana, ben, cy] = [viewer(1), viewer(2, { name: 'Ben' }), viewer(2, { shareId: 'share-3', name: 'Cy', personId: 'q' })]
    await box.give({ shareId: ana.shareId, key: ana.viewer.key }, items('a', 'b'))
    // Ben's history begins later: never given a.
    await box.give({ shareId: ben.shareId, key: ben.viewer.key }, items('b'))
    const { r, client } = relay()
    r.hold(ana.viewer.key)
    r.hold(ben.viewer.key)
    const names = (...ids: string[]) => onPhones('p', ids, [ana, ben, cy], box.streams()).names
    // Given, and never offered: taken out, so no phone is reached.
    expect(names('a', 'b')).toEqual([])
    await sendOnce(steps(box, [ana, ben], client))
    expect(names('a')).toEqual(['Ana'])
    expect(names('a', 'b')).toEqual(['Ana', 'Ben'])
    expect(names('x')).toEqual([])
    r.ack(ana.viewer.key, 2)
    await sendOnce(steps(box, [ana, ben], client))
    expect(names('a')).toEqual(['Ana'])
    // Given since, and not offered.
    await box.give({ shareId: ana.shareId, key: ana.viewer.key }, items('c'))
    expect(names('c')).toEqual([])
  })

  it('cannot tell without the list, or without the outbox once somebody is sent to', () => {
    const [ana, ended] = [viewer(1), viewer(2, { ending: '2026-12-02T09:00:00.000Z' })]
    expect(onPhones('p', ['a'], null, [])).toEqual({ known: false, names: [] })
    expect(onPhones('p', ['a'], [ana], null)).toEqual({ known: false, names: [] })
    expect(onPhones('q', ['a'], [ana], null)).toEqual({ known: true, names: [] })
    expect(onPhones('p', ['a'], [ended], null)).toEqual({ known: true, names: [] })
  })
})
