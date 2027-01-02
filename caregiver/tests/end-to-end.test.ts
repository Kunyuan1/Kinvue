import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { shareSince, toShared } from '@kinvue/core/share'
import type { SessionRecord } from '@kinvue/core/session/types'
import type { TrustCipher } from '../../app/main/cipher'
import type { ApprovedViewer } from '../../app/main/device-viewers'
import { createOutboxStore } from '../../app/main/outbox'
import { fillOnce } from '../../app/main/outbox-fill'
import { RENEW_AFTER_MS, sendOnce } from '../../app/main/outbox-send'
import { createCheckInStore, whoseOf } from '../check-ins'
import { createCaregiverClient } from '../phone'
import { createShareStore } from '../shares'
import { history, type Household, household, phone } from './helpers'

/**
 * The whole way (KV-315, #42): the check-in device pairs, fills its outbox from a history,
 * seals and posts with its own code; the household's relay carries it over HTTP; the phone
 * pairs, opens, checks, keeps, acknowledges, and deletes when it is removed. Until this, only
 * stand-ins had received anything.
 */

const cipher: TrustCipher = {
  holdsKey: true,
  encrypts: true,
  available: async () => true,
  lockedLooksLikeForeign: false,
  seal: async (text) => Buffer.from(`ours:${text}`).toString('base64'),
  open: async (sealed) => Buffer.from(sealed, 'base64').toString().slice('ours:'.length),
  keyed: () => true,
}

let home: Household
let dir: string
beforeEach(async () => {
  home = await household()
  dir = await mkdtemp(join(tmpdir(), 'kinvue-end-to-end-'))
})
afterEach(async () => {
  await home.close()
  await rm(dir, { recursive: true, force: true })
})

/** The check-in device's outbox over `records`, sending to whoever is in `viewers`. */
function sending(records: SessionRecord[], viewers: ApprovedViewer[], gone: string[] = []) {
  const outbox = createOutboxStore(join(dir, 'outbox.json'), cipher)
  const list = {
    load: async () => 'ready' as const,
    list: () => viewers,
    removed: () => [],
    endedAtRelay: async () => undefined,
    disagreed: { now: () => null, note: async () => undefined, clear: async () => undefined },
    cards: {
      now: () => null,
      making: async () => undefined,
      made: async () => undefined,
      settled: async () => undefined,
      voided: async () => undefined,
      used: async () => undefined,
    },
  }
  const failed = (err: unknown): void => {
    throw err
  }
  return async () => {
    await fillOnce({
      viewers: list,
      outbox,
      sessions: async () => records,
      deleted: async () => gone,
      failed,
    })
    return sendOnce({
      viewers: list,
      outbox,
      relay: async () => home.client,
      sealer: () => home.sealer,
      now: () => home.clock.at,
      failed,
    })
  }
}

/** Both people at their screens, pairing as they would. The viewer, as the device keeps them. */
async function pairWith(client: ReturnType<typeof createCaregiverClient>, painNote: boolean) {
  const opened = await home.pairing.open()
  if (opened.step !== 'waiting') throw new Error(opened.step)
  await client.pairing.start(home.base, opened.pairing)
  await home.pairing.poll()
  const here = await client.pairing.poll()
  const there = await home.pairing.poll()
  if (here.step !== 'code' || there.step !== 'code') throw new Error(`${here.step} ${there.step}`)
  expect(here.code).toBe(there.code)
  const viewer = home.pairing.viewer()
  await home.pairing.confirm()
  const paired = await client.pairing.compared(true)
  const done = paired.step === 'paired' ? paired : await client.pairing.poll()
  if (done.step !== 'paired' || viewer === null) throw new Error(done.step)
  const approved: ApprovedViewer = {
    shareId: 'the-share',
    personId: 'pat',
    viewer,
    name: 'Ana',
    painNote,
    approvedAt: new Date(home.clock.at).toISOString(),
    from: '2026-01-01T00:00:00.000Z',
    confirmed: true,
    ending: null,
  }
  return { share: done.share, approved }
}

