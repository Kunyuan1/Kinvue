import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CARD_WAIT_MS } from '@kinvue/core/sync/card'
import type { TrustCipher } from '../../app/main/cipher'
import { type ApprovedViewer, createViewerStore, type ViewerStore } from '../../app/main/device-viewers'
import { createOutboxStore, type OutboxStore } from '../../app/main/outbox'
import { type Sent, sendOnce } from '../../app/main/outbox-send'
import { enrolledBy } from '../../app/main/relay-client'
import { noteUse } from '../../app/main/card-agrees'
import { cardKeyOf, cardStandingOf, createCardClient, makeCard } from '../../app/main/recovery-card'
import { runCommand } from '../../relay/main'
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
  available: async () => true,
  seal: async (text) => Buffer.from(text).toString('base64'),
  open: async (sealed) => Buffer.from(sealed, 'base64').toString(),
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
  /** All this phone keeps in its secure storage, as it is written there. */
  secrets(): string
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
    device: home.keys, secrets, filesKey: await random32(), voidCards: [], countdown: null, lost: null,
  }
  await createShareStore(kept.secrets).add(share)
  await home.relay.enrolViewer(keys.key, keys.receiveKey, home.clock.at)
  const added = await list.add({ personId: 'pat', viewer: keys, name, painNote: false }, () => Promise.resolve({ from: null }))
  if (!added.ok) throw new Error('not added')
  const viewer = await list.confirm(added.viewer.shareId)
  const client = createCaregiverClient({ phone: kept, thisMachine: true, now: () => home.clock.at, fetch })
  return {
    client: {
      ...client,
      receive: () => client.receive(share.id),
      lostSince: () => client.lostSince(share.id),
      stopFollowing: () => client.stopFollowing(share.id),
    },
    viewer,
    secrets: () => [...kept.secrets.kept.values()].join('\n'),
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

/** A card made and kept as the Sharing screen does it, and what its holder does with it. */
async function card() {
  const made = await makeCard(home.client, cardStandingOf(await home.client.card())?.card ?? null)
  if (made.outcome !== 'made') throw new Error(made.outcome)
  await list.cards.made({ key: made.key, address: home.client.address, replaces: made.replaces })
  const inHand = await cardKeyOf(made.code)
  if (inHand === null) throw new Error('not a card')
  return createCardClient({ address: home.base, card: inHand, now: () => home.clock.at })
}
/** Its use called off, as the Sharing screen does it. */
async function callOff(): Promise<void> {
  const standing = cardStandingOf(await home.client.card())
  if (standing?.card == null) throw new Error('no card')
  expect(await home.client.cancelCard(standing)).toEqual({ outcome: 'cancelled' })
  await list.cards.voided(standing.card, home.client.address, true)
}
const noteOf = async () => {
  await vi.waitFor(() => expect(list.disagreed.now()).not.toBeNull())
  const { at: _at, ...said } = list.disagreed.now()!
  return said
}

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
    await vi.waitFor(() => expect(list.disagreed.now()).not.toBeNull())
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
    expect(list.disagreed.now()).toBeNull()
    answer(false)
    expect(await approving).toMatchObject({ declined: true })
    await vi.waitFor(() => expect(list.disagreed.now()).not.toBeNull())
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
    expect(list.disagreed.now()).toBeNull()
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
    expect(list.disagreed.now()).toBeNull()
  })
})

