// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import CaptureScreen from '@renderer/components/CaptureScreen'
import KeySettings from '@renderer/components/KeySettings'
import { KEY_METER, MeterNote } from '@renderer/components/LicenceMeter'
import SetupScreen from '@renderer/components/SetupScreen'
import type { KeyStatus } from '../shared/api-key'

/**
 * What the SDK reports for each reading, said on screen (KV-232). Where a reading is started is the
 * dashboard's, in `dashboard.test.tsx`. By meaning and not by sentence, but for the limits KV-65
 * put on what may be said, which no rewording may cross.
 */
const noop = (): void => undefined
const said = (root: Element = document.body): string => root.textContent ?? ''
const TOLD = /tells Presage/

beforeEach(() => {
  const off = (): (() => void) => noop
  Object.defineProperty(window, 'kinvue', {
    configurable: true,
    value: { onCaptureProgress: off, onCaptureSettling: off, onCaptureGuidance: off, onCaptureFrame: off },
  })
})
afterEach(cleanup)

describe('what is said of the licence meter (KV-232)', () => {
  const wordings: [string, () => string][] = [
    ['to the person measured', () => said(render(<MeterNote className="" />).container)],
    ['to whoever registers the key', () => KEY_METER],
  ]
  it.each(wordings)('says who is told, when and how much, and no more than was found, %s', (_, words) => {
    const text = words()
    expect(text).toContain('Presage')
    expect(text).toMatch(/started and ended/)
    expect(text).toMatch(/how many measurements/)
    expect(text).toContain('The video is not being uploaded.')
    // KV-65 read a schema and measured traffic. It did not show that nothing else goes.
    expect(text).not.toMatch(/\b(nothing|never|only|offline|private|cannot|no one|nobody)\b/i)
  })

  it('tells whoever registers that it goes under their account, and what that shows', () => {
    expect(KEY_METER).toMatch(/under the account/)
    expect(KEY_METER).toMatch(/when each check-in was taken/)
  })
})

describe('where it is said (KV-232)', () => {
  const capture = (failure: 'camera-unavailable' | null): void => {
    render(<CaptureScreen failure={failure} onCancel={noop} captureSeconds={30} />)
  }

  it('is under Stop while the camera runs, and not announced over the advice', () => {
    capture(null)
    const note = screen.getByText(TOLD)
    const stop = screen.getByRole('button', { name: 'Stop' })
    expect(stop.compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0)
    expect(note.closest('[aria-live], [role="status"], [role="alert"]')).toBeNull()
  })

  it('is not on a capture that failed, which has something else to say', () => {
    capture('camera-unavailable')
    expect(screen.queryByText(TOLD)).toBeNull()
  })

  const setup = (keyStatus: KeyStatus): void => {
    render(
      <SetupScreen
        camera="off-for-apps"
        keyStatus={keyStatus}
        nameNeeded={false}
        unnamed={null}
        firstReading
        onNamed={noop}
        onCheckAgain={() => Promise.resolve('allowed')}
        onKeyKept={noop}
        onContinue={noop}
      />,
    )
  }

  it('is with the key on the setup screen, before the field, and only when a key is asked for', () => {
    setup('none')
    const field = screen.getByLabelText('Key')
    expect(field.compareDocumentPosition(screen.getByText(KEY_METER)) & Node.DOCUMENT_POSITION_PRECEDING).not.toBe(0)
    cleanup()
    setup('saved')
    expect(screen.queryByText(KEY_METER)).toBeNull()
  })

  it('is with the key on the dashboard, for a household that has one already', () => {
    render(<KeySettings status="saved" suspect={false} onKept={noop} />)
    expect(screen.getByText(KEY_METER)).toBeDefined()
  })
})