it('carries check-ins from the device to the phone, and takes them back', async () => {
  const kept = phone()
  const open = () => createCaregiverClient({ phone: kept, now: () => home.clock.at, thisMachine: true })
  let client = open()
  const { share, approved } = await pairWith(client, true)
  const viewers = [approved]
  const records = history(9)
  records[8] = { ...records[8]!, answers: { ...records[8]!.answers, painNote: 'the left knee' } }
  const send = sending(records, viewers)
  const as = { shareId: 'the-share', painNote: true }
  const expected = () => shareSince(records, 'pat', as, approved.from!)

  // Sent, received, and exactly what the share tables let leave: the share's id for the
  // person's, and the pain note only because it was granted.
  expect(await send()).toMatchObject({ kind: 'sent', posted: 9 })
  expect(await client.receive(share)).toEqual({ kind: 'received', added: 9, trouble: null, ack: 'done' })
  const read = await client.read(share)
  expect(read).toEqual({
    ended: false,
    trouble: null,
    checkIns: expected(),
    aside: [],
    deleted: { count: 0, latest: false },
  })
  expect(expected()).toHaveLength(9)
  expect(JSON.stringify(read)).toContain('the left knee')
  expect(JSON.stringify([...kept.files.kept])).not.toContain('"pat"')

  // Acknowledged: the device lets them go, and has nothing left to send.
  await send()
  const outbox = await cipher.open(JSON.parse(await readFile(join(dir, 'outbox.json'), 'utf8')).sealed as string)
  expect(outbox).not.toContain('the left knee')
  expect(await send()).toMatchObject({ kind: 'sent', posted: 0, waiting: 0 })

  // An older check-in, restored on the device later, comes last and is shown in its place.
  const older = { ...history(12)[0]!, id: 'restored' }
  records.unshift(older)
  await send()
  client = open()
  expect(await client.receive(share)).toMatchObject({ added: 1, trouble: null })
  expect(await client.read(share)).toMatchObject({ checkIns: expected() })
  expect(expected()[0]?.id).toBe('restored')

  // The relay ending it by itself deletes nothing: only the check-in computer can (KV-317).
  await home.relay.revoke(approved.viewer.key, home.clock.at)
  expect(await client.receive(share)).toEqual({ kind: 'ended-unconfirmed' })
  expect(await client.read(share)).toMatchObject({ checkIns: expected() })

  // Removed at the check-in computer: the next contact deletes everything here.
  expect((await home.client.endViewer(approved.viewer.key))?.status).toBe(204)
  expect(await client.receive(share)).toEqual({ kind: 'ended' })
  expect(await client.read(share)).toEqual({ ended: true })
  expect(kept.files.kept.size).toBe(0)
})

it('takes a check-in sealed again after thirteen days as the one it holds (T13)', async () => {
  const kept = phone()
  /** Fetches, and is never able to acknowledge: a phone killed in between, each time. */
  let deaf = true
  const client = createCaregiverClient({
    phone: kept,
    thisMachine: true,
    now: () => home.clock.at,
    fetch: async (input, init) => {
      if (deaf && String(input).endsWith('/v1/ack')) throw new TypeError('network')
      return fetch(input, init)
    },
  })
  const { share, approved } = await pairWith(client, false)
  const send = sending(history(3), [approved])
  await send()
  expect(await client.receive(share)).toMatchObject({ added: 3, ack: 'owed' })
  const boxes = async () =>
    (await home.relay.fetch(approved.viewer.key, home.clock.at)).map((w) => w.sealed)
  const before = await boxes()

  home.clock.at += RENEW_AFTER_MS
  expect(await send()).toMatchObject({ kind: 'sent', posted: 3 })
  const after = await boxes()
  expect(after).toHaveLength(3)
  expect(after.some((sealed) => before.includes(sealed))).toBe(false)

  deaf = false
  expect(await client.receive(share)).toEqual({ kind: 'received', added: 0, trouble: null, ack: 'done' })
  expect(await client.read(share)).toMatchObject({ trouble: null })
  // Without the grant the note's field is not sent at all.
  const [record] = history(1)
  expect(toShared(record!, { shareId: 'the-share', painNote: false })).not.toHaveProperty('answers.painNote')
})