describe('the recovery card, and a relay restored from a backup (KV-352)', () => {
  it('from before it was made: given back, and the one on paper ends sharing', async () => {
    const ana = await approved('Ana')
    const backup = await home.backUp()
    const paper = await card()
    await home.restore(backup)
    expect(await paper.standing()).toEqual({ outcome: 'not-known' })

    await pass()
    expect(await noteOf()).toEqual({ card: 'works', calledOff: false, useLost: false })
    expect(await paper.use()).toMatchObject({ outcome: 'standing', standing: { use: { at: home.clock.at } } })
    home.clock.at += CARD_WAIT_MS
    expect(await receive(ana)).toEqual({ kind: 'ended' })
    expect(failures).toEqual([])
  })

  it('from before it was replaced: the old one is good for nothing again, the new one works', async () => {
    const ana = await approved('Ana')
    const old = await card()
    const backup = await home.backUp()
    const paper = await card()
    await home.restore(backup)
    expect(await old.standing()).toMatchObject({ outcome: 'standing' })
    await pass()
    expect(await old.use()).toEqual({ outcome: 'not-known' })
    expect(await paper.standing()).toMatchObject({ outcome: 'standing' })
    expect(await receive(ana)).toMatchObject({ kind: 'received' })
    expect(await noteOf()).toEqual({ card: 'works', calledOff: false, useLost: false })
    // Agreed now: a second pass finds nothing.
    await list.disagreed.clear()
    await pass()
    expect(list.disagreed.now()).toBeNull()
    expect(failures).toEqual([])
  })

  it('from while one since called off was in use: called off again, and nobody’s sharing ends', async () => {
    const ana = await approved('Ana')
    const paper = await card()
    await paper.use()
    const backup = await home.backUp()
    await callOff()
    // Let in since, which the relay refuses while a card is in use there.
    const ben = await approved('Ben')
    await home.restore(backup)
    home.clock.at += CARD_WAIT_MS - 60_000
    expect(await pass()).toMatchObject({ kind: 'sent', stuck: [] })
    expect(await noteOf()).toEqual({ card: null, calledOff: true, useLost: false })
    home.clock.at += CARD_WAIT_MS
    for (const who of [ana, ben]) expect(await receive(who)).toMatchObject({ kind: 'received' })
    expect(failures).toEqual([])
  })

  // Review of #354: with nobody paired the pass ended before the card, which let nobody in.
  it('from while one since called off was in use, with nobody paired yet: somebody can be', async () => {
    const paper = await card()
    await paper.use()
    const backup = await home.backUp()
    await callOff()
    await home.restore(backup)
    await expect(approved('Ana')).rejects.toThrow()
    await pass()
    expect(await noteOf()).toEqual({ card: null, calledOff: true, useLost: false })
    const ana = await approved('Ana')
    home.clock.at += CARD_WAIT_MS
    expect(await receive(ana)).toMatchObject({ kind: 'received' })
    expect(failures).toEqual([])
  })

  // Review of #354: the cancel landed, its answer did not, and the relay was restored later.
  it('from while one was in use whose cancel got no answer: said, once it was seen to have landed', async () => {
    await approved('Ana')
    const paper = await card()
    await paper.use()
    const backup = await home.backUp()
    const standing = cardStandingOf(await home.client.card())!
    expect(await home.client.cancelCard(standing)).toEqual({ outcome: 'cancelled' })
    await list.cards.voided(standing.card!, home.client.address, false)
    await pass()
    await vi.waitFor(() => expect(list.cards.now()?.void).toEqual([{ key: standing.card, address: home.client.address, told: true }]))
    expect(list.disagreed.now()).toBeNull()
    await home.restore(backup)
    await pass()
    expect(await noteOf()).toEqual({ card: null, calledOff: true, useLost: false })
  })

  // Second review of #354: the app closed with the new card's answer not written.
  it('from before one the app closed on: the one it replaced is not given back', async () => {
    await approved('Ana')
    const old = await card()
    const backup = await home.backUp()
    const { address } = home.client
    const { key } = list.cards.now()!.current!
    const made = await makeCard(home.client, key, (next) => list.cards.making({ key: next, address, replaces: key }))
    if (made.outcome !== 'made') throw new Error(made.outcome)
    // The next pass sees that the relay took it.
    const written = await home.backUp()
    await pass()
    await vi.waitFor(() => expect(list.cards.now()).toMatchObject({ current: { key: made.key }, making: null }))
    expect(list.disagreed.now()).toBeNull()
    await home.restore(backup)
    await pass()
    expect(await noteOf()).toEqual({ card: 'works', calledOff: false, useLost: false })
    expect(await old.standing()).toEqual({ outcome: 'not-known' })
    await home.restore(written)
    await pass()
    expect(await old.standing()).toEqual({ outcome: 'not-known' })
    expect(failures).toEqual([])
  })

  it('from before both, and the app closed on the second: neither is given back', async () => {
    await approved('Ana')
    const backup = await home.backUp()
    const old = await card()
    const { key } = list.cards.now()!.current!
    const { address } = home.client
    await makeCard(home.client, key, (next) => list.cards.making({ key: next, address, replaces: key }))
    await home.restore(backup)
    await pass()
    expect(await noteOf()).toEqual({ card: 'unsure', calledOff: false, useLost: false })
    expect(await old.standing()).toEqual({ outcome: 'not-known' })
    expect(list.cards.now()).toMatchObject({ current: null, making: null })
  })

  it('from before it was used: said, and it can be used again', async () => {
    await approved('Ana')
    const paper = await card()
    const backup = await home.backUp()
    await paper.use()
    await noteUse(list, cardStandingOf(await home.client.card())!)
    await home.restore(backup)
    await pass()
    expect(await noteOf()).toEqual({ card: 'works', calledOff: false, useLost: true })
    expect(await paper.use()).toMatchObject({ standing: { use: { at: home.clock.at } } })
  })

  /**
   * What this device cannot put right (T21): the relay ends every share at its first look, before
   * anyone can ask it anything. Only the newest backup avoids it (#46).
   */
  it('from while one since called off was in use, its 72 hours over: ended before it can be asked', async () => {
    const ana = await approved('Ana')
    const paper = await card()
    await paper.use()
    const backup = await home.backUp()
    await callOff()
    // Told that the card is void: their phone deletes nothing on the relay's word.
    expect(await receive(ana)).toMatchObject({ kind: 'received' })
    await checkIn(ana, 'one')
    await pass()
    await receive(ana)
    await home.restore(backup)
    home.clock.at += CARD_WAIT_MS
    expect(await pass()).toMatchObject({ kind: 'ended' })
    expect(await receive(ana)).not.toEqual({ kind: 'ended' })
    expect(await ana.held()).toHaveLength(1)
    expect(list.cards.now()).toMatchObject({ current: null, void: [{ told: true }] })
  })

  it('and left alone when it is the newest', async () => {
    await approved('Ana')
    await card()
    await card()
    await home.restore(await home.backUp())
    const before = await home.backUp()
    await pass()
    expect(await home.backUp()).toBe(before)
    expect(list.disagreed.now()).toBeNull()
  })
})

