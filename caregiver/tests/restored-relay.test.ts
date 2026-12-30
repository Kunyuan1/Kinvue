import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TrustCipher } from '../../app/main/cipher'
import { type ApprovedViewer, createViewerStore, type ViewerStore } from '../../app/main/device-viewers'
import { createOutboxStore, type OutboxStore } from '../../app/main/outbox'
import { type Sent, sendOnce } from '../../app/main/outbox-send'
import { createCheckInStore, whoseOf } from '../check-ins'
import { newSecrets, publicKeys, random32 } from '../crypto'
import { type CaregiverClient, createCaregiverClient } from '../phone'
import { createShareStore, type LiveShare } from '../shares'
import { type Household, household, phone } from './helpers'

/**
 * A relay whose file really was put back as it had been (KV-351, T21), between the check-in
 * device's own list and outbox and a phone's own app: what the device tells it again, and what
 * each phone then finds.
 */

/** The operating system's cipher, stood in for: `device-viewers.test.ts` has its refusals. */
const cipher: TrustCipher = {
  holdsKey: true,
  encrypts: true,
  lockedLooksLikeForeign: false,
  available: () => true,
  seal: (text) => Buffer.from(text).toString('base64'),
  open: (sealed) => Buffer.from(sealed, 'base64').toString(),
  keyed: () => true,
}

let home: Household
let dir: string
let list: ViewerStore
let outbox: OutboxStore
let failures: string[]

interface Caregiver {
  client: CaregiverClient
  viewer: ApprovedViewer
  /** What this phone keeps of the check-ins, or null when it keeps no file. */
  held(): Promise<string[] | null>
}

beforeEach(async () => {
  home = await household()
  dir = await mkdtemp(join(tmpdir(), 'kinvue-restored-'))
  list = createViewerStore(join(dir, 'viewers.json'), cipher, { isPerson: () => Promise.resolve(true) })
  await list.load()
  outbox = createOutboxStore(join(dir, 'outbox.json'), cipher)
  failures = []
})
afterEach(async () => {
  await home.close()
  await rm(dir, { recursive: true, force: true })
})

/** Someone approved at the device, enrolled at the relay as their pairing confirmed does, with the app. */
async function approved(name: string): Promise<Caregiver> {
  const secrets = await newSecrets()
  const keys = await publicKeys(secrets)
  const kept = phone()
  const share: LiveShare = {
    id: crypto.randomUUID(), ended: false, name: null, pairedAt: null, address: home.base,
    device: home.keys, secrets, filesKey: await random32(), voidCards: [], countdown: null,
  }
  await createShareStore(kept.secrets).add(share)
  await home.relay.enrolViewer(keys.key, keys.receiveKey, home.clock.at)
  const added = await list.add({ personId: 'pat', viewer: keys, name, painNote: false }, () => Promise.resolve({ from: null }))
  if (!added.ok) throw new Error('not added')
  const viewer = await list.confirm(added.viewer.shareId)
  const client = createCaregiverClient({ phone: kept, thisMachine: true, now: () => home.clock.at, fetch })
  return {
    client: { ...client, receive: () => client.receive(share.id) },
    viewer,
    held: async () => {
      if (kept.files.kept.size === 0) return null
      return (await createCheckInStore(kept.files).load(await whoseOf(share))).envelopes.map((e) => ('signed' in e ? e.signed : 'deleted'))
    },
  }
}

const pass = (): Promise<Sent> =>
  sendOnce({
    viewers: list,
    outbox,
    relay: () => Promise.resolve(home.client),
    sealer: () => home.sealer,
    now: () => home.clock.at,
    failed: (err) => void failures.push(String(err)),
  })
const checkIn = (who: Caregiver, ...ids: string[]) =>
  outbox.give(
    { shareId: who.viewer.shareId, key: who.viewer.viewer.key },
    ids.map((id) => ({ id, message: JSON.stringify({ kind: 'test', id }) })),
  )
const receive = (who: Caregiver) => who.client.receive('')

/** Ana's sharing ended, as the Sharing screen does it. */
async function remove(who: Caregiver): Promise<void> {
  await list.end(who.viewer.shareId)
  expect((await home.client.endViewer(who.viewer.viewer.key))?.status).toBe(204)
  await list.forget(who.viewer.shareId, true)
}

