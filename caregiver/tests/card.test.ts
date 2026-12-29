import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CARD_WAIT_MS, cardEndsAt, type CardProof } from '@kinvue/core/sync/card'
import { REQUEST_WINDOW_MS } from '@kinvue/core/sync/protocol'
import { CARD_USED, DEVICE, VIEWER, VIEWER_ENDED } from '@kinvue/core/sync/vectors'
import { cardKeyOf, createCardClient, makeCard } from '../../app/main/recovery-card'
import { newSecrets, publicKeys, random32 } from '../crypto'
import { type CaregiverClient, createCaregiverClient } from '../phone'
import { endedBy, endingSoon } from '../relay-client'
import { createShareStore, type LiveShare } from '../shares'
import { deviceKeys, type Household, household, phone, sealAll } from './helpers'

/**
 * A recovery card and a phone (KV-332, T13, T14): what a phone takes from one, and the whole
 * way with the check-in device gone, over the real relay and with the desktop's own code.
 */

describe('what a card signed, checked by a phone', () => {
  const whose = { viewer: VIEWER.key, device: DEVICE.key }
  const { proof } = CARD_USED
  const over = cardEndsAt(proof.at)
  const ended = (card: unknown) => ({ status: 410, body: { status: 'ended', card } })
  const mailbox = (card: unknown) => ({ status: 200, body: { envelopes: [], card } })

  it('ends the share once its time has come, and not before, whoever says it has', async () => {
    expect(await endedBy(ended(proof), whose, over)).toBe('ended')
    expect(await endedBy(ended(proof), whose, over + CARD_WAIT_MS)).toBe('ended')
    // A phone behind the relay by as much as the relay lets one be.
    expect(await endedBy(ended(proof), whose, over - REQUEST_WINDOW_MS)).toBe('ended')
    expect(await endedBy(ended(proof), whose, over - REQUEST_WINDOW_MS - 1)).toBe('ended-unconfirmed')
    expect(await endedBy(ended(proof), whose, proof.at)).toBe('ended-unconfirmed')
  })

  it('says when it will, while it is in use', async () => {
    expect(await endingSoon(mailbox(proof), whose)).toBe(over)
    expect(await endingSoon(mailbox(undefined), whose)).toBeNull()
    expect(await endingSoon({ ...mailbox(proof), status: 500 }, whose)).toBeNull()
  })

  it.each<[string, unknown]>([
    ['nothing', undefined],
    ['no proof at all', 'proof'],
    ['a time moved, so as to be over sooner', { ...proof, at: proof.at - CARD_WAIT_MS }],
    ['a card the check-in device did not vouch for', { ...proof, card: DEVICE.key }],
    ['a vouch that is another of its signatures', { ...proof, vouch: VIEWER_ENDED.signature }],
    ['an ending that is not the card’s', { ...proof, ending: VIEWER_ENDED.signature }],
  ])('takes nothing from %s', async (_, given) => {
    expect(await endedBy(ended(given), whose, over)).toBe('ended-unconfirmed')
    expect(await endingSoon(mailbox(given), whose)).toBeNull()
  })

  it('takes nothing signed for another phone, or by another device’s card', async () => {
    for (const other of [{ ...whose, viewer: DEVICE.key }, { ...whose, device: VIEWER.key }]) {
      expect(await endedBy(ended(proof), other, over)).toBe('ended-unconfirmed')
      expect(await endingSoon(mailbox(proof), other)).toBeNull()
    }
  })
})