it('deletes on the phone what is deleted at the check-in computer, though the app is killed (KV-325, T12)', async () => {
  const kept = phone()
  const open = () => createCaregiverClient({ phone: kept, now: () => home.clock.at, thisMachine: true })
  const { share, approved } = await pairWith(open(), true)
  const records = history(4)
  records[1] = { ...records[1]!, answers: { ...records[1]!.answers, painNote: 'the left knee' } }
  records[3] = { ...records[3]!, answers: { ...records[3]!.answers, painNote: 'both hands' } }
  const gone: string[] = []
  const send = sending(records, [approved], gone)
  /** Deleted as the store deletes: out of the history, and its id kept. */
  const remove = (at: number): void => void gone.push(records.splice(at, 1)[0]!.id)
  /** What the phone keeps, opened with the share's own key: nothing hides behind the seal. */
  const onPhone = async (): Promise<string> => {
    const live = (await createShareStore(kept.secrets).list()).find((s) => s.id === share)
    if (live === undefined || live.ended) throw new Error('no share')
    return JSON.stringify(await createCheckInStore(kept.files).load(await whoseOf(live)))
  }
  const here = async (): Promise<string> =>
    await cipher.open((JSON.parse(await readFile(join(dir, 'outbox.json'), 'utf8')) as { sealed: string }).sealed)

  await send()
  await open().receive(share)
  await send()
  expect(await onPhone()).toContain('the left knee')

  // One the phone holds, and one that waits at the relay when it is deleted.
  remove(1)
  const late = { ...history(6)[0]!, id: 'late', answers: { ...records[0]!.answers, painNote: 'a fall' } }
  records.push(late)
  await send()
  expect(await here()).toContain('a fall')
  remove(records.indexOf(late))
  await send()
  expect(await here()).not.toContain('a fall')

  // Killed as it is about to keep them: nothing is said to have been taken, and it is as it was.
  kept.files.before = () => {
    throw new Error('killed')
  }
  await expect(open().receive(share)).rejects.toThrow('killed')
  expect(await onPhone()).toContain('the left knee')
  kept.files.before = () => undefined

  // Kept in the one write, and killed before saying so: gone all the same.
  const writes = kept.files.writes.length
  const deaf = createCaregiverClient({
    phone: kept,
    thisMachine: true,
    now: () => home.clock.at,
    fetch: async (input, init) => {
      if (String(input).endsWith('/v1/ack')) throw new TypeError('network')
      return fetch(input, init)
    },
  })
  expect(await deaf.receive(share)).toMatchObject({ added: 3, trouble: null, ack: 'owed' })
  expect(kept.files.writes).toHaveLength(writes + 1)
  expect(await onPhone()).not.toContain('the left knee')
  expect(await onPhone()).not.toContain('a fall')
  expect(await onPhone()).toContain('both hands')

  // The same envelopes again, the deleted check-in's among them: known by its link, not kept.
  expect(await open().receive(share)).toEqual({ kind: 'received', added: 0, trouble: null, ack: 'done' })
  expect(await onPhone()).not.toContain('a fall')
  await send()
  expect(await send()).toMatchObject({ kind: 'sent', posted: 0, waiting: 0 })
  const as = { shareId: 'the-share', painNote: true }
  expect(await open().read(share)).toEqual({
    ended: false,
    trouble: null,
    checkIns: shareSince(records, 'pat', as, approved.from!),
    aside: [],
    deleted: { count: 2, latest: true },
  })

  // And the chain still holds for what comes after.
  records.push({ ...history(7)[0]!, id: 'after' })
  await send()
  expect(await open().receive(share)).toMatchObject({ added: 1, trouble: null, ack: 'done' })
  expect(await open().read(share)).toMatchObject({ deleted: { count: 2, latest: false } })
})
