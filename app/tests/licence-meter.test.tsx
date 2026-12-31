// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import CaptureScreen from '@renderer/components/CaptureScreen'
import KeySettings from '@renderer/components/KeySettings'
import { KEY_METER, METER_NOTE_ID, MeterNote } from '@renderer/components/LicenceMeter'
import SetupScreen from '@renderer/components/SetupScreen'
import { confirmationDialog } from '../main/confirmation'
import type { KeyStatus } from '../shared/api-key'
import { METER_REPORTS, VIDEO_NOT_UPLOADED } from '../shared/licence-meter'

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
    // The one of the three a page that has been taken over cannot change (KV-296).
    ['by main, before a key is kept', () =>
      confirmationDialog({ kind: 'key', ending: 'WXYZ', replacing: null }).box.detail],
  ]
  it.each(wordings)('says who is told, when and how much, and no more than was found, %s', (_, words) => {
    const text = words()
    expect(text).toContain('Presage')
    expect(text).toContain(METER_REPORTS)
    expect(text).toContain(VIDEO_NOT_UPLOADED)
    // KV-65 read a schema and measured traffic. It did not show that nothing else goes, nor that
    // the readings do not, so the video is all that is said not to (review of #373).
    const rest = text.replace(VIDEO_NOT_UPLOADED, '').replace("Keep it only if it is your household's own key.", '')
    expect(rest).not.toMatch(/\b(nothing|never|only|offline|private|cannot|no one|nobody|none)\b/i)
    expect(rest).not.toMatch(/\b(is|are|was|were|does|do|will)(n[’']t| not)\b/i)
    expect(rest).not.toMatch(/\b(stays?|remains?|kept|leaves?|locally|on this computer)\b/i)
  })

  it('has facts that are the ones KV-65 found', () => {
    expect(METER_REPORTS).toMatch(/started and ended/)
    expect(METER_REPORTS).toMatch(/how many measurements/)
    expect(VIDEO_NOT_UPLOADED).toBe('The video is not being uploaded.')
  })

  it('tells whoever registers that it goes under their account, and what that shows', () => {
    expect(KEY_METER).toMatch(/under the account/)
    // Every reading is reported: one taken again, one that measured nothing, one not kept.
    expect(KEY_METER).toMatch(/when each reading was taken, whether or not it became a check-in/)
    // Shown where there is no key yet too, so never "this key".
    expect(KEY_METER).not.toMatch(/this key/)
  })
})

describe('where it is said (KV-232)', () => {
  const capture = (failure: 'camera-unavailable' | null): void => {
    render(<CaptureScreen failure={failure} onCancel={noop} captureSeconds={30} />)
  }

  it('is under Stop while the camera runs, and not announced over the advice', () => {
    capture(null)
    const note = screen.getByText(TOLD)
    expect(document.querySelectorAll(`[id="${METER_NOTE_ID}"]`)).toHaveLength(1)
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