describe('a relay restored from a backup', () => {
  it('from before someone was removed: ended again, what waited is gone, and their phone deletes its copy', async () => {
    const ana = await approved('Ana')
    await checkIn(ana, 'one')
    await pass()
    await receive(ana)
    await checkIn(ana, 'two')
    await pass()
    const backup = await home.backUp()
    await remove(ana)
    await home.restore(backup)
    // The past it serves: they are a viewer, with a check-in waiting.
    expect((await home.relay.deliveries(home.clock.at)).viewers).toMatchObject([{ highestWaiting: 2 }])

    expect(await pass()).toMatchObject({ kind: 'sent', stuck: [] })
    expect((await home.relay.deliveries(home.clock.at)).viewers).toEqual([])
    expect(await receive(ana)).toEqual({ kind: 'ended' })
    expect(await ana.held()).toBeNull()
    // Written once the pass is over, which does not wait for it (review of #353).
    await vi.waitFor(() => expect(list.disagreed.at()).not.toBeNull())
    expect(failures).toEqual([])
  })

  it('is put right, and check-ins are sent, with an approval waiting on its dialog (review of #353)', async () => {
    const ana = await approved('Ana')
    const ben = await approved('Ben')
    const backup = await home.backUp()
    await remove(ana)
    await home.restore(backup)
    await checkIn(ben, 'one')
    let answer = (_yes: false): void => undefined
    const asked = vi.fn(() => new Promise<false>((resolve) => (answer = resolve)))
    const approving = list.add(
      { personId: 'pat', viewer: await publicKeys(await newSecrets()), name: 'Cleo', painNote: false },
      asked,
    )
    await vi.waitFor(() => expect(asked).toHaveBeenCalled())
    expect(await pass()).toEqual({ kind: 'sent', posted: 1, waiting: 1, stuck: [] })
    expect(await receive(ana)).toEqual({ kind: 'ended' })
    expect(await receive(ben)).toMatchObject({ added: 1 })
    expect(list.disagreed.at()).toBeNull()
    answer(false)
    expect(await approving).toMatchObject({ declined: true })
    await vi.waitFor(() => expect(list.disagreed.at()).not.toBeNull())
  })

  it('and one never restored, that only never heard of a removal, ends it with nothing noted (review of #353)', async () => {
    const ana = await approved('Ana')
    await checkIn(ana, 'one')
    await pass()
    await receive(ana)
    // Taken off the list without the relay, as when it could not be reached.
    await list.end(ana.viewer.shareId)
    await list.forget(ana.viewer.shareId, false)
    await pass()
    expect(await receive(ana)).toEqual({ kind: 'ended' })
    expect(await ana.held()).toBeNull()
    await vi.waitFor(() => expect(list.removed()).toEqual([{ key: ana.viewer.viewer.key, ended: true }]))
    expect(list.disagreed.at()).toBeNull()
  })

  it('from before someone was approved: put back without pairing again, and their phone carries on', async () => {
    const backup = await home.backUp()
    const ana = await approved('Ana')
    await checkIn(ana, 'one', 'two')
    await pass()
    expect(await receive(ana)).toMatchObject({ added: 2 })
    // The device hears that they have them, and lets them go: it could not send them again.
    await pass()
    await home.restore(backup)
    expect(await receive(ana)).toEqual({ kind: 'not-known' })

    await checkIn(ana, 'three')
    expect(await pass()).toEqual({ kind: 'sent', posted: 1, waiting: 1, stuck: [] })
    expect(await receive(ana)).toEqual({ kind: 'received', added: 1, trouble: null, ack: 'done' })
    expect(await ana.held()).toHaveLength(3)
    expect(await pass()).toMatchObject({ waiting: 0 })
    expect(failures).toEqual([])
  })

  it('from before a phone had what it has: sending goes on, whether or not the device had heard', async () => {
    const ana = await approved('Ana')
    await checkIn(ana, 'one')
    await pass()
    const backup = await home.backUp()
    await receive(ana)
    await checkIn(ana, 'two')
    await pass()
    // They have the second as well, and the device has yet to hear so.
    await receive(ana)
    await home.restore(backup)

    await checkIn(ana, 'three')
    expect(await pass()).toEqual({ kind: 'sent', posted: 2, waiting: 2, stuck: [] })
    expect(await receive(ana)).toEqual({ kind: 'received', added: 1, trouble: null, ack: 'done' })
    expect(await ana.held()).toHaveLength(3)
    expect(await pass()).toMatchObject({ waiting: 0, stuck: [] })
  })

  it('and left alone when it is the newest: nothing is told again, and nothing noted', async () => {
    const ana = await approved('Ana')
    const ben = await approved('Ben')
    await remove(ben)
    await checkIn(ana, 'one')
    await pass()
    await receive(ana)
    await pass()
    await home.restore(await home.backUp())
    const before = await home.backUp()
    await pass()
    expect(await home.backUp()).toBe(before)
    expect(list.disagreed.at()).toBeNull()
  })
})
