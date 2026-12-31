// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { presentAll, scoreSession } from '@kinvue/core/scoring'
import { trendOf } from '@kinvue/core/trend'
import { CARD_WAIT_MS } from '@kinvue/core/sync/card'
import { checkInMessage } from '@kinvue/core/sync/message'
import { toShared } from '@kinvue/core/share'
import { cardKeyOf, createCardClient, makeCard } from '../../app/main/recovery-card'
import { newSecrets, publicKeys, random32 } from '../crypto'
import { createCaregiverClient } from '../phone'
import App from '../screens/App'
import { createShareStore, type LiveShare } from '../shares'
import { history, type Household, household, noReminder, phone, sealAll } from './helpers'

/**
 * The screens over the real client, the household's real relay, and the check-in device's own
 * pairing and sealing (KV-318): a caregiver pairs, names the person, reads their latest
 * check-in as the check-in computer words it, and is told when sharing ends.
 */

// jsdom brings a Uint8Array of its own, which libsodium then does not find a Buffer to be. The
// check-in device and the relay run on Node, and so does the phone's cryptography here.
vi.hoisted(() => {
  globalThis.Uint8Array = Object.getPrototypeOf(Buffer) as typeof Uint8Array
})

// The waits between asking are the screens' own test's; here they would only be waited out.
vi.mock('@kinvue/core/sync/protocol', async (real) => ({
  ...(await real<typeof import('@kinvue/core/sync/protocol')>()),
  JOIN_POLL_MS: 20,
}))

/** With a space, which base64 never has: three letters alone turn up in sealed text by chance. */
const NAME = 'My mum'

let home: Household
beforeEach(async () => {
  home = await household()
})
afterEach(async () => {
  cleanup()
  await home.close()
})

const press = (name: string): void => void fireEvent.click(screen.getByRole('button', { name }))
const type = (label: RegExp, value: string): void =>
  void fireEvent.change(screen.getByLabelText(label), { target: { value } })

it('deletes, on the next opening, what an app killed as sharing ended left behind (T12)', async () => {
  const kept = phone()
  const id = '11111111-2222-4333-8444-555555555555'
  const secrets = await newSecrets()
  const { key, receiveKey } = await publicKeys(secrets)
  const share: LiveShare = {
    id, ended: false, name: NAME, pairedAt: null, address: home.base, device: home.keys, secrets,
    filesKey: await random32(),
    voidCards: [],
    countdown: null,
    lost: null,
  }
  await createShareStore(kept.secrets).add(share)
  await home.relay.enrolViewer(key, receiveKey, home.clock.at)
  const messages = history(2).map((r) => checkInMessage(toShared(r, { shareId: 's', painNote: false })!))
  const envelopes = await sealAll(home.sealer, { key, receiveKey }, messages)
  await home.client.postEnvelopes(envelopes.map(({ stream, sealed }) => ({ viewer: key, stream, sealed })))
  const opened = () => createCaregiverClient({ phone: kept, now: () => home.clock.at, thisMachine: true })
  expect(await opened().receive(id)).toMatchObject({ added: 2 })

  // Killed between the two: the list says it ended, and the file is still there.
  kept.files.before = (what) => {
    if (what === 'remove') throw new Error('killed')
  }
  await home.client.endViewer(key)
  await expect(opened().receive(id)).rejects.toThrow('killed')
  expect(kept.files.kept.size).toBe(1)
  kept.files.before = () => undefined

  render(<App reminder={noReminder()} client={opened()} now={() => home.clock.at} />)
  expect(await screen.findByText(`${NAME}: sharing with this phone has ended.`)).toBeTruthy()
  await waitFor(() => expect(kept.files.kept.size).toBe(0))
})

