import { describe, expect, it } from 'vitest'
import { type SharedRecord, toShared } from '@kinvue/core/share'
import { checkInMessage, deletionMessage } from '@kinvue/core/sync/message'
import { type Held, shownIn, withoutDeleted } from '../check-ins'
import { NewerKeptError, readKept, UnreadableKeptError } from '../keeping'
import { newSecrets, publicKeys, random32 } from '../crypto'
import { createShareStore, type LiveShare } from '../shares'
import { deviceKeys, history, memory } from './helpers'

/** What a screen reads out of what is held, and the list of shares it is held under. */

const VIEWER = { shareId: 'a-share', painNote: false }
const shared = (n: number): SharedRecord[] =>
  history(n).flatMap((r) => toShared(r, VIEWER) ?? [])

const KEY = 'JUO5L_EJVRFHatyDadtt3JM2ZaEZeN2hQE7hBmypVZ0'
/** Held as given: the links and signatures are `check-ins.ts`'s to check when it loads. */
const holding = (...messages: string[]): Held => ({
  envelopes: messages.map((message, i) => ({
    signed: ['kinvue-envelope/1', KEY, i + 1, i === 0 ? '0'.repeat(64) : 'a'.repeat(64), message].join('\n'),
    signature: '',
  })),
  link: '',
  trouble: null,
})

describe('what is held, as a screen shows it', () => {
  it('is ordered by when each was taken, not by its place in the stream', () => {
    const [a, b, c] = shared(3) as [SharedRecord, SharedRecord, SharedRecord]
    const { checkIns, aside } = shownIn(holding(...[b, c, a].map(checkInMessage)))
    expect(checkIns).toEqual([a, b, c])
    expect(aside).toEqual([])
  })

  it('holds one it cannot read aside, with why, and shows the rest', () => {
    const [a, b] = shared(2) as [SharedRecord, SharedRecord]
    const newer = JSON.stringify({ kind: 'check-in', record: { ...a, format: 99 } })
    const { checkIns, aside } = shownIn(holding(newer, '{"kind":"later"}', checkInMessage(b)))
    expect(checkIns).toEqual([b])
    expect(aside).toEqual([
      { stream: 1, why: expect.stringContaining('newer format (99)'), kind: 'newer' },
      { stream: 2, why: expect.stringContaining('"later"'), kind: 'newer' },
    ])
  })

  it('does not send a caregiver to an update for what no version reads', () => {
    const [a] = shared(1) as [SharedRecord]
    const { format: _, ...broken } = a
    const { aside } = shownIn(holding('not json', JSON.stringify({ kind: 'check-in', record: broken })))
    expect(aside.map((x) => x.kind)).toEqual(['unreadable', 'unreadable'])
  })

  it('shows one check-in for two copies, and holds a different one under its id aside', () => {
    const [a, b] = shared(2) as [SharedRecord, SharedRecord]
    const { checkIns, aside } = shownIn(
      holding(...[a, a, { ...b, id: a.id }].map(checkInMessage)),
    )
    expect(checkIns).toEqual([a])
    expect(aside).toEqual([{ stream: 3, why: expect.stringContaining('under the same id'), kind: 'differs' }])
  })
})

describe('a check-in deleted at the check-in computer (KV-325)', () => {
  const kept = async (...messages: string[]) => withoutDeleted(holding(...messages))

  it('leaves only its link, and is said to have been deleted, not when or which', async () => {
    const [a, b] = shared(2) as [SharedRecord, SharedRecord]
    const held = await kept(checkInMessage(a), checkInMessage(b), deletionMessage(a.id))
    expect(Object.keys(held.envelopes[0]!)).toEqual(['deleted'])
    expect(JSON.stringify(held)).not.toContain(a.capturedAt)
    expect(shownIn(held)).toEqual({ checkIns: [b], aside: [], deleted: { count: 1, latest: false } })
  })

  it('is deleted in every copy, whichever came first, and when this app cannot read it', async () => {
    const [a] = shared(1) as [SharedRecord]
    const newer = JSON.stringify({ kind: 'check-in', record: { ...a, format: 99 } })
    const held = await kept(checkInMessage(a), newer, deletionMessage(a.id), checkInMessage(a))
    expect(JSON.stringify(held)).not.toContain(a.capturedAt)
    expect(shownIn(held)).toMatchObject({ checkIns: [], aside: [], deleted: { count: 1, latest: true } })
  })

  it('says when what is latest is not what was', async () => {
    const [a, b, c] = shared(3) as [SharedRecord, SharedRecord, SharedRecord]
    const last = await kept(...[a, b].map(checkInMessage), deletionMessage(b.id))
    expect(shownIn(last).deleted).toEqual({ count: 1, latest: true })
    const since = await kept(...[a, b].map(checkInMessage), deletionMessage(b.id), checkInMessage(c))
    expect(shownIn(since).deleted).toEqual({ count: 1, latest: false })
  })

  it('changes nothing when nothing was deleted, or for a check-in this phone never had', async () => {
    const [a] = shared(1) as [SharedRecord]
    const plain = holding(checkInMessage(a))
    expect(await withoutDeleted(plain)).toBe(plain)
    const other = holding(checkInMessage(a), deletionMessage('never-sent'))
    expect(await withoutDeleted(other)).toEqual(other)
    expect(shownIn(other)).toEqual({ checkIns: [a], aside: [], deleted: { count: 0, latest: false } })
  })
})