/** The same, by the commands whoever runs the relay has (KV-359): encrypted, and from the newest. */
describe('a relay restored by its own commands', () => {
  let env: Record<string, string>
  let restoreKey: string
  let printed: string[]
  const run = async (...args: string[]): Promise<void> => {
    const to = { print: (l: string) => void printed.push(l), tell: () => undefined, askKey: async () => restoreKey }
    expect(await runCommand(args, env, to, () => home.clock.at)).toBe(0)
  }
  /** The server's disk gone, and the relay restored on another. */
  const restore = (...args: string[]) =>
    home.restore(async (file) => {
      await rm(file)
      await run('restore', ...args)
    })
  beforeEach(async () => {
    printed = []
    env = {
      KINVUE_RELAY_DATA: home.file,
      KINVUE_RELAY_BACKUP_DIR: join(dir, 'backups'),
      KINVUE_RELAY_BACKUP_KEY: join(dir, 'backup-key.json'),
    }
    await mkdir(join(dir, 'backups'))
    await run('backup-key')
    restoreKey = printed[0]!
  })

  it('has everyone carry on: who was there, who was approved since, and who was removed since', async () => {
    const ana = await approved('Ana')
    const ben = await approved('Ben')
    await checkIn(ana, 'one')
    await checkIn(ben, 'one')
    await pass()
    await receive(ben)
    await run('backup')
    home.clock.at += 60_000
    const cleo = await approved('Cleo')
    await remove(ben)
    await checkIn(ana, 'two')
    await checkIn(cleo, 'one')
    await pass()
    await restore()

    expect(await pass()).toMatchObject({ kind: 'sent', stuck: [] })
    expect(await receive(ana)).toMatchObject({ kind: 'received', added: 2 })
    expect(await receive(cleo)).toMatchObject({ kind: 'received', added: 1 })
    expect(await receive(ben)).toEqual({ kind: 'ended' })
    expect(await ben.held()).toBeNull()
    expect(failures).toEqual([])
  })

  // The one case the check-in device cannot mend (T21), above: whoever restores it can.
  it('from while a card since called off was in use, its 72 hours over: nobody’s sharing ends', async () => {
    const ana = await approved('Ana')
    const paper = await card()
    await paper.use()
    await run('backup')
    await callOff()
    home.clock.at += CARD_WAIT_MS
    await restore('--card-was-called-off')

    await checkIn(ana, 'one')
    expect(await pass()).toMatchObject({ kind: 'sent', stuck: [] })
    expect(await receive(ana)).toMatchObject({ kind: 'received', added: 1 })
    // And the card called off is good for nothing, as before.
    expect(await paper.use()).toEqual({ outcome: 'not-known' })
    expect(failures).toEqual([])
  })

  // Review of #360: the card is good again until the check-in device is opened.
  it('and that card used once more, before the check-in device is opened: called off by it all the same', async () => {
    const ana = await approved('Ana')
    const paper = await card()
    await paper.use()
    // Told that sharing will end, and not yet that it was called off.
    await receive(ana)
    await run('backup')
    await callOff()
    home.clock.at += CARD_WAIT_MS
    await restore('--card-was-called-off')
    expect(await paper.use()).toMatchObject({ standing: { use: { at: home.clock.at } } })
    await pass()
    expect(await paper.standing()).toEqual({ outcome: 'not-known' })
    // The device's word that it is void is at the relay again, for a phone that never had it.
    const { key } = list.cards.now()!.void[0]!
    expect(await home.relay.voidCards()).toMatchObject([{ card: key }])
    home.clock.at += CARD_WAIT_MS
    expect(await receive(ana)).toMatchObject({ kind: 'received' })
  })

  it('from while one since called off was in use, with days left: said to be in use still, and called off again', async () => {
    const ana = await approved('Ana')
    const paper = await card()
    await paper.use()
    await run('backup')
    await callOff()
    await restore('--card-still-in-use')
    await pass()
    home.clock.at += CARD_WAIT_MS
    expect(await receive(ana)).toMatchObject({ kind: 'received' })
    expect(await paper.standing()).toEqual({ outcome: 'not-known' })
  })

  it('said by mistake to have been called off: the card can be used again', async () => {
    const ana = await approved('Ana')
    const paper = await card()
    await paper.use()
    await run('backup')
    home.clock.at += CARD_WAIT_MS
    await restore('--card-was-called-off')
    expect(await receive(ana)).toMatchObject({ kind: 'received' })
    expect(await paper.use()).toMatchObject({ standing: { use: { at: home.clock.at } } })
    home.clock.at += CARD_WAIT_MS
    expect(await receive(ana)).toEqual({ kind: 'ended' })
  })
})