it('pairs, names someone, and shows their latest check-in as their own computer does', async () => {
  const kept = phone()
  // Scored as the check-in computer scores each: against the days before it.
  const taken = history(9)
  const records = taken.map((r, i) => ({ ...r, assessment: scoreSession(r, taken.slice(0, i)) }))
  home.clock.at = Date.parse(records[8]!.capturedAt) + 60 * 60 * 1000
  const now = (): number => home.clock.at
  render(<App reminder={noReminder()} client={createCaregiverClient({ phone: kept, now, thisMachine: true })} now={now} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Follow someone' }))

  const opened = await home.pairing.open()
  if (opened.step !== 'waiting') throw new Error(opened.step)
  type(/relay’s address/, home.base)
  type(/letters and numbers/, opened.pairing.toLowerCase())
  press('Start pairing')
  await screen.findByRole('heading', { name: 'Pairing' })
  let there = await home.pairing.poll()
  await waitFor(async () => {
    there = await home.pairing.poll()
    expect(there.step).toBe('code')
  })
  if (there.step !== 'code') throw new Error(there.step)
  // The two screens show one code, worked out apart.
  expect(await screen.findByText(there.code)).toBeTruthy()

  press('They are the same')
  await screen.findByRole('heading', { name: 'Waiting for their yes' })
  const viewer = home.pairing.viewer()
  if (viewer === null) throw new Error('no viewer')
  await home.pairing.confirm()
  await screen.findByRole('heading', { name: 'Paired' })

  const as = { shareId: 'the-share', painNote: false }
  const messages = records.map((r) => checkInMessage(toShared(r, as)!))
  const envelopes = await sealAll(home.sealer, viewer, messages)
  await home.client.postEnvelopes(envelopes.map(({ stream, sealed }) => ({ viewer: viewer.key, stream, sealed })))

  type(/What you call them/, NAME)
  press('Save the name')
  await screen.findByRole('region', { name: NAME })
  const shown = presentAll(records).get(records[8]!.id)
  expect(await screen.findByText(shown!.label)).toBeTruthy()
  expect(screen.getByText(shown!.summary)).toBeTruthy()

  // Their history, and the usual the check-in computer draws, from what crossed (KV-321).
  press('History and trends')
  await waitFor(() => expect(document.querySelectorAll('article')).toHaveLength(9))
  const usual = trendOf(records, 'pat', 'pulse')!.usual
  expect(usual).not.toBeNull()
  expect(screen.getByText(`their usual ${Math.round(usual!)} bpm`)).toBeTruthy()
  press('Back to the latest check-ins')
  // As it was left: nothing is read or asked for again (review of #322).
  expect(screen.getByRole('button', { name: 'Ask for new check-ins' })).toBeTruthy()
  // The name is kept in the phone's secure storage, and not beside the check-ins.
  expect(kept.secrets.kept.get('shares')).toContain(NAME)
  expect(JSON.stringify([...kept.files.kept])).not.toContain(NAME)

  expect((await home.client.endViewer(viewer.key))?.status).toBe(204)
  await act(async () => press('Ask for new check-ins'))
  expect(await screen.findByText(`${NAME}: sharing with this phone has ended.`)).toBeTruthy()
  expect(screen.queryByText(shown!.summary)).toBeNull()
})

it('says when a recovery card will end sharing, that it was called off, and then only that it ended (KV-344)', async () => {
  const kept = phone()
  const secrets = await newSecrets()
  const { key, receiveKey } = await publicKeys(secrets)
  await createShareStore(kept.secrets).add({
    id: '11111111-2222-4333-8444-555555555555', ended: false, name: NAME, pairedAt: null, address: home.base,
    device: home.keys, secrets, filesKey: await random32(), voidCards: [], countdown: null, lost: null,
  })
  await home.relay.enrolViewer(key, receiveKey, home.clock.at)
  const messages = history(1).map((r) => checkInMessage(toShared(r, { shareId: 's', painNote: false })!))
  const envelopes = await sealAll(home.sealer, { key, receiveKey }, messages)
  await home.client.postEnvelopes(envelopes.map(({ stream, sealed }) => ({ viewer: key, stream, sealed })))
  const now = (): number => home.clock.at
  /** The household's card, used by whoever typed it in: the desktop's own code. */
  const useACard = async (): Promise<void> => {
    const made = await makeCard(home.client, null)
    if (made.outcome !== 'made') throw new Error(made.outcome)
    const card = await cardKeyOf(made.code)
    if (card === null) throw new Error('not a card')
    await createCardClient({ address: home.base, card, now }).use()
  }
  const ask = async (): Promise<void> => {
    fireEvent.click(await screen.findByRole('button', { name: 'Ask for new check-ins' }))
  }

  render(<App reminder={noReminder()} client={createCaregiverClient({ phone: kept, now, thisMachine: true })} now={now} />)
  await waitFor(() => expect(document.querySelectorAll('article')).toHaveLength(1))
  await useACard()
  await ask()
  expect(await screen.findByText(/is set to end on/)).toBeTruthy()
  expect(document.querySelectorAll('article')).toHaveLength(1)

  await home.client.cancelCard(await home.relay.cardStanding(home.clock.at))
  await ask()
  expect(await screen.findByText(/no longer set to end/)).toBeTruthy()
  press('Close this message')
  await waitFor(() => expect(screen.queryByText(/set to end/)).toBeNull())

  await useACard()
  await ask()
  expect(await screen.findByText(/is set to end on/)).toBeTruthy()
  home.clock.at += CARD_WAIT_MS
  await ask()
  expect(await screen.findByText(`${NAME}: sharing with this phone has ended.`)).toBeTruthy()
  expect(document.body.textContent).not.toContain('card')
  expect(kept.files.kept.size).toBe(0)
})
