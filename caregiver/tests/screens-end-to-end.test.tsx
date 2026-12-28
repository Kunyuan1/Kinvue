// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { presentAll, scoreSession } from '@kinvue/core/scoring'
import { checkInMessage } from '@kinvue/core/sync/message'
import { toShared } from '@kinvue/core/share'
import { createCaregiverClient } from '../phone'
import App from '../screens/App'
import { history, type Household, household, phone, sealAll } from './helpers'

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

it('pairs, names someone, and shows their latest check-in as their own computer does', async () => {
  const kept = phone()
  // Scored as the check-in computer scores each: against the days before it.
  const taken = history(9)
  const records = taken.map((r, i) => ({ ...r, assessment: scoreSession(r, taken.slice(0, i)) }))
  home.clock.at = Date.parse(records[8]!.capturedAt) + 60 * 60 * 1000
  const now = (): number => home.clock.at
  render(<App client={createCaregiverClient({ phone: kept, now })} now={now} />)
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
  // The name is kept in the phone's secure storage, and not beside the check-ins.
  expect(kept.secrets.kept.get('shares')).toContain(NAME)
  expect(JSON.stringify([...kept.files.kept])).not.toContain(NAME)

  expect((await home.client.endViewer(viewer.key))?.status).toBe(204)
  await act(async () => press('Ask for new check-ins'))
  expect(await screen.findByText(`${NAME}: sharing with this phone has ended.`)).toBeTruthy()
  expect(screen.queryByText(shown!.summary)).toBeNull()
})