/**
 * What `relay/RUNNING.md` has whoever runs the relay do after a break-in (KV-363): a new server,
 * at the same address, given nothing from the old one.
 */
describe('a relay started again with nothing, at its address', () => {
  /** Started with no file, as on a new server, and the check-in computer enrolled there. */
  const afresh = async (): Promise<void> => {
    await home.restore((file) => rm(file))
    expect(enrolledBy(await home.client.deliveries())).toBe(false)
    expect(await home.client.enrol(await home.relay.issueToken(home.clock.at))).toMatchObject({ outcome: 'enrolled' })
  }

  it('has everyone put back by the check-in computer, with no pairing, and nothing lost', async () => {
    const ana = await approved('Ana')
    const ben = await approved('Ben')
    await checkIn(ana, 'one')
    await pass()
    await receive(ana)
    await checkIn(ana, 'two')
    await checkIn(ben, 'one')
    await pass()
    await afresh()

    expect(await pass()).toMatchObject({ kind: 'sent', posted: 2, stuck: [] })
    expect(await receive(ana)).toMatchObject({ kind: 'received', added: 1 })
    expect(await receive(ben)).toMatchObject({ kind: 'received', added: 1 })
    await checkIn(ana, 'three')
    await pass()
    expect(await receive(ana)).toMatchObject({ kind: 'received', added: 1 })
    expect(await ana.held()).toHaveLength(3)
    expect(failures).toEqual([])
  })

  it('takes the recovery card on paper, and not one before it', async () => {
    const ana = await approved('Ana')
    const old = await card()
    const paper = await card()
    await afresh()
    await pass()
    expect(await old.standing()).toEqual({ outcome: 'not-known' })
    expect(await paper.use()).toMatchObject({ outcome: 'standing' })
    home.clock.at += CARD_WAIT_MS
    expect(await receive(ana)).toEqual({ kind: 'ended' })
  })

  it('forgets a card in use: said where the computer had seen it, and sharing ends once it is used again', async () => {
    const ana = await approved('Ana')
    const paper = await card()
    await paper.use()
    await noteUse(list, cardStandingOf(await home.client.card())!)
    await afresh()
    await pass()
    expect(await noteOf()).toEqual({ card: 'works', calledOff: false, useLost: true })
    home.clock.at += CARD_WAIT_MS
    expect(await receive(ana)).toMatchObject({ kind: 'received' })
    await paper.use()
    home.clock.at += CARD_WAIT_MS
    expect(await receive(ana)).toEqual({ kind: 'ended' })
  })

  it('forgets a card in use that the computer had not seen: nothing says so, and it can be used again', async () => {
    const ana = await approved('Ana')
    const paper = await card()
    await paper.use()
    await afresh()
    await pass()
    expect((await noteOf())?.useLost).toBe(false)
    await paper.use()
    home.clock.at += CARD_WAIT_MS
    expect(await receive(ana)).toEqual({ kind: 'ended' })
  })

  it('cannot tell a phone removed before it, which had not heard: a limit', async () => {
    const ana = await approved('Ana')
    await approved('Ben')
    await checkIn(ana, 'one')
    await pass()
    await receive(ana)
    await remove(ana)
    await afresh()
    await pass()
    expect(await receive(ana)).toEqual({ kind: 'not-known' })
    expect(await ana.held()).toHaveLength(1)
    // Nobody will ever sign it to them, so after a week they may let go of it themselves (KV-364).
    const day = 24 * 60 * 60 * 1000
    for (let asked = 0; asked < 7; asked++) {
      expect(await ana.client.lostSince('')).toBeNull()
      home.clock.at += day
      expect(await receive(ana)).toEqual({ kind: 'not-known' })
    }
    expect(await ana.client.lostSince('')).toBe(home.clock.at - 7 * day)
    await ana.client.stopFollowing('')
    expect(await ana.held()).toBeNull()
    expect(ana.secrets()).not.toContain('receiveSecret')
  })

  it('ends a share there as ever, and their phone lets go of the key that opens what was copied', async () => {
    const ana = await approved('Ana')
    await afresh()
    await pass()
    expect(ana.secrets()).toContain('receiveSecret')
    await remove(ana)
    expect(await receive(ana)).toEqual({ kind: 'ended' })
    expect(ana.secrets()).not.toContain('receiveSecret')
  })
})