const ID = '11111111-2222-4333-8444-555555555555'
const live = async (id = ID): Promise<LiveShare> => ({
  id,
  ended: false,
  name: null,
  pairedAt: '2026-12-20T17:00:00.000Z',
  address: 'https://relay.example',
  device: (await deviceKeys()).keys,
  secrets: await newSecrets(),
  filesKey: await random32(),
  voidCards: [],
  countdown: null,
  lost: null,
})

describe('the list of shares', () => {
  it('keeps one, and leaves one kept already as it was', async () => {
    const secrets = memory()
    const share = await live()
    await createShareStore(secrets).add(share)
    await createShareStore(secrets).add({ ...(await live()), id: share.id })
    expect(await createShareStore(secrets).list()).toEqual([share])
  })

  it('keeps every one added at once', async () => {
    const store = createShareStore(memory())
    const ids = [1, 2, 3].map((n) => ID.replace('1', String(n)))
    await Promise.all(ids.map(async (id) => store.add(await live(id))))
    expect((await store.list()).map((s) => s.id).sort()).toEqual(ids.sort())
  })

  it('ends one without touching another, its keys gone in that write', async () => {
    const secrets = memory()
    const store = createShareStore(secrets)
    const [first, second] = [await live(), await live(ID.replace('1', '2'))]
    await store.add(first)
    await store.add(second)
    await store.end(first.id)
    expect(await store.list()).toEqual([{ id: first.id, ended: true, name: null }, second])
    expect(secrets.kept.get('shares')).not.toContain(first.secrets.signSeed)
    expect(secrets.kept.get('shares')).not.toContain(first.device.key)
    expect(secrets.kept.get('shares')).not.toContain(first.filesKey)
  })

  it('keeps the caregiver’s name for someone, through the share ending, and nothing else of it', async () => {
    const secrets = memory()
    const store = createShareStore(secrets)
    const first = await live()
    await store.add(first)
    await store.rename(first.id, '  Mum ')
    expect(await store.list()).toEqual([{ ...first, name: 'Mum' }])
    expect(await store.rename(first.id, '  ')).toBe('empty')
    await expect(store.rename('nobody', 'Dad')).rejects.toThrow('no such share')
    await store.end(first.id)
    expect(await store.list()).toEqual([{ id: first.id, ended: true, name: 'Mum' }])
  })

  it('reads an entry kept without a name or a date as having none, never as a list that is lost', async () => {
    const secrets = memory()
    const { name: _name, pairedAt: _at, ...before } = await live()
    const ended = { id: '99999999-2222-4333-8444-555555555555', ended: true }
    secrets.kept.set('shares', JSON.stringify({ version: 1, shares: [before, ended] }))
    expect(await createShareStore(secrets).list()).toEqual([
      { ...before, name: null, pairedAt: null },
      { ...ended, name: null },
    ])
  })

  it('gives one name to one person, of two saved at the same moment (review of #319)', async () => {
    const store = createShareStore(memory())
    const [first, second] = [await live(), await live('99999999-2222-4333-8444-555555555555')]
    await store.add(first)
    await store.add(second)
    expect(await Promise.all([store.rename(first.id, 'Mum'), store.rename(second.id, 'mum')])).toEqual([
      null,
      'taken',
    ])
    expect((await store.list()).map((s) => s.name)).toEqual(['Mum', null])
    // One that has ended gives its name up: the same person, paired with again.
    await store.end(first.id)
    expect(await store.rename(second.id, 'Mum')).toBeNull()
  })

  it.each<[string, (s: LiveShare) => unknown]>([
    ['an id that could name another file', (s) => ({ ...s, id: '../x' })],
    ['no word on whether it ended', (s) => ({ ...s, ended: undefined })],
    ['a relay in the clear', (s) => ({ ...s, address: 'http://relay.example' })],
    ['a device key that is not one', (s) => ({ ...s, device: { ...s.device, key: 'x' } })],
    ['no key for its check-ins', (s) => ({ ...s, filesKey: undefined })],
    ['a secret that is not one', (s) => ({ ...s, secrets: { ...s.secrets, signSeed: 'x' } })],
    ['a void card that is not a card', (s) => ({ ...s, voidCards: ['x'] })],
    ['a card in use that is not one', (s) => ({ ...s, countdown: { card: 'x', endsAt: 1 } })],
  ])('is refused whole over an entry with %s, and never written over', async (_what, change) => {
    const secrets = memory()
    const text = JSON.stringify({ version: 1, shares: [await live(ID.replace('1', '3')), change(await live())] })
    secrets.kept.set('shares', text)
    const store = createShareStore(secrets)
    await expect(store.list()).rejects.toThrow(UnreadableKeptError)
    await expect(store.add(await live(ID.replace('1', '4')))).rejects.toThrow(UnreadableKeptError)
    expect(secrets.kept.get('shares')).toBe(text)
  })

  it('reads an entry from before a lost relay was counted, or with a count that is not one, as none (KV-364)', async () => {
    const secrets = memory()
    const { lost: _lost, ...before } = await live()
    for (const entry of [before, { ...before, lost: { since: 'Tuesday' } }]) {
      secrets.kept.set('shares', JSON.stringify({ version: 2, shares: [entry] }))
      expect(await createShareStore(secrets).list()).toEqual([{ ...before, lost: null }])
    }
  })

  it('reads an entry from before there were cards as knowing of none (KV-336)', async () => {
    const secrets = memory()
    const { voidCards: _void, countdown: _countdown, lost: _lost, ...before } = await live()
    secrets.kept.set('shares', JSON.stringify({ version: 1, shares: [before] }))
    const store = createShareStore(secrets)
    expect(await store.list()).toEqual([{ ...before, voidCards: [], countdown: null, lost: null }])
    const cards = { voidCards: [before.device.key], countdown: { card: before.device.key, endsAt: 1 } }
    await store.heardOfCards(ID, cards)
    expect(await createShareStore(secrets).get(ID)).toEqual({ ...before, ...cards, lost: null })
    // Written as a version a build from before refuses, and would not write back without them.
    expect(JSON.parse(secrets.kept.get('shares') ?? '')).toMatchObject({ version: 2 })
    await expect(readKept(secrets, 'shares', 1, 'It')).rejects.toThrow(NewerKeptError)
    await store.end(ID)
    const ended = secrets.kept.get('shares')
    await store.heardOfCards(ID, cards)
    // As it was in storage too, where what is read back would not show it.
    expect(secrets.kept.get('shares')).toBe(ended)
    expect(await store.get(ID)).toEqual({ id: ID, ended: true, name: before.name })
  })

  it('is refused naming one share twice', async () => {
    const secrets = memory()
    const share = await live()
    secrets.kept.set('shares', JSON.stringify({ version: 1, shares: [share, share] }))
    await expect(createShareStore(secrets).list()).rejects.toThrow('twice')
  })
})

describe('what is kept under a name', () => {
  it.each([
    ['{"version":2}', NewerKeptError],
    ['{"version":0}', UnreadableKeptError],
    ['{}', UnreadableKeptError],
    ['[]', UnreadableKeptError],
    ['{', UnreadableKeptError],
  ])('reads %s as what it is not', async (text, error) => {
    const place = memory()
    place.kept.set('x', text)
    await expect(readKept(place, 'x', 1, 'It')).rejects.toThrow(error)
  })
})

it('makes keys the relay takes, different each time', async () => {
  const [a, b] = [await publicKeys(await newSecrets()), await publicKeys(await newSecrets())]
  expect(new Set([a.key, a.receiveKey, b.key, b.receiveKey]).size).toBe(4)
})