describe('the whole way, over the relay', () => {
  const SHARE = '11111111-2222-4333-8444-555555555555'
  const RECORDS = ['one', 'two'].map((n) => JSON.stringify({ kind: 'test', n }))
  let home: Household
  let kept: ReturnType<typeof phone>
  let me: { key: string; receiveKey: string }
  let client: CaregiverClient

  const inHand = async (code: string) => {
    const card = await cardKeyOf(code)
    if (card === null) throw new Error('not a card')
    return createCardClient({ address: home.base, card, now: () => home.clock.at })
  }
  const card = async () => {
    const made = await makeCard(home.client, null)
    if (made.outcome !== 'made') throw new Error(made.outcome)
    return inHand(made.code)
  }
  const received = (added: number, more = {}) => ({
    kind: 'received',
    added,
    trouble: null,
    ack: 'done',
    ...more,
  })

  beforeEach(async () => {
    home = await household()
    kept = phone()
    const secrets = await newSecrets()
    const share: LiveShare = {
      id: SHARE,
      ended: false,
      name: 'Mum',
      pairedAt: null,
      address: home.base,
      device: home.keys,
      secrets,
      filesKey: await random32(),
    }
    me = await publicKeys(secrets)
    await createShareStore(kept.secrets).add(share)
    await home.relay.enrolViewer(me.key, me.receiveKey, home.clock.at)
    client = createCaregiverClient({ phone: kept, thisMachine: true, now: () => home.clock.at })
    const envelopes = await sealAll(home.sealer, me, RECORDS)
    await home.client.postEnvelopes(envelopes.map(({ stream, sealed }) => ({ viewer: me.key, stream, sealed })))
  })
  afterEach(() => home.close())

  it('warns the phone, then has it delete everything, with the check-in device never asked', async () => {
    const used = await card()
    // From here the check-in device is gone, and only the card and the relay are left.
    const endsAt = home.clock.at + CARD_WAIT_MS
    expect(await client.receive(SHARE)).toEqual(received(2))
    await used.use()
    expect(await client.receive(SHARE)).toEqual(received(0, { endsAt }))
    expect(kept.files.kept.size).toBe(1)

    home.clock.at = endsAt - 1
    expect(await client.receive(SHARE)).toEqual(received(0, { endsAt }))
    home.clock.at = endsAt
    expect(await client.receive(SHARE)).toEqual({ kind: 'ended' })
    expect(kept.files.kept.size).toBe(0)
    expect(await client.shares()).toEqual([{ id: SHARE, ended: true, name: 'Mum', pairedAt: null }])

    // And the relay takes a new check-in device in its place.
    const next = await deviceKeys()
    const token = await home.relay.issueToken(endsAt)
    expect(await home.relay.redeem(token, next.keys, endsAt)).toBe('enrolled')
  })

  it('deletes it on a phone that was off for all of it', async () => {
    await client.receive(SHARE)
    await (await card()).use()
    home.clock.at += 30 * CARD_WAIT_MS
    expect(await client.receive(SHARE)).toEqual({ kind: 'ended' })
    expect(kept.files.kept.size).toBe(0)
  })

  it('goes on as before once the check-in device cancels it', async () => {
    const used = await card()
    await used.use()
    expect(await client.receive(SHARE)).toEqual(received(2, { endsAt: home.clock.at + CARD_WAIT_MS }))
    await home.client.cancelCard()
    expect(await client.receive(SHARE)).toEqual(received(0))
    home.clock.at += CARD_WAIT_MS
    expect(await client.receive(SHARE)).toEqual(received(0))
    expect(kept.files.kept.size).toBe(1)
  })

  it('works for someone paired after the card was made, whose phone was never told of it', async () => {
    const used = await card()
    await home.relay.revoke(me.key, home.clock.at)
    const secrets = await newSecrets()
    const ben = await publicKeys(secrets)
    await home.relay.enrolViewer(ben.key, ben.receiveKey, home.clock.at)
    await used.use()
    const proof = (await home.relay.cardProofOf(ben.key)) as CardProof
    const answer = { status: 410, body: { status: 'ended', card: proof } }
    const whose = { viewer: ben.key, device: home.keys.key }
    expect(await endedBy(answer, whose, cardEndsAt(proof.at))).toBe('ended')
  })
})
