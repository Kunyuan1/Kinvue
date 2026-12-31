// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { createCaregiverClient } from '../phone'
import App from '../screens/App'
import { noReminder, phone } from './helpers'

// As `screens-end-to-end.test.tsx` has it: jsdom brings a Uint8Array of its own.
vi.hoisted(() => {
  globalThis.Uint8Array = Object.getPrototypeOf(Buffer) as typeof Uint8Array
})
afterEach(cleanup)

const text = (path: string): string => readFileSync(resolve(__dirname, '../android', path), 'utf8')

/**
 * What `updates.sh` looks for on an emulator is what the screen shows of what `UpdateTest.java`
 * leaves there (KV-367): Rosa from the phone's secure storage, and her check-in from its files.
 * So a change that no longer reads what an earlier version kept fails here, and not only there.
 * **Those files are not to be made again** when this fails: they are the phone that has not been
 * updated yet, and it is the app that has to read them.
 */
it('shows what an earlier version kept, by the words the emulator’s run waits for', async () => {
  const left = JSON.parse(text('app/src/androidTest/assets/phone.json')) as Record<'secrets' | 'files', Record<string, string>>
  const wanted = [.../else wanted=\((\w+) '([^']+)'\)/.exec(text('updates.sh'))!].slice(1)
  expect(wanted).toHaveLength(2)
  // As this computer writes the day. The emulator, which writes it as `updates.sh` has it, is American.
  wanted[1] = new Date(`${wanted[1]!}, 2026`).toLocaleDateString(undefined, { day: 'numeric', month: 'long' })
  const shown = async (kept: ReturnType<typeof phone>): Promise<string> => {
    // As a release is: https alone, and here no answer from anyone.
    const client = createCaregiverClient({ phone: kept, fetch: () => Promise.reject(new TypeError('network')) })
    render(<App client={client} reminder={noReminder()} />)
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Rosa' })).toBeTruthy())
    await waitFor(() => expect(document.body.textContent).toMatch(/could not be reached|no answer|not reach/i))
    const words = document.body.textContent
    cleanup()
    return words
  }
  const kept = phone()
  for (const place of ['secrets', 'files'] as const) {
    for (const [name, value] of Object.entries(left[place])) await kept[place].write(name, value)
  }
  const words = await shown(kept)
  for (const word of wanted) expect(words).toContain(word)

  // And each of the two says something of its own place: without the files, only the name is left.
  const lost = phone()
  await lost.secrets.write('shares', left.secrets.shares!)
  const less = await shown(lost)
  expect(less).toContain(wanted[0])
  expect(less).not.toContain(wanted[1])
})
