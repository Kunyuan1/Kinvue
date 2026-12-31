// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within, waitFor } from '@testing-library/react'
import App from '@renderer/App'
import SectionBoundary from '@kinvue/ui/SectionBoundary'
import { METER_NOTE_ID } from '@renderer/components/LicenceMeter'
import SinceLast, { DAY_CHECK_MS } from '@renderer/components/SinceLast'
import { deviceDay, replacing } from '@renderer/components/HistoryPanel'
import {
  NewerStoreError,
  UnreachableStoreError,
  UnreadableStoreError,
  UnrecognisedRecordError,
} from '@kinvue/core/session/store'
import { NOT_A_RECORD } from '@kinvue/core/session/check'
import type { Removal, RestoreResult, RestoreStep } from '@kinvue/core/session/lifecycle'
import type { SessionRecord } from '@kinvue/core/session/types'
import { scoreSession } from '@kinvue/core/scoring'
import { history, session } from '../../core/tests/helpers'
import { expectPersonSized } from './person-sized'
import type { PeopleNow, PersonShown } from '../shared/people'
import { PENDING_CAPTURE_TTL_MS } from '@kinvue/core/session/checkin'
import { DEMO_PERSON_ID as THE_DEMO } from '@kinvue/core/session/people'

/**
 * The person these tests show: a history from before KV-18, under the id it
 * always had, named. The demo is a person of its own now, under another id
 * (KV-18), so the person the dashboard reads is no longer the demo's constant.
 */
const DEMO_PERSON_ID = 'demo-margaret'
const DEMO_PERSON_NAME = 'Margaret'

/**
 * The setup screen's heading, first or next as it says which (review of #200).
 * Most tests here are about what the screen asks, not that word; the one test
 * that is pins it.
 */
const SETUP_HEADING = /^Before the (first|next) reading$/
import { failureTag } from '@kinvue/core/capture/failure'
import type { CameraAccess } from '../shared/camera-access'
import type { KeyStatus, SetKeyResult } from '../shared/api-key'
import {
  type AccessNow, type CardNow, type CheckInDelivery, type DeletedThere, DISAGREED_POINTER, type OnPhones,
  type SharingStatus,
} from '../shared/sharing'
import { checkPersonSized } from './person-sized'

/**
 * A card, or the chart, that can be made to throw while drawing (KV-163).
 *
 * Both delegate to the real component, so every other test here draws them
 * as they are. A throw of our own, rather than a record crafted to break one:
 * whatever breaks one today gets fixed, as `knownZone` fixed the last one, and
 * the test would quietly stop exercising anything.
 */
const drawControl = vi.hoisted(() => ({
  cardThrowsFor: null as string | null,
  chartThrows: false,
  presentThrows: false,
  captureThrows: false,
  questionsThrow: false,
  historyThrows: false,
}))

// The capture and question screens, as stand-ins: the real capture screen
// subscribes to the preload's capture events, which this bridge does not stub,
// and `failure-screens.test.tsx` draws both for real. Here only whether they
// throw matters (review of #164).
vi.mock('@renderer/components/CaptureScreen', () => ({
  // Says whose reading it is told it is (KV-18): what the screen does with the
  // name is `failure-screens.test.tsx`'s to check.
  default: ({ onCancel, name }: { onCancel: () => void; name?: string | null }) => {
    if (drawControl.captureThrows) throw new Error('capture screen failed to draw')
    return (
      <>
        <p>in front of the camera</p>
        <p>capture for {name ?? 'nobody named'}</p>
        <button type="button" onClick={onCancel}>
          Go back
        </button>
      </>
    )
  },
}))

vi.mock('@renderer/components/QuestionFlow', () => ({
  // And whom it is told to ask about the note's readers (KV-355), `note-readers.test.tsx`'s to check.
  default: ({
    name,
    personId,
    accessChanges,
    onDone,
  }: {
    name?: string | null
    personId: string | null
    accessChanges?: number
    onDone: (answers: never) => void
  }) => {
    if (drawControl.questionsThrow) throw new Error('questions failed to draw')
    return (
      <>
        <p>the questions</p>
        <p>questions for {name ?? 'nobody named'}</p>
        <p>{`note of ${String(personId)}, asked ${String(accessChanges)}`}</p>
        <button type="button" onClick={() => onDone({} as never)}>
          Finish the questions
        </button>
      </>
    )
  },
}))

// A throw in the screen's own code: `presentAll` mocked to throw outright,
// above every section, whatever it is handed.
vi.mock('@kinvue/core/scoring', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kinvue/core/scoring')>()
  return {
    ...actual,
    presentAll: (...args: Parameters<typeof actual.presentAll>) => {
      if (drawControl.presentThrows) throw new Error('scoring failed while drawing')
      return actual.presentAll(...args)
    },
  }
})

// Rendered as elements, not called: a call would run the real component's
// hooks on the wrapper's fiber, and the first conditional hook in either would
// break every test here with an error pointing at the mock (review of #164).
vi.mock('@kinvue/ui/SessionCard', async (importOriginal) => {
  const { default: Real } = await importOriginal<typeof import('@kinvue/ui/SessionCard')>()
  return {
    default: (props: Parameters<typeof Real>[0]) => {
      if (props.session.id === drawControl.cardThrowsFor) throw new Error('card failed to draw')
      return <Real {...props} />
    },
  }
})

vi.mock('@renderer/components/HistoryPanel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@renderer/components/HistoryPanel')>()
  const Real = actual.default
  return {
    ...actual,
    default: (props: Parameters<typeof Real>[0]) => {
      if (drawControl.historyThrows) throw new Error('history panel failed to draw')
      return <Real {...props} />
    },
  }
})

vi.mock('@kinvue/ui/TrendChart', async (importOriginal) => {
  const { default: Real } = await importOriginal<typeof import('@kinvue/ui/TrendChart')>()
  return {
    default: (props: Parameters<typeof Real>[0]) => {
      if (drawControl.chartThrows) throw new Error('chart failed to draw')
      return <Real {...props} />
    },
  }
})

/**
 * What the dashboard's error box says, from the call sites that decide it
 * (KV-95). `dashboardErrorText` is tested on its own in `failure.test.ts`; this
 * is the part that picks *which* fallback a caregiver reads, and when the box
 * goes away — the half the first version of #115 left unreached.
 *
 * The bridge is stubbed with only what `App` calls on the way to these states.
 * Rejections are shaped the way Electron delivers a failed `invoke`.
 */
const PATH = String.raw`C:\Users\someone\AppData\Roaming\kinvue\sessions\sessions.json`
const fromMain = (err: Error, channel: string): Error =>
  new Error(`Error invoking remote method '${channel}': ${String(err)}`)

/** Why a reload failed, as said after a write that landed, for a file another program holds (KV-235). */
const HELD =
  'The saved check-in history could not be opened: another program may be using it, or its ' +
  'permissions may need checking.'
/** How many times `text` is on the screen. */
const timesSaid = (text: string): number => (document.body.textContent ?? '').split(text).length - 1

let listSessions: ReturnType<typeof vi.fn<(personId: string) => Promise<SessionRecord[]>>>
let seedDemo: ReturnType<typeof vi.fn<() => Promise<number>>>
let reseedDemo: ReturnType<typeof vi.fn<() => Promise<number>>>
let startNewHistory: ReturnType<typeof vi.fn<() => Promise<string | null>>>
let lastExported: ReturnType<typeof vi.fn<() => Promise<string | null>>>
let exportHistory: ReturnType<
  typeof vi.fn<() => Promise<{ count: number; protected: boolean } | null>>
>
let restoreHistory: ReturnType<typeof vi.fn<() => Promise<RestoreStep | null>>>
let removeCheckIns: ReturnType<typeof vi.fn<(personId: string, which: Removal) => Promise<number>>>
let historyProtection: ReturnType<
  typeof vi.fn<() => Promise<'encrypted' | 'not-yet-encrypted' | 'no-key-store'>>
>
let restoreProtected: ReturnType<typeof vi.fn<() => Promise<RestoreResult>>>
let cancelRestore: ReturnType<typeof vi.fn<() => Promise<void>>>
let cameraAccess: ReturnType<typeof vi.fn<() => Promise<CameraAccess>>>
let openCameraSettings: ReturnType<typeof vi.fn<() => Promise<void>>>
let apiKeyStatus: ReturnType<typeof vi.fn<() => Promise<KeyStatus>>>
let setApiKey: ReturnType<typeof vi.fn<(key: string) => Promise<SetKeyResult>>>
let openKeyRegistration: ReturnType<typeof vi.fn<() => Promise<void>>>
let forgetApiKey: ReturnType<typeof vi.fn<() => Promise<KeyStatus>>>
let listPeople: ReturnType<typeof vi.fn<() => Promise<PeopleNow>>>
let recoveryCard: ReturnType<typeof vi.fn<() => Promise<CardNow>>>
/** Main saying the relay had forgotten something (KV-352), to whoever listens. */
let relayNoted: Set<() => void>
const onRelayNoted = (fn: () => void): (() => void) => {
  relayNoted.add(fn)
  return () => relayNoted.delete(fn)
}
let sharingStatus: ReturnType<typeof vi.fn<() => Promise<SharingStatus>>>
let lastDeletedAt: ReturnType<typeof vi.fn<(personId: string) => Promise<string | null>>>
let deletedThere: ReturnType<typeof vi.fn<(personId: string) => Promise<DeletedThere>>>
let onPhones: ReturnType<typeof vi.fn<(personId: string, which: Removal) => Promise<OnPhones>>>
let checkInDelivery: ReturnType<typeof vi.fn<(personId: string, id: string) => Promise<CheckInDelivery>>>

/** Presses the confirmation's Delete once it can be: it waits to say whose phones it reaches (KV-325). */
const pressDelete = async (): Promise<void> => {
  await waitFor(() => expect(screen.getByText<HTMLButtonElement>('Delete').disabled).toBe(false))
  fireEvent.click(screen.getByText('Delete'))
}

beforeEach(() => {
  listSessions = vi.fn<(personId: string) => Promise<SessionRecord[]>>()
  seedDemo = vi.fn<() => Promise<number>>()
  reseedDemo = vi.fn<() => Promise<number>>()
  startNewHistory = vi.fn<() => Promise<string | null>>()
  lastExported = vi.fn<() => Promise<string | null>>(() => Promise.resolve(null))
  exportHistory = vi.fn<() => Promise<{ count: number; protected: boolean } | null>>()
  restoreHistory = vi.fn<() => Promise<RestoreStep | null>>()
  removeCheckIns = vi.fn<(personId: string, which: Removal) => Promise<number>>()
  historyProtection = vi.fn<() => Promise<'encrypted' | 'not-yet-encrypted' | 'no-key-store'>>(
    () => Promise.resolve('encrypted'),
  )
  restoreProtected = vi.fn<() => Promise<RestoreResult>>()
  cancelRestore = vi.fn<() => Promise<void>>(() => Promise.resolve())
  cameraAccess = vi.fn<() => Promise<CameraAccess>>(() => Promise.resolve('allowed'))
  openCameraSettings = vi.fn<() => Promise<void>>(() => Promise.resolve())
  apiKeyStatus = vi.fn<() => Promise<KeyStatus>>(() => Promise.resolve('saved'))
  setApiKey = vi.fn<(key: string) => Promise<SetKeyResult>>(() =>
    Promise.resolve({ ok: true, status: 'saved' }),
  )
  openKeyRegistration = vi.fn<() => Promise<void>>(() => Promise.resolve())
  forgetApiKey = vi.fn<() => Promise<KeyStatus>>(() => Promise.resolve('none'))
  listPeople = vi.fn<() => Promise<PeopleNow>>(() =>
    Promise.resolve({ people: [{ id: DEMO_PERSON_ID, name: DEMO_PERSON_NAME }], demo: false, checkedIn: true }),
  )
  // Sharing's own screen is tested in sharing-screen.test.tsx; here it only has to be there.
  sharingStatus = vi.fn<() => Promise<SharingStatus>>(() =>
    Promise.resolve({ step: 'not-offered', why: 'not-yet', words: 'Sharing is not offered yet.' }),
  )
  recoveryCard = vi.fn<() => Promise<CardNow>>(() => Promise.resolve({ step: 'not-set-up' }))
  relayNoted = new Set()
  // Sent to nobody unless a test says otherwise (KV-304).
  lastDeletedAt = vi.fn(() => Promise.resolve(null))
  deletedThere = vi.fn(() => Promise.resolve({ known: true, deletions: 0, viewers: [] }))
  onPhones = vi.fn(() => Promise.resolve({ known: true, names: [] }))
  checkInDelivery = vi.fn<(personId: string, id: string) => Promise<CheckInDelivery>>(() =>
    Promise.resolve({ viewers: [], unreachableSince: null }),
  )
  Object.defineProperty(window, 'kinvue', {
    configurable: true,
    value: {
      sharingStatus,
      recoveryCard,
      // Read whatever the step since KV-300's review: someone can be removed in any.
      sharingAccess: () => Promise.resolve({ known: true, over: false, viewers: [], offers: [] }),
      sharingFetched: () => Promise.resolve({ known: true, readAt: 0, viewers: [] }),
      onRelayNoted,
      relayHealth: () => Promise.resolve({ silentSince: null, clock: false, troubles: [] }),
      onRelayHealth: () => () => undefined,
      checkInDelivery,
      deletedThere,
      lastDeletedAt,
      onPhones,
      listSessions,
      seedDemo,
      reseedDemo,
      startNewHistory,
      lastExported,
      exportHistory,
      restoreHistory,
      removeCheckIns,
      historyProtection,
      restoreProtected,
      cancelRestore,
      cameraAccess,
      openCameraSettings,
      apiKeyStatus,
      setApiKey,
      openKeyRegistration,
      forgetApiKey,
      listPeople,
      captureSeconds: vi.fn(() => Promise.resolve(90)),
      cancelCapture: vi.fn(() => Promise.resolve()),
    },
  })
  drawControl.cardThrowsFor = null
  drawControl.chartThrows = false
  drawControl.presentThrows = false
  drawControl.captureThrows = false
  drawControl.questionsThrow = false
  drawControl.historyThrows = false
  // The dashboard logs the original of anything it will not show.
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('the dashboard when the history cannot be shown', () => {
  it("shows only the store's sentence for an unreadable history", async () => {
    listSessions.mockRejectedValue(
      fromMain(new UnreadableStoreError(PATH, 'it is not valid JSON'), 'sessions:list'),
    )
    render(<App />)

    expect(await screen.findByText(/could not be read: it is not valid JSON/)).toBeTruthy()
    expect(document.body.textContent).not.toMatch(/invoking remote method|StoreError|kinvue\//)
  })

  it('names a history that could not be opened, rather than leaving the list empty and silent', async () => {
    listSessions.mockRejectedValue(
      fromMain(new UnreachableStoreError(PATH, 'EACCES', new Error('denied')), 'sessions:list'),
    )
    render(<App />)

    expect(await screen.findByText(/could not be opened \(EACCES\)/)).toBeTruthy()
  })

  it('says the list could not be shown for anything else, and logs the original', async () => {
    listSessions.mockRejectedValue(fromMain(new Error('something odd'), 'sessions:list'))
    render(<App />)

    expect(await screen.findByText('The check-ins could not be shown.')).toBeTruthy()
    expect(console.error).toHaveBeenCalled()
  })
})

describe('seeding the demo', () => {
  it('says nothing was added when the demo was already here (review of #259)', async () => {
    // A second press, or a second window: the store added none, and said so with 0.
    listSessions.mockResolvedValue([])
    seedDemo.mockResolvedValue(0)
    render(<App />)

    fireEvent.click(await screen.findByText('Seed demo history'))

    expect(
      await screen.findByText('The demo history is already here, so nothing was added.'),
    ).toBeTruthy()
    expect(screen.queryByText('The demo history was added.')).toBeNull()
  })

  it('does not say the demo was not added when only the reload after it failed', async () => {
    // Seeding wrote the fortnight; the list that follows is what failed, the
    // way the store says it, with a sentence that ends "Nothing has been
    // changed" (KV-235).
    listSessions
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(
        fromMain(new UnreachableStoreError(PATH, 'EBUSY', new Error('busy')), 'sessions:list'),
      )
    seedDemo.mockResolvedValue(12)
    render(<App />)

    fireEvent.click(await screen.findByText('Seed demo history'))

    expect((await screen.findByRole('alert')).textContent).toBe(
      `The demo history was added. The list could not be reloaded. ${HELD}`,
    )
    expect(document.body.textContent).not.toMatch(/Nothing has been changed/)
    expect(screen.queryByText('The demo history could not be added.')).toBeNull()
  })

  it('says it could not be added when seeding itself failed', async () => {
    listSessions.mockResolvedValue([])
    seedDemo.mockRejectedValue(fromMain(new Error('disk full'), 'demo:seed'))
    render(<App />)

    fireEvent.click(await screen.findByText('Seed demo history'))

    expect(await screen.findByText('The demo history could not be added.')).toBeTruthy()
  })

  it('clears the error once the list loads, so it never sits above the check-ins it denies', async () => {
    listSessions.mockResolvedValueOnce([]).mockResolvedValue([session({ id: 'after' })])
    seedDemo.mockRejectedValueOnce(fromMain(new Error('disk full'), 'demo:seed'))
    seedDemo.mockResolvedValueOnce(1)
    render(<App />)

    fireEvent.click(await screen.findByText('Seed demo history'))
    await screen.findByText('The demo history could not be added.')

    fireEvent.click(screen.getByText('Seed demo history'))
    await screen.findByText(/Looks normal|Not enough to say/)
    expect(screen.queryByText('The demo history could not be added.')).toBeNull()
  })
})

describe('starting a new history (KV-98)', () => {
  const unreadable = (): Error =>
    fromMain(new UnreadableStoreError(PATH, 'it is not valid JSON'), 'sessions:list')

  it('is offered for an unreadable history, and says the old file is kept', async () => {
    listSessions.mockRejectedValue(unreadable())
    render(<App />)

    expect(await screen.findByText('Start a new history')).toBeTruthy()
    // The household's, said whatever the number of people (KV-18): one file
    // holds everyone, and it cannot say who was in it.
    expect(document.body.textContent).toMatch(
      /sets aside everyone’s check-ins on this computer, and their names/,
    )
    expect(document.body.textContent).toMatch(/nothing in it is deleted/)
  })

  it('is not offered for a history that could not be opened, or for anything else', async () => {
    listSessions.mockRejectedValue(
      fromMain(new UnreachableStoreError(PATH, 'EBUSY', new Error('busy')), 'sessions:list'),
    )
    render(<App />)
    await screen.findByText(/could not be opened \(EBUSY\)/)
    expect(screen.queryByText('Start a new history')).toBeNull()

    cleanup()
    listSessions.mockRejectedValue(fromMain(new Error('odd'), 'sessions:list'))
    render(<App />)
    await screen.findByText('The check-ins could not be shown.')
    expect(screen.queryByText('Start a new history')).toBeNull()
  })

  it('is not offered when one entry cannot be read, which says the rest is intact', async () => {
    // Archiving months of baseline over one entry was the remedy on offer
    // until the review of #182.
    listSessions.mockRejectedValue(
      fromMain(
        new UnrecognisedRecordError(PATH, 2, 18, NOT_A_RECORD, 'check-ins'),
        'sessions:list',
      ),
    )
    render(<App />)
    // The not-a-record sentence, not the cannot-read one quoting it (review of #183).
    await screen.findByText(/Entry 2 of 18 .* is not a check-in at all\. Nothing/)
    expect(document.body.textContent).not.toMatch(/cannot read/)
    expect(document.body.textContent).toMatch(/the rest of the history is intact/)
    expect(screen.queryByText('Start a new history')).toBeNull()
  })

  it('sets the file aside on the press, clears the error, and names where the old file went', async () => {
    listSessions.mockRejectedValueOnce(unreadable()).mockResolvedValue([])
    startNewHistory.mockResolvedValue(`${PATH}.unreadable-2026-09-22`)
    render(<App />)

    fireEvent.click(await screen.findByText('Start a new history'))

    expect(await screen.findByText(/kept unchanged as .*unreadable-2026-09-22/)).toBeTruthy()
    expect(startNewHistory).toHaveBeenCalledTimes(1)
    expect(screen.queryByText(/could not be read/)).toBeNull()
    // Empty now, so the demo can be seeded again.
    expect(screen.getByText('Seed demo history')).toBeTruthy()
  })

  it('just loads the history when it has become readable in the meantime', async () => {
    // Main found nothing to set aside, so there is no "new history" to claim.
    listSessions.mockRejectedValueOnce(unreadable()).mockResolvedValue([session({ id: 'kept' })])
    startNewHistory.mockResolvedValue(null)
    render(<App />)

    fireEvent.click(await screen.findByText('Start a new history'))

    await screen.findByText(/Looks normal|Not enough to say/)
    expect(screen.queryByText(/new, empty history/)).toBeNull()
    expect(screen.queryByText(/could not be read/)).toBeNull()
    // A button that fired and did nothing says so (KV-98 review).
    expect(screen.getByText('The history could be read after all, so nothing was moved.'))
      .toBeTruthy()
  })

  it('keeps the way out on screen when a press fails, so a held file can be tried again', async () => {
    // Before the review this took the button away: the press's own error was
    // untagged, so the box stopped being "unreadable" and became a dead end.
    listSessions.mockRejectedValue(unreadable())
    startNewHistory
      .mockRejectedValueOnce(fromMain(new Error('EBUSY'), 'sessions:startNewHistory'))
      .mockResolvedValueOnce(`${PATH}.unreadable-2026-09-24`)
    render(<App />)

    fireEvent.click(await screen.findByText('Start a new history'))
    expect(await screen.findByText(/could not be set aside just now, so nothing was moved/))
      .toBeTruthy()

    listSessions.mockResolvedValue([])
    fireEvent.click(screen.getByText('Start a new history'))
    expect(await screen.findByText(/kept unchanged as .*unreadable-2026-09-24/)).toBeTruthy()
  })

  it('offers no button when the press finds the file is from a newer version', async () => {
    listSessions.mockRejectedValue(unreadable())
    startNewHistory.mockRejectedValue(
      fromMain(new NewerStoreError(PATH, 2, 'file'), 'sessions:startNewHistory'),
    )
    render(<App />)

    fireEvent.click(await screen.findByText('Start a new history'))

    expect(await screen.findByText(/written by a newer version of Kinvue/)).toBeTruthy()
    expect(screen.queryByText('Start a new history')).toBeNull()
  })

  it('still names where the old file went when the reload after it fails', async () => {
    listSessions
      .mockRejectedValueOnce(unreadable())
      .mockRejectedValueOnce(fromMain(new Error('odd'), 'sessions:list'))
    startNewHistory.mockResolvedValue(`${PATH}.unreadable-2026-09-24`)
    render(<App />)

    fireEvent.click(await screen.findByText('Start a new history'))

    expect(
      await screen.findByText(/everyone's check-ins and names, was kept unchanged as .*unreadable-2026-09-24\. The list/),
    ).toBeTruthy()
  })

  it('cannot be pressed twice while the first press is still running', async () => {
    listSessions.mockRejectedValueOnce(unreadable()).mockResolvedValue([])
    let finish: (value: string) => void = () => undefined
    startNewHistory.mockReturnValue(new Promise<string>((resolve) => (finish = resolve)))
    render(<App />)

    const button = await screen.findByText('Start a new history')
    fireEvent.click(button)
    fireEvent.click(button)
    expect(startNewHistory).toHaveBeenCalledTimes(1)
    expect((button as HTMLButtonElement).disabled).toBe(true)

    finish(`${PATH}.unreadable-2026-09-24`)
    await screen.findByText(/new, empty history was started/)
  })

  it('clears the notice once the list is loaded again later', async () => {
    listSessions.mockRejectedValueOnce(unreadable()).mockResolvedValue([])
    startNewHistory.mockResolvedValue(`${PATH}.unreadable-2026-09-24`)
    seedDemo.mockResolvedValue(12)
    render(<App />)

    fireEvent.click(await screen.findByText('Start a new history'))
    await screen.findByText(/new, empty history was started/)

    listSessions.mockResolvedValue([session({ id: 'seeded' })])
    fireEvent.click(screen.getByText('Seed demo history'))
    await screen.findByText(/Looks normal|Not enough to say/)
    expect(screen.queryByText(/new, empty history was started/)).toBeNull()
  })
})

describe('a card whose pulse was never compared (KV-87)', () => {
  it('reads "Not enough to say" and names the metric, not "Looks normal"', async () => {
    const past = [
      ...history(2, { pulseRateBpm: 82 }),
      session({ id: 'h-2', capturedAt: '2026-09-03T09:00:00.000Z', vitals: { pulseRateBpm: null } }),
    ]
    const scored = session({ id: 'thin', vitals: { pulseRateBpm: 101.5 } })
    scored.assessment = scoreSession(scored, past)
    listSessions.mockResolvedValue([scored])
    render(<App />)

    expect(await screen.findByText('Not enough to say')).toBeTruthy()
    expect(screen.getByText(/^Pulse was measured at this check-in but not compared/)).toBeTruthy()
    expect(screen.queryByText('Looks normal')).toBeNull()
  })

  it('keeps an amber card amber, and names the gap under it without the withheld clause', async () => {
    const past = [
      ...history(2, { pulseRateBpm: 82 }),
      session({ id: 'h-2', capturedAt: '2026-09-03T09:00:00.000Z', vitals: { pulseRateBpm: null } }),
    ]
    const scored = session({
      id: 'amber',
      vitals: { pulseRateBpm: 101.5 },
      answers: { sleep: 'poorly', painReported: true, skippedMeal: true },
    })
    scored.assessment = scoreSession(scored, past)
    listSessions.mockResolvedValue([scored])
    render(<App />)

    expect(await screen.findByText('Looks different')).toBeTruthy()
    const note = screen.getByText(/^Pulse was measured at this check-in but not compared/)
    expect(note.textContent).toMatch(/\(those 2 averaged 82 bpm\)\.$/)
    expect(note.textContent).not.toMatch(/not being called normal/)
  })
})

describe('what they said, on every card (KV-110)', () => {
  it('shows an answer whether or not a rule fired on it', async () => {
    // Sleeping well fires nothing; sleeping badly fires `poor-sleep`. Before
    // KV-110 only the second was visible, so a card with no sleep line was
    // ambiguous between well, all right and unknown.
    const past = history(5)
    const fine = session({ id: 'fine', capturedAt: '2026-09-20T09:00:00.000Z' })
    fine.assessment = scoreSession(fine, past)
    const poorly = session({
      id: 'poorly',
      capturedAt: '2026-09-21T09:00:00.000Z',
      answers: { sleep: 'poorly' },
    })
    poorly.assessment = scoreSession(poorly, past)
    listSessions.mockResolvedValue([fine, poorly])
    render(<App />)

    // The whole row, not one phrase (KV-110 review): a row rendering only the
    // answer no rule covers, or a blank, must not pass.
    expect(
      await screen.findByText('Answers: mood good · sleep well · skipped meals no · pain no'),
    ).toBeTruthy()
    expect(screen.getByText('Answers: mood good · sleep badly · skipped meals no · pain no')).toBeTruthy()
    // The rule still says what counted, separately from what was answered.
    expect(screen.getByText('Slept poorly')).toBeTruthy()
  })
})

describe('an old card, shown with today’s words (KV-138)', () => {
  it('drops "today", keeps the verdict, and says what today’s scorer would add', async () => {
    const past = [14, 16, 14, 16, 15].map((b, i) =>
      session({
        id: `b-${i}`,
        capturedAt: new Date(Date.UTC(2026, 8, i + 1, 9)).toISOString(),
        vitals: { breathingRateBrpm: b },
      }),
    )
    for (const p of past) p.assessment = scoreSession(p, past.slice(0, past.indexOf(p)))
    const old = session({
      id: 'old',
      capturedAt: new Date(Date.UTC(2026, 8, 10, 9)).toISOString(),
      vitals: { breathingRateBrpm: 5 },
    })
    // As a scorer before KV-9 and KV-93 stored it.
    old.assessment = {
      flag: 'normal',
      firedRules: [],
      summary: 'Today looks like a normal day for them.',
      baselineSessions: 5,
      baselineSeededSessions: 0,
    }
    listSessions.mockResolvedValue([...past, old])
    render(<App />)

    expect(await screen.findByText(
      'Scored again now, it would also note breathing below usual.',
    )).toBeTruthy()
    expect(document.body.textContent).not.toMatch(/Today looks/)
    expect(screen.getAllByText('Looks normal').length).toBeGreaterThan(0)
  })
})

describe('where the baseline is, while it is learning (KV-17)', () => {
  const mine = (records: SessionRecord[]): SessionRecord[] =>
    records.map((r) => ({ ...r, personId: DEMO_PERSON_ID }))

  it('shows one live line and a "Still learning" label, apart from an unusable card', async () => {
    const good = mine(history(1))
    const refused = mine([
      session({ id: 'refused', capturedAt: '2026-08-01T09:00:00.000Z', vitals: { confidence: 0.2 } }),
    ])
    for (const r of [...refused, ...good]) {
      const prior = [...refused, ...good].filter((p) => p.capturedAt < r.capturedAt)
      r.assessment = scoreSession(r, prior)
    }
    listSessions.mockResolvedValue([...refused, ...good])
    render(<App />)

    expect(
      await screen.findByText(
        `Still learning ${DEMO_PERSON_NAME}’s usual — 1 of 3 usable check-ins so far. 1 check-in could not be used, so it is not counted.`,
      ),
    ).toBeTruthy()
    expect(screen.getByText('Too early to compare')).toBeTruthy()
    expect(screen.getByText('Not enough to say')).toBeTruthy()
  })

  it('says nothing once comparisons have started', async () => {
    // Scored as a real store holds them, so the first three cards are labelled
    // "Too early to compare" — which is right, and not what this is about: it
    // asserts the header's absence, not the page's (KV-17 review).
    const records = mine([...history(5), session({ id: 'now', capturedAt: '2026-10-01T09:00:00.000Z' })])
    records.forEach((r, i) => (r.assessment = scoreSession(r, records.slice(0, i))))
    listSessions.mockResolvedValue(records)
    render(<App />)

    expect((await screen.findAllByText('Too early to compare')).length).toBe(3)
    expect(screen.queryByText(/usable check-ins so far/)).toBeNull()
  })
})

describe('how far back a card’s usual reaches (KV-154)', () => {
  // The header line is live, measured to now; pin it. Only `Date` is faked, so
  // the async queries below still wait on real timers.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-10-01T09:00:00.000Z'))
  })
  afterEach(() => vi.useRealTimers())

  /** Five check-ins in January, then one on Sep 30: a usual gone stale. */
  const staleHistory = (extra: SessionRecord[] = []): SessionRecord[] => {
    const january = Array.from({ length: 5 }, (_, i) =>
      session({ id: `jan-${i}`, capturedAt: new Date(Date.UTC(2026, 0, i + 1, 9)).toISOString() }),
    )
    const now = session({ id: 'now', capturedAt: '2026-09-30T09:00:00.000Z' })
    const records = [...extra, ...january, now].map((r) => ({ ...r, personId: DEMO_PERSON_ID }))
    records.forEach((r, i) => {
      if (r.seeded !== true) r.assessment = scoreSession(r, records.slice(0, i))
    })
    return records
  }

  it('notes a stale usual on the card, and says once in the header how far back it reaches', async () => {
    listSessions.mockResolvedValue(staleHistory())
    render(<App />)

    expect(
      await screen.findByText(
        'Their usual here is 5 check-ins, the most recent of them 8 months before this one.',
      ),
    ).toBeTruthy()
    expect(
      screen.getByText(`${DEMO_PERSON_NAME}’s usual is the last 6 usable check-ins reaching back 9 months.`),
    ).toBeTruthy()
    // Only the card whose usual had gone stale says so.
    expect(screen.getAllByText(/the most recent of them/).length).toBe(1)
  })

  it('puts the stale note after the seeded one, as the second half of it (review of #158)', async () => {
    const seeded = Array.from({ length: 3 }, (_, i) =>
      session({
        id: `seed-${i}`,
        capturedAt: new Date(Date.UTC(2025, 11, 20 + i, 9)).toISOString(),
        seeded: true,
      }),
    )
    listSessions.mockResolvedValue(staleHistory(seeded))
    render(<App />)

    const stale = await screen.findByText(
      'Their usual here is 8 check-ins, the most recent of them 8 months before this one.',
    )
    const seededNote = screen.getByText(/^Their usual here is partly seeded demo data — 3 of the 8/)
    expect(seededNote.compareDocumentPosition(stale) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })
})

describe('how long since their last check-in (KV-346)', () => {
  const NOW = Date.parse('2026-10-01T09:00:00.000Z')
  const LONG = /longer than usual/
  /** One a day, the last of them `ago` days before the 1st. */
  const daily = (ago: number, overrides: Partial<SessionRecord> = {}): SessionRecord[] =>
    Array.from({ length: 10 }, (_, i) => ({
      ...session({ id: `d-${i}`, capturedAt: new Date(NOW - (ago + 9 - i) * 86_400_000).toISOString() }),
      personId: DEMO_PERSON_ID,
      timeZone: 'UTC',
      ...overrides,
    }))
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
    vi.setSystemTime(NOW)
  })
  afterEach(() => vi.useRealTimers())
  /** The dashboard open, and its answer in on whether a check-in was deleted: no line before it. */
  const opened = async (): Promise<void> => {
    render(<App />)
    await waitFor(() => expect(lastDeletedAt).toHaveBeenCalled())
    await act(async () => void (await lastDeletedAt.mock.results.at(-1)?.value))
  }

  it('says so with the numbers, asks nothing of anyone, and blames nobody', async () => {
    listSessions.mockResolvedValue(daily(3))
    render(<App />)
    const line = (await screen.findByText(LONG)).textContent
    expect(line).toContain('The last check-in here was 3 days ago, on ')
    expect(line).toContain(`longer than usual for ${DEMO_PERSON_NAME}`)
    expect(line).toContain('Usually the next one comes the next day, as it did all of the last 9 times.')
    expect(line).not.toMatch(/miss|skip|forg|late|should|overdue|worr|urgent|emergency|\byou/i)
  })

  it('says nothing of yesterday, and does once the day has gone by with the page left open', async () => {
    listSessions.mockResolvedValue(daily(1))
    await opened()
    expect(screen.queryByText(LONG)).toBeNull()
    // Midnight, where the person is, is 15 hours on.
    act(() => void vi.advanceTimersByTime(14 * DAY_CHECK_MS))
    expect(screen.queryByText(LONG)).toBeNull()
    act(() => void vi.advanceTimersByTime(DAY_CHECK_MS))
    expect((await screen.findByText(LONG)).textContent).toContain('2 days ago')
  })

  it('looks again when the computer is woken, whose timers slept too', async () => {
    listSessions.mockResolvedValue(daily(1))
    await opened()
    vi.setSystemTime(NOW + 2 * 86_400_000)
    fireEvent.focus(window)
    expect((await screen.findByText(LONG)).textContent).toContain('3 days ago')
  })

  it('calls someone not yet named *this person*, within the sentence', async () => {
    listPeople.mockResolvedValue({ people: [{ id: DEMO_PERSON_ID, name: null }], demo: false, checkedIn: true })
    listSessions.mockResolvedValue(daily(3))
    render(<App />)
    // Past the setup screen, which asks for the name first.
    fireEvent.click(await screen.findByText('Go to the check-ins'))
    expect((await screen.findByText(LONG)).textContent).toContain('longer than usual for this person. Usually')
  })

  it('says nothing once one was deleted since the last here: it may have been the next', async () => {
    const history = daily(3)
    listSessions.mockResolvedValue(history)
    const taken = Date.parse(history.at(-1)!.capturedAt)
    for (const [deletedAt, said] of [
      [taken + 1, false],
      [NOW, false],
      [taken - 1, true],
    ] as const) {
      lastDeletedAt.mockResolvedValue(new Date(deletedAt).toISOString())
      const { unmount } = render(<App />)
      await screen.findByText('People on this computer')
      await act(async () => undefined)
      expect(screen.queryByText(LONG) !== null).toBe(said)
      unmount()
    }
    expect(lastDeletedAt).toHaveBeenCalledWith(DEMO_PERSON_ID)
  })

  it('waits to know whether one was, of the list it is drawing, and says nothing if it cannot', async () => {
    const history = daily(3)
    lastDeletedAt.mockResolvedValue(null)
    const { rerender } = render(<SinceLast sessions={history} personId={DEMO_PERSON_ID} name="Pat" />)
    expect(screen.queryByText(LONG)).toBeNull()
    await screen.findByText(LONG)
    // Deleted, and the list drawn again: what was known was of the longer one.
    let answer: (at: string | null) => void = () => undefined
    lastDeletedAt.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    rerender(<SinceLast sessions={history.slice(0, -1)} personId={DEMO_PERSON_ID} name="Pat" />)
    expect(screen.queryByText(LONG)).toBeNull()
    await act(async () => answer(new Date(NOW).toISOString()))
    expect(screen.queryByText(LONG)).toBeNull()

    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    lastDeletedAt.mockRejectedValue(new Error('busy'))
    rerender(<SinceLast sessions={[...history]} personId={DEMO_PERSON_ID} name="Pat" />)
    await act(async () => undefined)
    expect(screen.queryByText(LONG)).toBeNull()
  })

  it('says nothing of the demo, whose days are nobody’s', async () => {
    listPeople.mockResolvedValue({ people: [], demo: true, checkedIn: false })
    listSessions.mockResolvedValue(daily(9, { personId: THE_DEMO, seeded: true }))
    render(<App />)
    await waitFor(() => expect(listSessions).toHaveBeenCalled())
    await act(async () => undefined)
    expect(screen.queryByText(LONG)).toBeNull()
  })
})

describe('the trend, one metric over the baseline window (KV-4)', () => {
  /** This person's check-ins, each scored against the ones before it, as a store holds them. */
  const scored = (records: SessionRecord[]): SessionRecord[] => {
    const mine = records.map((r) => ({ ...r, personId: DEMO_PERSON_ID }))
    mine.forEach((r, i) => {
      if (r.seeded !== true) r.assessment = scoreSession(r, mine.slice(0, i))
    })
    return mine
  }
  const latest = (over: Parameters<typeof session>[0] = {}): SessionRecord =>
    session({ id: 'latest', capturedAt: '2026-10-01T09:00:00.000Z', ...over })
  const circles = (): SVGCircleElement[] =>
    Array.from(document.querySelectorAll<SVGCircleElement>('section svg[role="img"] circle'))
  /**
   * The demo's days, as the store lists them: seeded, under the demo's own id (KV-18),
   * and shown when it is chosen at the top. A trend is the demo's or a person's, never
   * both (KV-252), so seeded days are drawn only here. That a seeded day under a person's
   * id is not theirs is `core`'s to pin: the dashboard is only handed the store's list
   * (review of #263).
   */
  const showDemo = async (count: number): Promise<void> => {
    const demo = Array.from({ length: count }, (_, i) => ({
      ...session({ id: `seed-${i}`, capturedAt: `2026-09-0${i + 1}T09:00:00.000Z`, seeded: true }),
      personId: THE_DEMO,
    }))
    listPeople.mockResolvedValue({
      people: [{ id: DEMO_PERSON_ID, name: DEMO_PERSON_NAME }],
      demo: true,
      checkedIn: true,
    })
    listSessions.mockImplementation((id: string) => Promise.resolve(id === THE_DEMO ? demo : []))
    render(<App />)
    fireEvent.click(await screen.findByRole('button', { name: 'The demo' }))
  }

  it('draws one point a day, and lists every reading in the table (KV-170)', async () => {
    const on21 = (id: string, time: string, pulse: number): SessionRecord =>
      session({
        id,
        capturedAt: `2026-09-21T${time}:00.000Z`,
        timeZone: 'Europe/London',
        vitals: { pulseRateBpm: pulse },
      })
    listSessions.mockResolvedValue(
      scored([
        ...history(3),
        on21('a', '08:00', 70),
        on21('b', '08:10', 85),
        on21('c', '19:00', 72),
        latest({ timeZone: 'Europe/London' }),
      ]),
    )
    render(<App />)
    expect(await screen.findByText('Pulse, bpm, over the last 7 check-ins.')).toBeTruthy()
    // Three days with no zone, the 21st once, and the latest: five points, not seven.
    expect(circles()).toHaveLength(5)
    const rows = [...document.querySelectorAll('section table tbody tr')].map((r) => r.textContent ?? '')
    expect(rows).toHaveLength(7)
    // The 21st's three, each with its time, and the one on the line said (review of #262).
    const rowsOn21 = rows.filter((r) => /Sep 21, /.test(r))
    expect(rowsOn21).toHaveLength(3)
    expect(rowsOn21.filter((r) => r.includes('on the line'))).toHaveLength(1)
    expect(rowsOn21.find((r) => r.includes('on the line'))).toContain('72')
    // A day of one says neither.
    expect(rows.filter((r) => r.includes('on the line'))).toHaveLength(1)
    expect(
      screen.getByText(
        'On 1 day here there was more than one check-in. The line goes through the latest of ' +
          'that day; the table lists every one.',
      ),
    ).toBeTruthy()
  })

  it('draws the metric chosen, with the latest marked and the usual the card compared with', async () => {
    listSessions.mockResolvedValue(scored([...history(5), latest({ vitals: { pulseRateBpm: 80 } })]))
    render(<App />)

    expect(await screen.findByText('Pulse, bpm, over the last 6 check-ins.')).toBeTruthy()
    expect(screen.getByText('their usual 72 bpm')).toBeTruthy()
    // The latest point's own label, in the drawing — the card beside it says 80 bpm too.
    expect(screen.getAllByText('80 bpm').some((e) => e.tagName.toLowerCase() === 'text')).toBe(true)
    expect(circles().filter((c) => c.dataset.latest === 'true').length).toBe(1)

    fireEvent.click(screen.getByRole('button', { name: 'Breathing' }))
    expect(screen.getByText('Breathing, br/min, over the last 6 check-ins.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Breathing' }).getAttribute('aria-pressed')).toBe('true')
  })

  it('draws the not-flagged band behind the points, keyed, once there is a usual (KV-165)', async () => {
    listSessions.mockResolvedValue(scored([...history(5), latest({ vitals: { pulseRateBpm: 80 } })]))
    render(<App />)

    expect(await screen.findByText(/^pulse not flagged between \d+ and \d+ bpm$/)).toBeTruthy()
    expect(document.querySelectorAll('section svg[role="img"] rect[data-usual-range]').length).toBe(1)
    const label = document.querySelector('section svg[role="img"]')?.getAttribute('aria-label') ?? ''
    expect(label).toMatch(/Band: pulse not flagged between \d+ and \d+ bpm\./)
  })

  it('draws the band the right way up, edged, and HRV’s to the top of the plot (review of #168)', async () => {
    listSessions.mockResolvedValue(scored([...history(5), latest({ vitals: { pulseRateBpm: 80 } })]))
    render(<App />)
    await screen.findByText(/^pulse not flagged between/)
    const geometry = (): { top: number; bottom: number; edges: number[] } => {
      const rect = document.querySelector('section svg[role="img"] rect[data-usual-range]')!
      const top = Number(rect.getAttribute('y'))
      const height = Number(rect.getAttribute('height'))
      // A swapped low and high draws a negative or zero height.
      expect(height).toBeGreaterThan(0)
      const edges = Array.from(document.querySelectorAll('section svg[role="img"] line[data-band-edge]'))
        .map((l) => Number(l.getAttribute('y1')))
        .sort((a, b) => a - b)
      return { top, bottom: top + height, edges }
    }
    const pulse = geometry()
    expect(pulse.edges).toEqual([pulse.top, pulse.bottom])

    fireEvent.click(screen.getByRole('button', { name: 'HRV' }))
    await screen.findByText(/^HRV not flagged at \d+ ms or above$/)
    const hrv = geometry()
    expect(hrv.top).toBe(16) // the plot's top: HRV's band has no ceiling
    expect(hrv.edges).toEqual([hrv.bottom])
  })

  it('draws no range while the usual is still being learned (KV-165)', async () => {
    listSessions.mockResolvedValue(scored([...history(1), latest()]))
    render(<App />)
    await screen.findByText(/^No usual for pulse yet/)
    expect(document.querySelector('rect[data-usual-range]')).toBeNull()
    expect(screen.queryByText(/not flagged/)).toBeNull()
  })

  it('says on the chart when there is no usual yet, and draws no line (#17)', async () => {
    listSessions.mockResolvedValue(scored([...history(1), latest()]))
    render(<App />)

    expect(
      await screen.findByText(
        'No usual for pulse yet — 1 of the 3 readings needed, so there is no line to compare with.',
      ),
    ).toBeTruthy()
    expect(screen.queryByText(/^their usual/)).toBeNull()
  })

  it('draws the demo’s days hollow, with a key, and says so', async () => {
    await showDemo(4)

    expect(
      await screen.findByText('Every point here is seeded demo data, not measured.'),
    ).toBeTruthy()
    expect(circles()).toHaveLength(4)
    for (const c of circles()) {
      expect(c.dataset.seeded).toBe('true')
      expect(c.getAttribute('fill')).toBe('var(--color-raised)')
    }
    expect(screen.getByText('seeded demo data', { selector: 'span' })).toBeTruthy()
  })

  it('reads out the check-in nearest the pointer', async () => {
    listSessions.mockResolvedValue(scored([...history(5), latest({ vitals: { pulseRateBpm: 80 } })]))
    render(<App />)
    await screen.findByText('Pulse, bpm, over the last 6 check-ins.')

    // jsdom lays nothing out; give the chart the size of its own drawing.
    const svg = document.querySelector<SVGSVGElement>('section svg[role="img"]')
    vi.spyOn(svg!, 'getBoundingClientRect').mockReturnValue({
      left: 0, top: 0, width: 640, height: 180, right: 640, bottom: 180, x: 0, y: 0, toJSON: () => ({}),
    })
    fireEvent.pointerMove(svg!.querySelector('rect[data-pointer-area]')!, { clientX: 630 })
    const readout = screen.getByRole('tooltip')
    expect(readout.getAttribute('aria-live')).toBeNull()
    // Not announced: no status region holds it. The dashboard has one of its
    // own, for notices (review of #196), so the page is not checked for none.
    expect(readout.closest('[role="status"], [aria-live]')).toBeNull()
    expect(readout.querySelector('[role="status"], [aria-live]')).toBeNull()
    expect(readout.textContent).toContain('80 bpm')
    expect(readout.textContent).toContain('latest')
  })

  it('drops the readout when the metric changes under a parked pointer (second review of #162)', async () => {
    listSessions.mockResolvedValue(scored([...history(5), latest({ vitals: { pulseRateBpm: 80 } })]))
    render(<App />)
    await screen.findByText('Pulse, bpm, over the last 6 check-ins.')
    const svg = document.querySelector<SVGSVGElement>('section svg[role="img"]')
    vi.spyOn(svg!, 'getBoundingClientRect').mockReturnValue({
      left: 0, top: 0, width: 640, height: 180, right: 640, bottom: 180, x: 0, y: 0, toJSON: () => ({}),
    })
    fireEvent.pointerMove(svg!.querySelector('rect[data-pointer-area]')!, { clientX: 630 })
    expect(screen.getByRole('tooltip')).toBeTruthy()

    // As from the keyboard: the pointer never leaves the plot.
    fireEvent.click(screen.getByRole('button', { name: 'HRV' }))
    expect(screen.getByText('HRV, ms, over the last 6 check-ins.')).toBeTruthy()
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('dates a lone point under the point (second review of #162)', async () => {
    listSessions.mockResolvedValue(scored([latest()]))
    render(<App />)
    await screen.findByText('Pulse, bpm, at the latest check-in.')
    const dot = document.querySelector<SVGCircleElement>('section svg[role="img"] circle')
    const dates = document.querySelectorAll<SVGTextElement>('section svg [data-axis-date]')
    expect(dates.length).toBe(1)
    expect(dates[0]?.getAttribute('x')).toBe(dot?.getAttribute('cx'))
    expect(dates[0]?.getAttribute('text-anchor')).toBe('middle')
  })

  it('offers the same points as a table', async () => {
    listSessions.mockResolvedValue(scored([...history(2), latest({ vitals: { pulseRateBpm: 80 } })]))
    render(<App />)
    await screen.findByText('Show as a table')
    const rows = document.querySelectorAll('section table tbody tr')
    expect(rows.length).toBe(3)
    expect(rows[0]?.textContent).toContain('80')
    expect(rows[0]?.textContent).toContain('latest')
  })

  it('keeps the dashboard on screen over a record whose zone would throw (review of #162)', async () => {
    // The store casts parsed JSON without checking inside records; '' and an
    // unknown zone both make Intl throw, and there is no error boundary.
    const odd = scored([
      ...history(3),
      session({ id: 'blank-zone', capturedAt: '2026-09-20T09:00:00.000Z', timeZone: '' }),
      latest({ timeZone: 'Mars/Olympus_Mons' }),
    ])
    listSessions.mockResolvedValue(odd)
    render(<App />)
    expect(await screen.findByText('Pulse, bpm, over the last 5 check-ins.')).toBeTruthy()
    expect(screen.getAllByText(/^Looks normal$/).length).toBeGreaterThan(0)
  })

  it('says on the card, and under the chart, when a day is shown in the reader\u2019s zone because the recorded one could not be read (KV-166)', async () => {
    listSessions.mockResolvedValue(
      scored([
        ...history(3),
        session({ id: 'blank-zone', capturedAt: '2026-09-20T09:00:00.000Z', timeZone: '' }),
        latest({ timeZone: 'Mars/Olympus_Mons' }),
      ]),
    )
    render(<App />)
    // The two damaged cards each say it; the three from before zones were kept do not.
    expect(
      await screen.findAllByText(
        'Shown in your time zone: the time zone this check-in was taken in could not be read.',
      ),
    ).toHaveLength(2)
    expect(
      screen.getByText(
        '2 points here are dated in your time zone: the time zone they were taken in could not be read.',
      ),
    ).toBeTruthy()
    // A line of its own across the card, not in the date's column, which is sized to its
    // widest line and would squeeze the verdict beside it (review of #260).
    for (const note of document.querySelectorAll('[data-zone-note]')) {
      expect(note.closest('.shrink-0')).toBeNull()
      expect(note.closest('header')).toBeNull()
      expect(note.closest('article')).not.toBeNull()
    }
    // The table marks the two points, and only those (review of #260).
    const rows = [...document.querySelectorAll('section table tbody tr')].map((r) => r.textContent ?? '')
    expect(rows.filter((r) => r.includes('your time zone'))).toHaveLength(2)
  })

  it('quotes a fractional reading as the card does, whole (review of #162)', async () => {
    // Real captures are fractional; every other fixture here is whole, which
    // is where one decimal and none agree.
    listSessions.mockResolvedValue(scored([...history(3), latest({ vitals: { pulseRateBpm: 74.6 } })]))
    render(<App />)
    await screen.findByText('Show as a table')
    expect(screen.getAllByText('75 bpm').length).toBeGreaterThanOrEqual(2) // card and chart label
    expect(document.body.textContent).not.toMatch(/74\.6/)
  })

  it('keys only the kinds of point on the chart: an all-seeded demo has no "measured" (review of #162)', async () => {
    await showDemo(5)
    expect(await screen.findByText('Every point here is seeded demo data, not measured.')).toBeTruthy()
    expect(screen.getByText('seeded demo data', { selector: 'span' })).toBeTruthy()
    expect(screen.queryByText('measured', { selector: 'span' })).toBeNull()
  })

  it('dates points with the year when they cross into another (review of #162)', async () => {
    const december = Array.from({ length: 3 }, (_, i) =>
      session({ id: `dec-${i}`, capturedAt: `2025-12-2${i + 1}T12:00:00.000Z`, timeZone: 'UTC' }),
    )
    listSessions.mockResolvedValue(
      scored([...december, latest({ capturedAt: '2026-01-05T12:00:00.000Z', timeZone: 'UTC' })]),
    )
    render(<App />)
    await screen.findByText('Show as a table')
    const rows = Array.from(document.querySelectorAll('section table tbody tr')).map((r) => r.textContent ?? '')
    expect(rows[0]).toContain('2026')
    expect(rows.at(-1)).toContain('2025')
  })

  it("decides the year in each point's own zone, not UTC (second review of #162)", async () => {
    // Both are Jan 2026 in Tokyo; the first is still 2025 in UTC.
    const tokyo = (id: string, capturedAt: string): SessionRecord =>
      session({ id, capturedAt, timeZone: 'Asia/Tokyo' })
    listSessions.mockResolvedValue(
      scored([
        tokyo('ny-1', '2025-12-31T20:00:00.000Z'),
        tokyo('ny-2', '2026-01-01T02:00:00.000Z'),
        tokyo('ny-3', '2026-01-02T02:00:00.000Z'),
        latest({ capturedAt: '2026-01-05T02:00:00.000Z', timeZone: 'Asia/Tokyo' }),
      ]),
    )
    render(<App />)
    await screen.findByText('Show as a table')
    const rows = Array.from(document.querySelectorAll('section table tbody tr')).map((r) => r.textContent ?? '')
    expect(rows.at(-1)).toContain('Jan 1')
    for (const row of rows) expect(row).not.toMatch(/202[56]/)
  })

  it('leaves the year off within one', async () => {
    listSessions.mockResolvedValue(scored([...history(2), latest()]))
    render(<App />)
    await screen.findByText('Show as a table')
    const first = document.querySelector('section table tbody tr')?.textContent ?? ''
    expect(first).not.toContain('2026')
  })

  it('keeps the notes on a tab with no readings to draw (second review of #162)', async () => {
    const noHrv = history(4, { hrvRmssdMs: null })
    listSessions.mockResolvedValue(
      scored([
        ...noHrv,
        latest({ vitals: { hrvRmssdMs: null } }),
        session({ id: 'r-1', capturedAt: '2026-10-02T09:00:00.000Z', vitals: { confidence: 0.2 } }),
        session({ id: 'r-2', capturedAt: '2026-10-03T09:00:00.000Z', vitals: { confidence: 0.2 } }),
      ]),
    )
    render(<App />)
    fireEvent.click(await screen.findByRole('button', { name: 'HRV' }))

    expect(screen.getByText('No HRV readings to draw.')).toBeTruthy()
    // No point is drawn, so none is called the earlier one.
    expect(screen.getByText('The 2 most recent check-ins could not be used.')).toBeTruthy()
    expect(screen.getByText('HRV was not measured at the latest check-in.')).toBeTruthy()
  })

  it('draws nothing when no check-in could be used', async () => {
    listSessions.mockResolvedValue(
      scored([session({ id: 'r', capturedAt: '2026-09-01T09:00:00.000Z', vitals: { confidence: 0.2 } })]),
    )
    render(<App />)
    await screen.findByText('Not enough to say')
    expect(screen.queryByRole('button', { name: 'Pulse' })).toBeNull()
  })
})

describe('one section that cannot be drawn (KV-163)', () => {
  const three = (): SessionRecord[] =>
    [
      ...history(3),
      session({ id: 'latest', capturedAt: '2026-10-01T09:00:00.000Z', vitals: { pulseRateBpm: 80 } }),
    ].map((r) => ({ ...r, personId: DEMO_PERSON_ID }))
  const cards = (): Element[] => Array.from(document.querySelectorAll('article'))

  it('leaves a sentence where that card was, and the other cards and the chart drawn', async () => {
    drawControl.cardThrowsFor = 'h-1'
    listSessions.mockResolvedValue(three())
    render(<App />)

    expect(
      await screen.findByText('This check-in could not be shown. It is still saved, unchanged.'),
    ).toBeTruthy()
    expect(cards().length).toBe(3)
    expect(screen.getByText('Pulse, bpm, over the last 4 check-ins.')).toBeTruthy()
    // For the developer, in the console; never on the screen.
    expect(console.error).toHaveBeenCalledWith(
      'A dashboard section could not be drawn.',
      expect.objectContaining({ message: 'card failed to draw' }),
      expect.anything(),
    )
    expect(document.body.textContent).not.toMatch(/failed to draw|Error/)
  })

  it('keeps every card when the chart is the part that fails', async () => {
    drawControl.chartThrows = true
    listSessions.mockResolvedValue(three())
    render(<App />)

    expect(await screen.findByText(/^The trend could not be drawn\./)).toBeTruthy()
    expect(cards().length).toBe(4)
    expect(screen.queryByRole('button', { name: 'Pulse' })).toBeNull()
  })

  it("says so in a sentence when the screen's own code throws, and offers another try", async () => {
    drawControl.presentThrows = true
    listSessions.mockResolvedValue(three())
    render(<App />)

    const sentence = await screen.findByText(
      'Kinvue could not show this screen. Nothing saved has been changed.',
    )
    // Still the page's landmark, so it can be found (review of #164).
    expect(screen.getByRole('main').contains(sentence)).toBe(true)
    expect(console.error).toHaveBeenCalledWith(
      'A dashboard section could not be drawn.',
      expect.objectContaining({ message: 'scoring failed while drawing' }),
      expect.anything(),
    )
    expect(document.body.textContent).not.toMatch(/failed while drawing|Error/)
    // Whatever it caught, a capture may be running: it is abandoned.
    expect(window.kinvue.cancelCapture).toHaveBeenCalled()

    // A throw that has cleared: "Try again" draws the screen from nothing.
    drawControl.presentThrows = false
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('Pulse, bpm, over the last 4 check-ins.')).toBeTruthy()
    expect(cards().length).toBe(4)
  })

  it("fails one card, not the screen, for a record that cannot be presented (review of #164)", async () => {
    // A real one, not a mock: a stored assessment the store let through without
    // its fired rules, which `present` cannot read.
    const records = three()
    const damaged = records[1]!
    damaged.assessment = { flag: 'normal', summary: 'x' } as unknown as SessionRecord['assessment']
    listSessions.mockResolvedValue(records)
    render(<App />)

    expect(
      await screen.findByText('This check-in could not be shown. It is still saved, unchanged.'),
    ).toBeTruthy()
    expect(cards().length).toBe(3)
    expect(screen.queryByText(/^Kinvue could not show this screen/)).toBeNull()
    expect(console.error).toHaveBeenCalledWith(
      `Check-in ${damaged.id} could not be presented.`,
      expect.any(TypeError),
    )
  })

  describe('while a reading or the questions are on screen (review of #164)', () => {
    const vitals = session().vitals
    const startReading = async (capture: () => Promise<unknown>): Promise<void> => {
      Object.assign(window.kinvue, { capture: vi.fn(capture) })
      listSessions.mockResolvedValue(three())
      render(<App />)
      fireEvent.click(await screen.findByRole('button', { name: 'Take a reading' }))
    }

    it('stops the camera when the capture screen cannot be drawn', async () => {
      drawControl.captureThrows = true
      // A capture that would run to its ceiling if nothing stopped it.
      await startReading(() => new Promise(() => undefined))

      expect(
        await screen.findByText(/^The camera screen could not be shown, so the camera was stopped/),
      ).toBeTruthy()
      expect(window.kinvue.cancelCapture).toHaveBeenCalled()
      expect(screen.getByRole('button', { name: 'Take a reading' })).toBeTruthy()
      expect(screen.queryByText(/^Kinvue could not show this screen/)).toBeNull()
    })

    it('keeps the reading when the questions cannot be drawn', async () => {
      drawControl.questionsThrow = true
      await startReading(() => Promise.resolve({ captureId: 'c-1', vitals }))

      expect(
        await screen.findByText(/^The questions could not be shown\. The reading is kept below/),
      ).toBeTruthy()
      // Back on the dashboard, with the reading still offered for answering.
      expect(screen.getByRole('button', { name: 'Answer the questions anyway' })).toBeTruthy()
      expect(screen.queryByText(/^Kinvue could not show this screen/)).toBeNull()
    })
  })

  it('tries a failed section again when what it is drawn from changes', () => {
    const Draw = ({ ok }: { ok: boolean }): React.JSX.Element => {
      if (!ok) throw new Error('bad data')
      return <p>drawn</p>
    }
    const at = (key: number, ok: boolean): React.JSX.Element => (
      <SectionBoundary fallback="could not be shown" className="" resetKey={key}>
        <Draw ok={ok} />
      </SectionBoundary>
    )
    const { rerender } = render(at(1, false))
    expect(screen.getByText('could not be shown')).toBeTruthy()
    // The same data again: not retried, even though it would draw now.
    rerender(at(1, true))
    expect(screen.getByText('could not be shown')).toBeTruthy()
    // New data: tried again.
    rerender(at(2, true))
    expect(screen.getByText('drawn')).toBeTruthy()
  })

  it('does not retry data that arrived with its new key and threw (review of #164)', () => {
    // The common case: a reload brings the new key and the record that breaks
    // the section in one commit. Comparing against the previous props saw a
    // key change, reset, and drew the same data a second time.
    const Draw = ({ ok }: { ok: boolean }): React.JSX.Element => {
      if (!ok) throw new Error('bad data')
      return <p>drawn</p>
    }
    const at = (key: number, ok: boolean): React.JSX.Element => (
      <SectionBoundary fallback="could not be shown" className="" resetKey={key}>
        <Draw ok={ok} />
      </SectionBoundary>
    )
    const { rerender } = render(at(1, true))
    rerender(at(2, false))
    expect(screen.getByText('could not be shown')).toBeTruthy()
    const logged = vi
      .mocked(console.error)
      .mock.calls.filter(([first]) => first === 'A dashboard section could not be drawn.')
    expect(logged.length).toBe(1)
  })
})

describe('the cared-for person’s path through the dashboard (KV-20)', () => {
  const sessions = (): SessionRecord[] =>
    history(3).map((r) => ({ ...r, personId: DEMO_PERSON_ID }))
  const nothingMeasured = {
    captureId: 'c-1',
    vitals: { pulseRateBpm: null, breathingRateBrpm: null, hrvRmssdMs: null },
  }
  const startReading = async (capture: () => Promise<unknown>): Promise<void> => {
    Object.assign(window.kinvue, { capture: vi.fn(capture) })
    listSessions.mockResolvedValue(sessions())
    render(<App />)
    fireEvent.click(await screen.findByRole('button', { name: 'Take a reading' }))
  }
  const heading = (): HTMLElement =>
    screen.getByRole('heading', { level: 1, name: `${DEMO_PERSON_NAME}’s check-ins` })

  describe('a reading that is waiting for its answers (review of #349)', () => {
    const at = '2026-09-15T09:00:00.000Z'
    const good = {
      captureId: 'c-1',
      capturedAt: at,
      vitals: { pulseRateBpm: 71, breathingRateBrpm: 14, hrvRmssdMs: 40 },
    }
    afterEach(() => vi.useRealTimers())
    /** A good reading, on the dashboard: the questions could not be drawn. */
    const waiting = async (): Promise<void> => {
      drawControl.questionsThrow = true
      await startReading(() => Promise.resolve(good))
      await screen.findByRole('heading', { name: 'Reading taken' })
    }

    it('says once it is too old to use, while there is still a choice', async () => {
      vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'], now: new Date(at) })
      await waiting()
      act(() => void vi.advanceTimersByTime(PENDING_CAPTURE_TTL_MS))
      expect(screen.getByText(/pulse 71 bpm/)).toBeDefined()
      act(() => void vi.advanceTimersByTime(20_000))
      expect(screen.getByRole('heading', { name: 'That reading is too old to use now' })).toBeDefined()
      expect(screen.getByText(/more than 15 minutes ago/)).toBeDefined()
      // Not kept, so not shown.
      expect(screen.queryByText(/pulse 71 bpm/)).toBeNull()
      expect(screen.getByRole('button', { name: 'Take a new reading' })).toBeDefined()
      drawControl.questionsThrow = false
      fireEvent.click(screen.getByRole('button', { name: 'Answer the questions without it' }))
      await screen.findByRole('button', { name: 'Finish the questions' })
    })

    it('says nothing of the sort of a capture that measured nothing', async () => {
      vi.useFakeTimers({ toFake: ['Date'], now: Date.parse(at) + PENDING_CAPTURE_TTL_MS * 2 })
      await startReading(() => Promise.resolve({ ...nothingMeasured, capturedAt: at }))
      await screen.findByRole('heading', { name: 'Nothing was measured' })
      expect(screen.getByRole('button', { name: 'Try the camera again' })).toBeDefined()
      expect(screen.queryByText(/too old/)).toBeNull()
    })

    it('is still there after a retake that failed, and gone after one that did not', async () => {
      vi.useFakeTimers({ toFake: ['Date'], now: new Date(at) })
      await waiting()
      const retake = async (capture: () => Promise<unknown>): Promise<void> => {
        Object.assign(window.kinvue, { capture: vi.fn(capture) })
        fireEvent.click(screen.getByRole('button', { name: 'Try the camera again' }))
      }
      await retake(() => Promise.reject(new Error('kinvue/no-connection: offline.')))
      fireEvent.click(await screen.findByRole('button', { name: 'Go back' }))
      expect(screen.getByText(/pulse 71 bpm/)).toBeDefined()

      await retake(() => Promise.resolve(nothingMeasured))
      await screen.findByRole('heading', { name: 'Nothing was measured' })
      expect(screen.queryByText(/pulse 71 bpm/)).toBeNull()
    })
  })

  it('starts at a Take a reading sized for them, not for the caregiver’s desk', async () => {
    listSessions.mockResolvedValue(sessions())
    render(<App />)
    const take = await screen.findByRole('button', { name: 'Take a reading' })
    expect(take.className).toMatch(/\bmin-h-12\b/)
    expect(take.className).toMatch(/\btext-lg\b/)
  })

  it('puts focus on the dashboard heading when they come back from the camera', async () => {
    await startReading(() => new Promise(() => undefined))
    fireEvent.click(await screen.findByRole('button', { name: 'Go back' }))
    expect(document.activeElement).toBe(heading())
  })

  it('puts focus on the card instead when a reading is waiting, sized as the path is', async () => {
    // Settled once the camera screen is up, as a real one is half a minute
    // later: settled at once, the dashboard would never have been left.
    let settle: (result: typeof nothingMeasured) => void = () => undefined
    await startReading(() => new Promise((resolve) => (settle = resolve)))
    await screen.findByText('in front of the camera')
    await act(async () => settle(nothingMeasured))

    const card = await screen.findByRole('heading', { name: 'Nothing was measured' })
    expect(document.activeElement).toBe(card)
    // The whole card, text and buttons, held to the path's sizes like the
    // capture and the questions (review of #196).
    const box = card.parentElement
    if (box === null) throw new Error('the card heading has no card')
    expectPersonSized(box)
    expect(box.querySelectorAll('button')).toHaveLength(2)
  })

  it('follows Take a reading to the setup screen and back, when the camera is off (review of #196)', async () => {
    listSessions.mockResolvedValue(sessions())
    render(<App />)
    const take = await screen.findByRole('button', { name: 'Take a reading' })
    // Turned off since: Take a reading opens the setup screen, not the camera.
    cameraAccess.mockResolvedValue('off-for-apps')
    take.focus()
    fireEvent.click(take)

    const setup = await screen.findByRole('heading', { name: SETUP_HEADING })
    expect(document.activeElement).toBe(setup)

    fireEvent.click(screen.getByRole('button', { name: 'Go to the check-ins' }))
    expect(document.activeElement).toBe(heading())
  })

  it('puts the key field one Tab from the heading when only a key is missing (review of #202)', async () => {
    listSessions.mockResolvedValue(sessions())
    apiKeyStatus.mockResolvedValue('none')
    render(<App />)
    await screen.findByRole('heading', { name: SETUP_HEADING })
    // Tab order is document order here: nothing on the screen sets tabIndex above 0.
    const first = document.querySelector('main')?.querySelector('input, button, a[href]')
    expect(first).toBe(screen.getByLabelText('Key'))
  })

  // The camera button and the key field each took autoFocus, and raced the
  // heading for it: which won depended on when the test looked. Each case its
  // own test, so one's calls still in flight settle before the next renders
  // (review of #202), and every key status that opens the screen, `locked`
  // drawing another control from `none` and `lost`.
  it.each<[CameraAccess, KeyStatus]>([
    ['off-for-apps', 'saved'],
    ['allowed', 'none'],
    ['allowed', 'lost'],
    ['allowed', 'locked'],
    ['off-for-apps', 'none'],
  ])('opens the setup screen at its heading and nothing before it: camera %s, key %s', async (access, key) => {
    listSessions.mockResolvedValue(sessions())
    cameraAccess.mockResolvedValue(access)
    apiKeyStatus.mockResolvedValue(key)
    // Every focus, not only where it ends: the heading's layout effect runs
    // after a control's autoFocus and wins either way, so where focus ends
    // could not tell that a control was focused first (review of #202).
    const focused = vi.spyOn(HTMLElement.prototype, 'focus')
    render(<App />)
    const setup = await screen.findByRole('heading', { name: SETUP_HEADING })
    expect(document.activeElement).toBe(setup)
    expect(focused.mock.contexts).toEqual([setup])
  })

  it('opens the setup screen at its heading and nothing before it when only a name is needed (KV-18)', async () => {
    listPeople.mockResolvedValue({ people: [{ id: DEMO_PERSON_ID, name: null }], demo: false, checkedIn: true })
    listSessions.mockResolvedValue(sessions())
    // The name field took autoFocus where it was all the screen asked for.
    const focused = vi.spyOn(HTMLElement.prototype, 'focus')
    render(<App />)
    const setup = await screen.findByRole('heading', { name: SETUP_HEADING })
    expect(screen.getByLabelText('Name')).toBeTruthy()
    expect(document.activeElement).toBe(setup)
    expect(focused.mock.contexts).toEqual([setup])
  })

  it('says aloud the notice it returns them to, from a region there before it (review of #196)', async () => {
    drawControl.captureThrows = true
    Object.assign(window.kinvue, { capture: vi.fn(() => new Promise(() => undefined)) })
    listSessions.mockResolvedValue(sessions())
    render(<App />)
    // Before anything is said: the region is there, empty.
    const region = (await screen.findAllByRole('status')).find((r) => r.textContent === '')
    expect(region).toBeDefined()

    fireEvent.click(screen.getByRole('button', { name: 'Take a reading' }))
    await vi.waitFor(() =>
      expect(screen.getByRole('status').textContent).toMatch(/^The camera screen could not be shown/),
    )
    expect(document.activeElement).toBe(heading())
  })

  it('announces a dashboard error as an alert, and only its sentence', async () => {
    listSessions.mockRejectedValue(new Error('disk on fire'))
    render(<App />)
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe('The check-ins could not be shown.')
  })

  it('leaves focus alone on a dashboard nobody left', async () => {
    listSessions.mockResolvedValue(sessions())
    render(<App />)
    await screen.findByRole('button', { name: 'Take a reading' })
    expect(document.activeElement).toBe(document.body)
  })
})

describe('exporting, restoring and deleting at the device (KV-21)', () => {
  const days = (): SessionRecord[] => history(3).map((r) => ({ ...r, personId: DEMO_PERSON_ID }))

  it('shows when the last export was made, and what the file is', async () => {
    listSessions.mockResolvedValue(days())
    render(<App />)
    expect(await screen.findByText('Last exported: never.')).toBeTruthy()
    expect(document.body.textContent).toMatch(
      /Without a passphrase, the file holds every check-in, pain notes included, unprotected/,
    )
  })

  it('blames nothing on demo days when there are none (review of #185)', async () => {
    listSessions.mockResolvedValue([])
    render(<App />)
    expect(await screen.findByText('Nothing to export yet.')).toBeTruthy()
    expect(screen.queryByText(/demo days are not exported/)).toBeNull()
  })

  it('keeps one region for what the panel says, there before it says anything', async () => {
    listSessions.mockResolvedValue(days())
    render(<App />)
    await screen.findByText('Last exported: never.')
    const region = document.querySelector('section [aria-live="polite"]')
    expect(region?.textContent).toBe('')
  })

  it('offers no export when there is nothing real to export', async () => {
    listSessions.mockResolvedValue(days().map((r) => ({ ...r, seeded: true as const })))
    render(<App />)
    expect(await screen.findByText(/demo days are not exported/)).toBeTruthy()
    expect((screen.getByText(/Export history/) as HTMLButtonElement).disabled).toBe(true)
  })

  it('exports, says how many, and updates the line', async () => {
    listSessions.mockResolvedValue(days())
    exportHistory.mockResolvedValue({ count: 3, protected: false })
    render(<App />)
    await screen.findByText('Last exported: never.')
    lastExported.mockResolvedValue('2026-10-05T10:00:00.000Z')
    fireEvent.click(screen.getByText(/Export history/))
    fireEvent.click(screen.getByText(/Export without one/))
    expect(await screen.findByText('Exported 3 check-ins, without a passphrase.')).toBeTruthy()
    expect(exportHistory).toHaveBeenCalledWith(DEMO_PERSON_ID, undefined)
    expect(await screen.findByText(/Last exported .* \(0 check-ins since\)\./)).toBeTruthy()
  })

  it('restores, reloads the list, and says what it did, or why it did not', async () => {
    listSessions.mockResolvedValue(days())
    render(<App />)
    await screen.findByText('Last exported: never.')
    restoreHistory.mockResolvedValueOnce({
      ok: true,
      outcome: { restored: 0, alreadyHere: 0, stayDeleted: 2, deletedAt: [], deletedThere: 0 },
      into: { personId: DEMO_PERSON_ID, added: null },
    })
    const loads = listSessions.mock.calls.length
    fireEvent.click(screen.getByText(/Restore from an export/))
    expect(
      await screen.findByText(
        'None restored: all 2 check-ins in this file were deleted on this device, and stay ' +
          'deleted.',
      ),
    ).toBeTruthy()
    expect(listSessions.mock.calls.length).toBe(loads + 1)

    restoreHistory.mockResolvedValueOnce({
      ok: false,
      refusal: { kind: 'newer', of: 'export', version: 2 },
    })
    fireEvent.click(screen.getByText(/Restore from an export/))
    expect(await screen.findByText(/made by a newer version of Kinvue/)).toBeTruthy()
  })

  it('confirms one card’s deletion under it, with the safe choice focused', async () => {
    const records = days()
    listSessions.mockResolvedValue(records)
    removeCheckIns.mockResolvedValue(1)
    render(<App />)
    const [first] = await screen.findAllByText(/Delete this check-in/)
    fireEvent.click(first!)
    expect(screen.getByText('This cannot be undone, not even by restoring an export.')).toBeTruthy()
    expect(screen.getByText(/may note that they would read differently now/)).toBeTruthy()
    expect(
      screen.getByText('An export is a copy to keep: restoring it will not bring these back.'),
    ).toBeTruthy()
    expect(document.activeElement?.textContent).toBe('Keep them')

    fireEvent.click(screen.getByText('Keep them'))
    expect(screen.queryByText(/not even by restoring an export/)).toBeNull()
    expect(removeCheckIns).not.toHaveBeenCalled()

    fireEvent.click((await screen.findAllByText(/Delete this check-in/))[0]!)
    await pressDelete()
    expect(await screen.findByText('Deleted 1 check-in.')).toBeTruthy()
    // Newest first on screen, so the first card is the latest check-in.
    expect(removeCheckIns).toHaveBeenCalledWith(DEMO_PERSON_ID, {
      kind: 'one',
      id: records.at(-1)!.id,
    })
  })

  it('says what "Export first" did, beside the Delete, and updates the panel (#185)', async () => {
    listSessions.mockResolvedValue(days())
    exportHistory.mockResolvedValue({ count: 3, protected: false })
    render(<App />)
    await screen.findByText('Last exported: never.')
    fireEvent.click((await screen.findAllByText(/Delete this check-in/))[0]!)
    lastExported.mockResolvedValue('2026-10-05T10:00:00.000Z')
    fireEvent.click(screen.getByText('Export first'))
    fireEvent.click(screen.getByText(/Export without one/))
    const said = await screen.findByText('Exported 3 check-ins, without a passphrase.')
    expect(said.closest('[role="group"]')).not.toBeNull()
    expect(await screen.findByText(/Last exported .* \(0 check-ins since\)\./)).toBeTruthy()
    expect(screen.queryByText('Last exported: never.')).toBeNull()
  })

  it('previews a deletion before a date, from midnight on this device', async () => {
    listSessions.mockResolvedValue(days())
    removeCheckIns.mockResolvedValue(2)
    render(<App />)
    await screen.findByText('Last exported: never.')
    fireEvent.change(screen.getByLabelText('Delete check-ins taken before'), {
      target: { value: '2026-09-03' },
    })
    fireEvent.click(screen.getByText('Review'))
    expect(await screen.findByText(/^Delete 2 check-ins, the last taken/)).toBeTruthy()
    await pressDelete()
    expect(await screen.findByText('Deleted 2 check-ins.')).toBeTruthy()
    expect(removeCheckIns).toHaveBeenCalledWith(DEMO_PERSON_ID, {
      kind: 'before',
      before: new Date('2026-09-03T00:00:00').toISOString(),
    })
  })

  it('says so when nothing was taken before the date, and opens no confirm', async () => {
    listSessions.mockResolvedValue(days())
    render(<App />)
    await screen.findByText('Last exported: never.')
    fireEvent.change(screen.getByLabelText('Delete check-ins taken before'), {
      target: { value: '2020-01-01' },
    })
    fireEvent.click(screen.getByText('Review'))
    expect(await screen.findByText('No check-ins were taken before that date.')).toBeTruthy()
    expect(screen.queryByText('Delete')).toBeNull()
  })

  it('says what is kept of a whole history before it is deleted', async () => {
    listSessions.mockResolvedValue(days())
    removeCheckIns.mockResolvedValue(3)
    render(<App />)
    fireEvent.click(await screen.findByText('Delete all of Margaret’s check-ins…'))
    expect(screen.getByText(/stays on this computer, so that an export made earlier/)).toBeTruthy()
    await pressDelete()
    expect(await screen.findByText('Deleted 3 check-ins.')).toBeTruthy()
    expect(removeCheckIns).toHaveBeenCalledWith(DEMO_PERSON_ID, { kind: 'all' })
  })

  it('leaves a sentence, and the cards, when the panel cannot be drawn (KV-163)', async () => {
    drawControl.historyThrows = true
    listSessions.mockResolvedValue(days())
    render(<App />)
    expect(
      await screen.findByText(/Exporting, restoring and deleting could not be shown here/),
    ).toBeTruthy()
    expect(screen.getAllByText(/Delete this check-in/)).toHaveLength(3)
  })

  it('promises no note of demo days, which leave none (review of #185)', async () => {
    // The demo's days, as the store lists them: under the demo's own id, which
    // is a person of its own (KV-18), shown when chosen at the top.
    listPeople.mockResolvedValue({
      people: [{ id: DEMO_PERSON_ID, name: DEMO_PERSON_NAME }],
      demo: true, checkedIn: true,
    })
    listSessions.mockImplementation((id: string) =>
      Promise.resolve(
        id === THE_DEMO
          ? days().map((r) => ({ ...r, seeded: true as const, personId: THE_DEMO }))
          : [],
      ),
    )
    render(<App />)
    fireEvent.click(await screen.findByRole('button', { name: 'The demo' }))
    fireEvent.click(await screen.findByText('Delete all the demo’s days…'))
    expect(screen.queryByText(/stays on this computer/)).toBeNull()
    expect(screen.getByText('These are demo days, so nothing is kept of them.')).toBeTruthy()
  })

  it('says a deletion that failed did nothing, the way any other failure is said', async () => {
    listSessions.mockResolvedValue(days())
    removeCheckIns.mockRejectedValue(fromMain(new Error('EBUSY'), 'history:remove'))
    render(<App />)
    fireEvent.click(await screen.findByText('Delete all of Margaret’s check-ins…'))
    await pressDelete()
    expect(
      await screen.findByText('The check-ins could not be deleted. Nothing has been changed.'),
    ).toBeTruthy()
  })

  describe('a deletion that landed, with the reload after it failing (KV-235)', () => {
    // The reload fails the way the store says it: another program holding the
    // file. That sentence is the store's own and ends "Nothing has been
    // changed", which is true of the read and false of the deletion before it.
    const heldAfterDeleting = (): void => {
      listSessions.mockRejectedValue(
        fromMain(new UnreachableStoreError(PATH, 'EBUSY', new Error('busy')), 'sessions:list'),
      )
    }
    /** The alert says what was deleted and why the list is stale; nothing says it twice. */
    const saidOnce = async (deleted: string): Promise<void> => {
      const alert = await screen.findByRole('alert')
      expect(alert.textContent).toBe(`${deleted} The list could not be reloaded. ${HELD}`)
      expect(timesSaid(deleted)).toBe(1)
      expect(document.body.textContent).not.toMatch(/Nothing has been changed/)
      expect(document.body.textContent).not.toMatch(/could not be deleted/)
      // The deletion was asked for, once, and its step has closed.
      expect(removeCheckIns).toHaveBeenCalledTimes(1)
      expect(screen.queryByText('Keep them')).toBeNull()
    }

    it('says one card was deleted', async () => {
      listSessions.mockResolvedValue(days())
      removeCheckIns.mockResolvedValue(1)
      render(<App />)
      fireEvent.click((await screen.findAllByText(/Delete this check-in/))[0]!)
      heldAfterDeleting()
      await pressDelete()
      await saidOnce('Deleted 1 check-in.')
    })

    it('offers the reload again, and says what was deleted once the list is current', async () => {
      const records = days()
      listSessions.mockResolvedValue(records)
      removeCheckIns.mockResolvedValue(1)
      render(<App />)
      fireEvent.click((await screen.findAllByText(/Delete this check-in/))[0]!)
      heldAfterDeleting()
      await pressDelete()
      await screen.findByRole('alert')
      // The cards are from before the deletion: all three still drawn.
      expect(screen.getAllByText(/Delete this check-in/)).toHaveLength(3)

      // Still held: the same sentence, not the store's.
      fireEvent.click(screen.getByRole('button', { name: 'Reload the list' }))
      await vi.waitFor(() => expect(listSessions).toHaveBeenCalledTimes(3))
      await saidOnce('Deleted 1 check-in.')

      listSessions.mockResolvedValue(records.slice(0, 2))
      fireEvent.click(screen.getByRole('button', { name: 'Reload the list' }))
      await vi.waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
      expect(await screen.findByText('Deleted 1 check-in.')).toBeTruthy()
      expect(screen.getAllByText(/Delete this check-in/)).toHaveLength(2)
      expect(screen.queryByRole('button', { name: 'Reload the list' })).toBeNull()
    })

    it('says the history could not be read, above the way out it offers', async () => {
      listSessions.mockResolvedValue(days())
      removeCheckIns.mockResolvedValue(1)
      render(<App />)
      fireEvent.click((await screen.findAllByText(/Delete this check-in/))[0]!)
      listSessions.mockRejectedValue(
        fromMain(new UnreadableStoreError(PATH, 'it is not valid JSON'), 'sessions:list'),
      )
      await pressDelete()
      expect((await screen.findByRole('alert')).textContent).toBe(
        'Deleted 1 check-in. The list could not be reloaded. ' +
          'The saved check-in history could not be read.',
      )
      // Which failure it is still decides the way out.
      expect(screen.getByRole('button', { name: 'Start a new history' })).toBeTruthy()
      expect(document.body.textContent).not.toMatch(/Nothing has been changed/)
    })

    it('drops an earlier notice, so it is not read as part of the alert', async () => {
      const records = days()
      listSessions.mockResolvedValue(records)
      removeCheckIns.mockResolvedValue(1)
      render(<App />)
      fireEvent.click((await screen.findAllByText(/Delete this check-in/))[0]!)
      listSessions.mockResolvedValue(records.slice(0, 2))
      await pressDelete()
      expect(await screen.findByText('Deleted 1 check-in.')).toBeTruthy()

      fireEvent.click((await screen.findAllByText(/Delete this check-in/))[0]!)
      heldAfterDeleting()
      await pressDelete()
      await screen.findByRole('alert')
      expect(timesSaid('Deleted 1 check-in.')).toBe(1)
    })

    it('never says "Deleted 0 check-ins" for a card that had already gone', async () => {
      listSessions.mockResolvedValue(days())
      removeCheckIns.mockResolvedValue(0)
      render(<App />)
      fireEvent.click((await screen.findAllByText(/Delete this check-in/))[0]!)
      await pressDelete()
      expect(
        await screen.findByText('Nothing was deleted: what was chosen had already been deleted.'),
      ).toBeTruthy()
    })

    it('says the check-ins before a date were deleted', async () => {
      listSessions.mockResolvedValue(days())
      removeCheckIns.mockResolvedValue(2)
      render(<App />)
      await screen.findByText('Last exported: never.')
      fireEvent.change(screen.getByLabelText('Delete check-ins taken before'), {
        target: { value: '2026-09-03' },
      })
      fireEvent.click(screen.getByText('Review'))
      await screen.findByText(/^Delete 2 check-ins, the last taken/)
      heldAfterDeleting()
      await pressDelete()
      await saidOnce('Deleted 2 check-ins.')
    })

    it('says a whole history was deleted', async () => {
      listSessions.mockResolvedValue(days())
      removeCheckIns.mockResolvedValue(3)
      render(<App />)
      fireEvent.click(await screen.findByText('Delete all of Margaret’s check-ins…'))
      heldAfterDeleting()
      await pressDelete()
      await saidOnce('Deleted 3 check-ins.')
    })
  })
})

describe('whose history the panel is: one person’s, never the household’s (KV-209)', () => {
  const ANN = { id: 'p-ann', name: 'Ann' }
  const BILL = { id: 'p-bill', name: 'Bill' }
  const theirs = (personId: string): SessionRecord[] =>
    history(3).map((r) => ({ ...r, id: `${personId}-${r.id}`, personId }))

  it('names the person shown, and the next one when the switcher moves', async () => {
    listPeople.mockResolvedValue({ people: [ANN, BILL], demo: false, checkedIn: true })
    listSessions.mockImplementation((id: string) => Promise.resolve(theirs(id)))
    render(<App />)
    expect(await screen.findByRole('region', { name: 'Ann’s history' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Bill' }))
    expect(await screen.findByRole('region', { name: 'Bill’s history' })).toBeTruthy()
    expect(screen.queryByRole('region', { name: 'Ann’s history' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Delete all of Bill’s check-ins…' }))
    expect(
      screen.getByRole('group', { name: /^Delete all of Bill’s check-ins, the last taken / }),
    ).toBeTruthy()
    await pressDelete()
    await vi.waitFor(() => expect(removeCheckIns).toHaveBeenCalledWith(BILL.id, { kind: 'all' }))
  })

  it('calls someone not yet named this person, as the dashboard does', async () => {
    listPeople.mockResolvedValue({ people: [{ ...ANN, name: null }], demo: false, checkedIn: true })
    listSessions.mockResolvedValue(theirs(ANN.id))
    render(<App />)
    // Past the setup screen, which asks for the name first.
    fireEvent.click(await screen.findByText('Go to the check-ins'))
    expect(await screen.findByRole('region', { name: 'This person’s history' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Delete all of this person’s check-ins…' }))
    expect(
      screen.getByRole('group', { name: /^Delete all of this person’s check-ins, the last / }),
    ).toBeTruthy()
  })

  it('says the demo’s are its days, not a person’s', async () => {
    listPeople.mockResolvedValue({ people: [ANN], demo: true, checkedIn: true })
    listSessions.mockImplementation((id: string) =>
      Promise.resolve(
        id === THE_DEMO
          ? history(3).map((r) => ({ ...r, seeded: true as const, personId: THE_DEMO }))
          : theirs(id),
      ),
    )
    render(<App />)
    fireEvent.click(await screen.findByRole('button', { name: 'The demo' }))
    expect(await screen.findByRole('region', { name: 'The demo’s days' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Delete all the demo’s days…' }))
    expect(
      screen.getByRole('group', { name: /^Delete all the demo’s days, the last taken / }),
    ).toBeTruthy()
  })
})

describe('the demo seeded again (KV-113)', () => {
  const ANN = { id: 'p-ann', name: 'Ann' }
  /** The demo's days as the store lists them: seeded, under its own id (KV-18). */
  const demoDays = (count: number, firstDay: number): SessionRecord[] =>
    Array.from({ length: count }, (_, i) => ({
      ...session({
        id: `seed-${i}`,
        capturedAt: `2026-09-${String(firstDay + i).padStart(2, '0')}T09:00:00.000Z`,
        seeded: true,
      }),
      personId: THE_DEMO,
    }))
  /** Ann, with check-ins of her own, and the demo holding whatever `demo()` says now. */
  const listed = (demo: () => SessionRecord[]): void => {
    listPeople.mockResolvedValue({ people: [ANN], demo: true, checkedIn: true })
    listSessions.mockImplementation((id: string) =>
      Promise.resolve(
        id === THE_DEMO ? demo() : history(3).map((r) => ({ ...r, id: `${id}-${r.id}`, personId: id })),
      ),
    )
  }

  it('puts a fresh fortnight in place of the demo’s days, and says so', async () => {
    let demo = demoDays(4, 1)
    listed(() => demo)
    reseedDemo.mockImplementation(() => {
      demo = demoDays(12, 10)
      return Promise.resolve(12)
    })
    render(<App />)
    fireEvent.click(await screen.findByRole('button', { name: 'The demo' }))
    await vi.waitFor(() => expect(screen.getAllByText(/Delete this check-in/)).toHaveLength(4))
    fireEvent.click(screen.getByRole('button', { name: 'Seed the demo again' }))
    expect(
      await screen.findByText('The demo history was seeded again: 12 days, ending yesterday.'),
    ).toBeTruthy()
    expect(reseedDemo).toHaveBeenCalledTimes(1)
    expect(screen.getAllByText(/Delete this check-in/)).toHaveLength(12)
    // Still the demo shown, its new days with it.
    expect(screen.getByRole('region', { name: 'The demo’s days' })).toBeTruthy()
  })

  it('closes a card’s open deletion once another day has its id (review of #264)', async () => {
    // `seedDemoHistory` always uses the same ids, so after a reseed the id a confirmation
    // was opened on is another day's, with other readings. Left open, it would delete
    // a day the caregiver never chose.
    let demo = demoDays(4, 1)
    listed(() => demo)
    reseedDemo.mockImplementation(() => {
      demo = demoDays(12, 10)
      return Promise.resolve(12)
    })
    render(<App />)
    fireEvent.click(await screen.findByRole('button', { name: 'The demo' }))
    await vi.waitFor(() => expect(screen.getAllByText(/Delete this check-in/)).toHaveLength(4))
    fireEvent.click(screen.getAllByText(/Delete this check-in/)[0]!)
    expect(screen.getByText('Delete this check-in?')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Seed the demo again' }))
    await screen.findByText(/The demo history was seeded again/)
    expect(screen.queryByText('Delete this check-in?')).toBeNull()
    expect(screen.getAllByText(/Delete this check-in/)).toHaveLength(12)
  })

  it('keeps a card’s open deletion open while its day is unchanged', async () => {
    // A reseed on the same day draws the very same days (one seed, one date), and any
    // reload hands back new objects: the same check-in under the id keeps the
    // confirmation where it was opened.
    const demo = demoDays(4, 1)
    listed(() => demo)
    render(<App />)
    fireEvent.click(await screen.findByRole('button', { name: 'The demo' }))
    await vi.waitFor(() => expect(screen.getAllByText(/Delete this check-in/)).toHaveLength(4))
    fireEvent.click(screen.getAllByText(/Delete this check-in/)[0]!)
    listSessions.mockImplementation((id: string) =>
      Promise.resolve(id === THE_DEMO ? demo.map((r) => ({ ...r })) : []),
    )
    reseedDemo.mockResolvedValue(4)
    fireEvent.click(screen.getByRole('button', { name: 'Seed the demo again' }))
    await screen.findByText(/The demo history was seeded again/)
    expect(screen.getByText('Delete this check-in?')).toBeTruthy()
  })

  it('says which days it replaces before it is pressed, apart from the deletions (review of #264)', async () => {
    // It does not ask, so the sentence beside it is the asking: which days go, and
    // that nobody's own check-ins do. Up with the heading, not among the deletions
    // that do ask first.
    listed(() => demoDays(4, 1))
    render(<App />)
    fireEvent.click(await screen.findByRole('button', { name: 'The demo' }))
    const button = await screen.findByRole('button', { name: 'Seed the demo again' })
    const first = deviceDay('2026-09-01T09:00:00.000Z')
    const last = deviceDay('2026-09-04T09:00:00.000Z')
    expect(
      screen.getByText(
        `Replaces the demo’s 4 days, from ${first} to ${last}, with seeded days drawn ` +
          'again, ending yesterday. Nobody’s own check-ins are touched.',
      ),
    ).toBeTruthy()
    const before = (other: HTMLElement): boolean =>
      (button.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
    expect(before(screen.getByRole('button', { name: 'Export history…' }))).toBe(true)
    expect(before(screen.getByRole('button', { name: 'Delete all the demo’s days…' }))).toBe(true)
    expect(reseedDemo).not.toHaveBeenCalled()
  })

  it('names one day, or one date, as that', () => {
    const [one, two, three] = demoDays(3, 1)
    expect(replacing([one!])).toBe(
      `Replaces the demo’s day on ${deviceDay(one!.capturedAt)}, with seeded days drawn ` +
        'again, ending yesterday. Nobody’s own check-ins are touched.',
    )
    const sameDay = { ...two!, capturedAt: '2026-09-01T15:00:00.000Z' }
    expect(replacing([one!, sameDay])).toMatch(
      new RegExp(`^Replaces the demo’s 2 days, on ${deviceDay(one!.capturedAt)}, with`),
    )
    // Whatever order they come in: the earliest and the latest.
    expect(replacing([three!, one!, two!])).toMatch(
      new RegExp(
        `from ${deviceDay(one!.capturedAt)} to ${deviceDay(three!.capturedAt)}, with`,
      ),
    )
  })

  it('is offered for the demo, never for a person', async () => {
    listed(() => demoDays(4, 1))
    render(<App />)
    expect(await screen.findByRole('region', { name: 'Ann’s history' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Seed the demo again' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'The demo' }))
    expect(await screen.findByRole('button', { name: 'Seed the demo again' })).toBeTruthy()
  })

  it('says a failure changed nothing, the way any other failure is said', async () => {
    listed(() => demoDays(4, 1))
    reseedDemo.mockRejectedValue(fromMain(new Error('EBUSY'), 'demo:reseed'))
    render(<App />)
    fireEvent.click(await screen.findByRole('button', { name: 'The demo' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Seed the demo again' }))
    expect(
      await screen.findByText(
        'The demo history could not be seeded again. Nothing has been changed.',
      ),
    ).toBeTruthy()
    expect(screen.getAllByText(/Delete this check-in/)).toHaveLength(4)
  })

  it('says it landed when the reload after it fails, never that nothing changed (KV-235)', async () => {
    listed(() => demoDays(4, 1))
    reseedDemo.mockImplementation(() => {
      listSessions.mockRejectedValue(
        fromMain(new UnreachableStoreError(PATH, 'EBUSY', new Error('busy')), 'sessions:list'),
      )
      return Promise.resolve(12)
    })
    render(<App />)
    fireEvent.click(await screen.findByRole('button', { name: 'The demo' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Seed the demo again' }))
    const alert = await screen.findByRole('alert')
    const done = 'The demo history was seeded again: 12 days, ending yesterday.'
    expect(alert.textContent).toBe(`${done} The list could not be reloaded. ${HELD}`)
    expect(timesSaid(done)).toBe(1)
    expect(document.body.textContent).not.toMatch(/Nothing has been changed/)
  })
})

describe('encryption at rest and protected exports (KV-175)', () => {
  const days = (): SessionRecord[] => history(3).map((r) => ({ ...r, personId: DEMO_PERSON_ID }))

  it('says whether the history here is encrypted, and what that does not cover', async () => {
    listSessions.mockResolvedValue(days())
    render(<App />)
    expect(await screen.findByText(/Kept encrypted with this computer's key/)).toBeTruthy()
    expect(document.body.textContent).toMatch(/Anyone signed in as this account can still open it/)

    cleanup()
    historyProtection.mockResolvedValue('no-key-store')
    render(<App />)
    expect(
      await screen.findByText(
        'This computer offers no key store, so the history here is not encrypted.',
      ),
    ).toBeTruthy()
  })

  it('says encryption is being set up until the file is sealed, then that it is', async () => {
    listSessions.mockResolvedValue(days())
    // Answered from the file's state, not in call order: the line is asked at
    // start, on each reload of the list, and on a timer.
    let state: 'not-yet-encrypted' | 'encrypted' = 'not-yet-encrypted'
    historyProtection.mockImplementation(async () => state)
    render(<App />)
    expect(
      await screen.findByText(/Encryption with this computer's key is being set up/),
    ).toBeTruthy()
    state = 'encrypted'
    expect(
      await screen.findByText(/Kept encrypted with this computer's key/, {}, { timeout: 5000 }),
    ).toBeTruthy()
  })

  it('asks again after "encrypted", and when the list is reloaded', async () => {
    // "Encrypted" is not final (review of #187): a new history, or a file that
    // changed, must not leave the line saying it.
    listSessions.mockResolvedValue(days())
    let state: 'not-yet-encrypted' | 'encrypted' = 'encrypted'
    historyProtection.mockImplementation(async () => state)
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      render(<App />)
      expect(await screen.findByText(/Kept encrypted with this computer's key/)).toBeTruthy()
      state = 'not-yet-encrypted'
      await vi.advanceTimersByTimeAsync(30_000)
      expect(
        await screen.findByText(/Encryption with this computer's key is being set up/),
      ).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })

  it('asks again when the list is reloaded, as after a deletion', async () => {
    listSessions.mockResolvedValue(days())
    historyProtection.mockResolvedValue('encrypted')
    removeCheckIns.mockResolvedValue(1)
    render(<App />)
    await screen.findByText(/Kept encrypted with this computer's key/)
    const asked = historyProtection.mock.calls.length
    fireEvent.click((await screen.findAllByText(/Delete this check-in/))[0]!)
    await pressDelete()
    await screen.findByText(/Deleted 1 check-in/)
    expect(historyProtection.mock.calls.length).toBeGreaterThan(asked)
  })

  it('exports with a passphrase only once it is long enough and typed the same twice', async () => {
    listSessions.mockResolvedValue(days())
    exportHistory.mockResolvedValue({ count: 3, protected: true })
    render(<App />)
    fireEvent.click(await screen.findByText(/Export history/))
    const protectedButton = (): HTMLButtonElement =>
      screen.getByText(/Export with this passphrase/) as HTMLButtonElement
    expect(protectedButton().disabled).toBe(true)

    fireEvent.change(screen.getByLabelText('Passphrase'), { target: { value: 'short' } })
    expect(screen.getByText('A passphrase needs at least 8 characters.')).toBeTruthy()
    // Eight UTF-16 units, four characters (review of #187).
    fireEvent.change(screen.getByLabelText('Passphrase'), { target: { value: '😀😀😀😀' } })
    expect(screen.getByText('A passphrase needs at least 8 characters.')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Passphrase'), { target: { value: 'blue kettle' } })
    fireEvent.change(screen.getByLabelText('The same passphrase again'), {
      target: { value: 'blue kettel' },
    })
    expect(screen.getByText('The two passphrases do not match.')).toBeTruthy()
    expect(protectedButton().disabled).toBe(true)

    fireEvent.change(screen.getByLabelText('The same passphrase again'), {
      target: { value: 'blue kettle' },
    })
    fireEvent.click(protectedButton())
    expect(
      await screen.findByText('Exported 3 check-ins, protected with the passphrase.'),
    ).toBeTruthy()
    expect(exportHistory).toHaveBeenCalledWith(DEMO_PERSON_ID, 'blue kettle')
  })

  it('asks for a passphrase, again after a wrong one, and then restores', async () => {
    listSessions.mockResolvedValue(days())
    restoreHistory.mockResolvedValue({ needsPassphrase: true })
    render(<App />)
    fireEvent.click(await screen.findByText(/Restore from an export/))
    expect(
      await screen.findByText('This export is protected. Enter its passphrase to restore it.'),
    ).toBeTruthy()

    restoreProtected.mockResolvedValueOnce({ ok: false, refusal: { kind: 'wrong-passphrase' } })
    fireEvent.change(screen.getByLabelText('Passphrase'), { target: { value: 'wrong one' } })
    fireEvent.click(screen.getByText('Open and restore'))
    expect(await screen.findByText(/That passphrase does not open this file/)).toBeTruthy()
    expect((screen.getByLabelText('Passphrase') as HTMLInputElement).value).toBe('')

    restoreProtected.mockResolvedValueOnce({
      ok: true,
      outcome: { restored: 3, alreadyHere: 0, stayDeleted: 0, deletedAt: [], deletedThere: 0 },
      into: { personId: DEMO_PERSON_ID, added: null },
    })
    fireEvent.change(screen.getByLabelText('Passphrase'), { target: { value: 'blue kettle' } })
    fireEvent.click(screen.getByText('Open and restore'))
    expect(await screen.findByText('Restored 3 check-ins.')).toBeTruthy()
    // Only the passphrase: whose the file is, it says itself once opened (KV-18).
    expect(restoreProtected).toHaveBeenLastCalledWith('blue kettle')
    expect(screen.queryByText('Open and restore')).toBeNull()
  })

  it('starts no second restore while a protected export waits for its passphrase', async () => {
    // A second restore would drop the file main holds, and leave the field
    // asking for a passphrase to nothing (review of #187).
    listSessions.mockResolvedValue(days())
    restoreHistory.mockResolvedValue({ needsPassphrase: true })
    render(<App />)
    const restoreButton = (): HTMLButtonElement =>
      screen.getByText(/Restore from an export/) as HTMLButtonElement
    fireEvent.click(await screen.findByText(/Restore from an export/))
    await screen.findByText('Open and restore')
    expect(restoreButton().disabled).toBe(true)
    fireEvent.click(screen.getAllByText('Cancel').at(-1)!)
    expect(restoreButton().disabled).toBe(false)
  })

  it('lets go of a waiting protected export when the person cancels', async () => {
    listSessions.mockResolvedValue(days())
    restoreHistory.mockResolvedValue({ needsPassphrase: true })
    render(<App />)
    fireEvent.click(await screen.findByText(/Restore from an export/))
    await screen.findByText('Open and restore')
    fireEvent.click(screen.getAllByText('Cancel').at(-1)!)
    expect(cancelRestore).toHaveBeenCalled()
    expect(screen.queryByText('Open and restore')).toBeNull()
  })

  it('offers the same choice from "Export first", before a deletion', async () => {
    listSessions.mockResolvedValue(days())
    render(<App />)
    fireEvent.click((await screen.findAllByText(/Delete this check-in/))[0]!)
    fireEvent.click(screen.getByText('Export first'))
    expect(screen.getByText('Protect this file with a passphrase?')).toBeTruthy()
  })

  it('keeps Delete off while "Export first" is unfinished, and on again after', async () => {
    // The copy is the safeguard; Delete must not cut it short (review of #187).
    listSessions.mockResolvedValue(days())
    render(<App />)
    fireEvent.click((await screen.findAllByText(/Delete this check-in/))[0]!)
    const deleteButton = (): HTMLButtonElement => screen.getByText('Delete') as HTMLButtonElement
    await waitFor(() => expect(deleteButton().disabled).toBe(false))
    fireEvent.click(screen.getByText('Export first'))
    expect(deleteButton().disabled).toBe(true)
    fireEvent.click(screen.getAllByText('Cancel').at(-1)!)
    expect(deleteButton().disabled).toBe(false)
  })

  it('shows a button that is off as off, in the history panel and the confirm screen', async () => {
    // Disabled alone looked exactly like enabled, hover included, so the guards
    // above could not be seen (found trying #187 by hand).
    listSessions.mockResolvedValue(days())
    render(<App />)
    fireEvent.click(await screen.findByText(/Export history/))
    fireEvent.click((await screen.findAllByText(/Delete this check-in/))[0]!)
    fireEvent.click(screen.getByText('Export first'))
    const panel = document.querySelector('section[aria-labelledby="history-heading"]')!
    const confirm = screen.getByText('Delete').closest('div')!.parentElement!
    const buttons = [...panel.querySelectorAll('button'), ...confirm.querySelectorAll('button')]
    expect(buttons.length).toBeGreaterThan(5)
    for (const button of buttons) {
      expect(button.className, button.textContent ?? '').toMatch(/\bdisabled:opacity-50\b/)
      expect(button.className, button.textContent ?? '').not.toMatch(/(^|\s)hover:/)
    }
    expect((screen.getByText('Delete') as HTMLButtonElement).disabled).toBe(true)
  })

  it('will not export without a passphrase once one is typed', async () => {
    listSessions.mockResolvedValue(days())
    render(<App />)
    fireEvent.click(await screen.findByText(/Export history/))
    const plainButton = (): HTMLButtonElement =>
      screen.getByText(/Export without one/) as HTMLButtonElement
    expect(plainButton().disabled).toBe(false)
    fireEvent.change(screen.getByLabelText('Passphrase'), { target: { value: 'blue kettle' } })
    expect(plainButton().disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('Passphrase'), { target: { value: '' } })
    fireEvent.change(screen.getByLabelText('The same passphrase again'), {
      target: { value: 'x' },
    })
    expect(plainButton().disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('The same passphrase again'), { target: { value: '' } })
    expect(plainButton().disabled).toBe(false)
  })
})

describe('the setup screen: the camera, before the first reading (KV-19)', () => {
  const days = (): SessionRecord[] => history(3).map((r) => ({ ...r, personId: DEMO_PERSON_ID }))

  it('shows the dashboard, not the setup screen, when the camera is allowed or unknown', async () => {
    listSessions.mockResolvedValue(days())
    for (const access of ['allowed', 'unknown'] as const) {
      cameraAccess.mockResolvedValue(access)
      render(<App />)
      expect(await screen.findByText('Take a reading')).toBeTruthy()
      expect(screen.queryByText(SETUP_HEADING)).toBeNull()
      cleanup()
    }
  })

  it('names the switch that is off, in Windows\'s own words, and where it is', async () => {
    listSessions.mockResolvedValue(days())
    const says: [CameraAccess, RegExp][] = [
      ['off-for-desktop-apps', /turn on “Let desktop apps access your camera”/],
      ['off-for-apps', /turn on “Let apps access your camera”/],
      ['off-for-this-computer', /turn on “Camera access”/],
      ['off-for-kinvue', /keep Kinvue itself away from the camera/],
    ]
    for (const [access, sentence] of says) {
      cameraAccess.mockResolvedValue(access)
      render(<App />)
      expect(await screen.findByText(SETUP_HEADING)).toBeTruthy()
      expect(screen.getByText(sentence)).toBeTruthy()
      expect(screen.queryByText('Take a reading')).toBeNull()
      cleanup()
    }
  })

  it('opens the settings, and goes once a check finds the camera allowed', async () => {
    listSessions.mockResolvedValue(days())
    cameraAccess.mockResolvedValue('off-for-desktop-apps')
    render(<App />)
    fireEvent.click(await screen.findByText('Open camera settings'))
    expect(openCameraSettings).toHaveBeenCalled()

    fireEvent.click(screen.getByText('Check again'))
    expect(await screen.findByText('The camera is still turned off.')).toBeTruthy()

    cameraAccess.mockResolvedValue('allowed')
    fireEvent.click(screen.getByText('Check again'))
    expect(await screen.findByText('Take a reading')).toBeTruthy()
  })

  it('lets the check-ins be read with the camera off, and never starts a reading that cannot run', async () => {
    listSessions.mockResolvedValue(days())
    cameraAccess.mockResolvedValue('off-for-apps')
    const capture = vi.fn(() => new Promise<never>(() => undefined))
    Object.assign(window.kinvue, { capture })
    render(<App />)
    fireEvent.click(await screen.findByText('Go to the check-ins'))
    fireEvent.click(await screen.findByText('Take a reading'))
    // Asked again, still off: back to the setup screen, and no capture.
    expect(await screen.findByText(SETUP_HEADING)).toBeTruthy()
    expect(capture).not.toHaveBeenCalled()
  })

  it('asks again before a retake too, which starts a reading as much as the first button (review of #193)', async () => {
    listSessions.mockResolvedValue(days())
    const empty = { ...session().vitals, pulseRateBpm: null, breathingRateBrpm: null, hrvRmssdMs: null }
    const capture = vi.fn(() => Promise.resolve({ captureId: 'c-1', vitals: empty }))
    Object.assign(window.kinvue, { capture })
    render(<App />)
    fireEvent.click(await screen.findByText('Take a reading'))
    expect(await screen.findByText('Nothing was measured')).toBeTruthy()
    // The switch goes off between the first reading and the retake.
    cameraAccess.mockResolvedValue('off-for-desktop-apps')
    fireEvent.click(screen.getByText('Try the camera again'))
    expect(await screen.findByText(SETUP_HEADING)).toBeTruthy()
    expect(capture).toHaveBeenCalledTimes(1)
  })

  it('draws no dashboard until Windows has answered, so it is never swapped away (review of #193)', async () => {
    listSessions.mockResolvedValue(days())
    let answer: (access: CameraAccess) => void = () => undefined
    cameraAccess.mockImplementation(() => new Promise((resolve) => (answer = resolve)))
    render(<App />)
    await vi.waitFor(() => expect(listSessions).toHaveBeenCalled())
    expect(screen.queryByText('Take a reading')).toBeNull()
    answer('off-for-desktop-apps')
    expect(await screen.findByText(SETUP_HEADING)).toBeTruthy()
  })

  it('draws the dashboard when Windows cannot be asked at all', async () => {
    listSessions.mockResolvedValue(days())
    cameraAccess.mockRejectedValue(new Error('reg.exe failed'))
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    render(<App />)
    expect(await screen.findByText('Take a reading')).toBeTruthy()
  })

  it('asks again before a reading, so a switch turned off since is caught', async () => {
    listSessions.mockResolvedValue(days())
    const capture = vi.fn(() => new Promise<never>(() => undefined))
    Object.assign(window.kinvue, { capture })
    render(<App />)
    fireEvent.click(await screen.findByText('Take a reading'))
    await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(1))
    expect(cameraAccess.mock.calls.length).toBeGreaterThanOrEqual(2)
  })
})

describe('the household key, on the setup screen and the dashboard (KV-19)', () => {
  const days = (): SessionRecord[] => history(3).map((r) => ({ ...r, personId: DEMO_PERSON_ID }))
  const KEY = 'ss-live-0123456789abcdef'

  it('asks for a key when there is none, says where to get one, and goes once kept', async () => {
    listSessions.mockResolvedValue(days())
    apiKeyStatus.mockResolvedValue('none')
    render(<App />)
    expect(await screen.findByText('The SmartSpectra key')).toBeTruthy()
    // The camera is allowed, so only the key is asked for.
    expect(screen.queryByText('Open camera settings')).toBeNull()
    fireEvent.click(screen.getByText('Get a free key'))
    expect(openKeyRegistration).toHaveBeenCalled()

    fireEvent.change(screen.getByLabelText('Key'), { target: { value: KEY } })
    fireEvent.click(screen.getByText('Save the key'))
    expect(await screen.findByText('Take a reading')).toBeTruthy()
    expect(setApiKey).toHaveBeenCalledWith(KEY)
    // Never shown back: not in the page anywhere once kept.
    expect(document.body.innerHTML).not.toContain(KEY)
    expect(screen.getByText("Saved, encrypted with this computer's key.")).toBeTruthy()
  })

  it('keeps what was typed and says why when main refuses it', async () => {
    listSessions.mockResolvedValue(days())
    apiKeyStatus.mockResolvedValue('none')
    setApiKey.mockResolvedValue({ ok: false, why: 'not-a-key', status: 'none' })
    render(<App />)
    const field = (await screen.findByLabelText('Key')) as HTMLInputElement
    fireEvent.change(field, { target: { value: 'key: oops' } })
    fireEvent.click(screen.getByText('Save the key'))
    expect(await screen.findByText(/does not look like a SmartSpectra key/)).toBeTruthy()
    expect(field.value).toBe('key: oops')
    expect(screen.queryByText('Take a reading')).toBeNull()
  })

  it('says a key held in memory will be stored encrypted in a moment', async () => {
    listSessions.mockResolvedValue(days())
    apiKeyStatus.mockResolvedValue('none')
    setApiKey.mockResolvedValue({ ok: true, status: 'held' })
    render(<App />)
    fireEvent.change(await screen.findByLabelText('Key'), { target: { value: KEY } })
    fireEvent.click(screen.getByText('Save the key'))
    expect(await screen.findByText(/stored encrypted in a moment/)).toBeTruthy()
    expect(screen.getByText('Take a reading')).toBeTruthy()
  })

  it('asks again for a key this account cannot open, and nothing while locked', async () => {
    listSessions.mockResolvedValue(days())
    apiKeyStatus.mockResolvedValue('lost')
    render(<App />)
    expect(await screen.findByText(/could not be opened with this account's key/)).toBeTruthy()
    expect(screen.getByLabelText('Key')).toBeTruthy()
    cleanup()

    apiKeyStatus.mockResolvedValue('locked')
    render(<App />)
    expect(await screen.findByText(/key store is not available just now/)).toBeTruthy()
    // A good key is never replaced unseen while the store is out of reach.
    expect(screen.queryByLabelText('Key')).toBeNull()
    fireEvent.click(screen.getByText('Go to the check-ins'))
    expect(await screen.findByText('Take a reading')).toBeTruthy()
  })

  it('asks for the camera and the key together, when both are missing', async () => {
    listSessions.mockResolvedValue(days())
    cameraAccess.mockResolvedValue('off-for-desktop-apps')
    apiKeyStatus.mockResolvedValue('none')
    render(<App />)
    expect(await screen.findByText('Open camera settings')).toBeTruthy()
    expect(screen.getByLabelText('Key')).toBeTruthy()
  })

  it('never starts a reading without a key, going back to the setup screen instead', async () => {
    listSessions.mockResolvedValue(days())
    apiKeyStatus.mockResolvedValue('none')
    const capture = vi.fn(() => new Promise<never>(() => undefined))
    Object.assign(window.kinvue, { capture })
    render(<App />)
    fireEvent.click(await screen.findByText('Go to the check-ins'))
    fireEvent.click(await screen.findByText('Take a reading'))
    expect(await screen.findByText(SETUP_HEADING)).toBeTruthy()
    expect(capture).not.toHaveBeenCalled()
  })

  it('replaces the key from the dashboard, and never for a development build', async () => {
    listSessions.mockResolvedValue(days())
    render(<App />)
    fireEvent.click(await screen.findByText('Replace the key…'))
    fireEvent.change(screen.getByLabelText('New key'), { target: { value: KEY } })
    fireEvent.click(screen.getByText('Save the key'))
    await vi.waitFor(() => expect(setApiKey).toHaveBeenCalledWith(KEY))
    expect(await screen.findByText('Replace the key…')).toBeTruthy()
    cleanup()

    apiKeyStatus.mockResolvedValue('environment')
    render(<App />)
    expect(await screen.findByText(/development build/)).toBeTruthy()
    expect(screen.queryByText('Replace the key…')).toBeNull()
  })

  it('says the key may be why after the service refuses a reading (review of #192)', async () => {
    listSessions.mockResolvedValue(days())
    const capture = vi.fn(() =>
      // 6, kServerError: online, one of the codes that names the service.
      Promise.reject(new Error(`Error invoking remote method: ${failureTag('service-refused')}`)),
    )
    Object.assign(window.kinvue, { capture })
    render(<App />)
    fireEvent.click(await screen.findByText('Take a reading'))
    // The capture screen's own sentence is failure-screens.test.tsx's; here,
    // what the dashboard says once the person goes back from it.
    fireEvent.click(await screen.findByRole('button', { name: 'Go back' }))
    expect(await screen.findByText(/The last reading was not accepted by the service/)).toBeTruthy()
  })
})

describe('the key, after review of #195', () => {
  const days = (): SessionRecord[] => history(3).map((r) => ({ ...r, personId: DEMO_PERSON_ID }))
  const KEY = 'ss-live-0123456789abcdef'

  it('claims nothing when the key cannot be asked about: no setup, no dev build', async () => {
    listSessions.mockResolvedValue(days())
    apiKeyStatus.mockRejectedValue(new Error('ipc failed'))
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    render(<App />)
    expect(await screen.findByText('Take a reading')).toBeTruthy()
    expect(screen.getByText('Where the key stands could not be read just now.')).toBeTruthy()
    expect(screen.queryByText(/development build/)).toBeNull()
    expect(screen.getByText('Replace the key…')).toBeTruthy()
  })

  it('stops saying the key may be why once a reading is accepted', async () => {
    listSessions.mockResolvedValue(days())
    const capture = vi
      .fn()
      .mockRejectedValueOnce(new Error(`${failureTag('service-refused')}: 6`))
      .mockResolvedValueOnce({
        captureId: 'c-2',
        vitals: {
          ...session().vitals,
          pulseRateBpm: null,
          breathingRateBrpm: null,
          hrvRmssdMs: null,
        },
      })
    Object.assign(window.kinvue, { capture })
    render(<App />)
    fireEvent.click(await screen.findByText('Take a reading'))
    fireEvent.click(await screen.findByRole('button', { name: 'Go back' }))
    expect(await screen.findByText(/The last reading was not accepted/)).toBeTruthy()
    fireEvent.click(screen.getByText('Take a reading'))
    expect(await screen.findByText('Nothing was measured')).toBeTruthy()
    expect(screen.queryByText(/The last reading was not accepted/)).toBeNull()
  })

  it('says why on the dashboard in every state, with a field only where it can work', async () => {
    listSessions.mockResolvedValue(days())
    apiKeyStatus.mockResolvedValue('none')
    render(<App />)
    fireEvent.click(await screen.findByText('Go to the check-ins'))
    expect(await screen.findByText(/No key yet, so no reading can be taken/)).toBeTruthy()
    expect(screen.getByLabelText('Key')).toBeTruthy()
    cleanup()

    apiKeyStatus.mockResolvedValue('locked')
    render(<App />)
    fireEvent.click(await screen.findByText('Go to the check-ins'))
    expect(await screen.findByText(/forget the saved key and enter it again\./)).toBeTruthy()
    // Every save would be refused while locked, so there is no field.
    expect(screen.queryByLabelText('Key')).toBeNull()
    expect(screen.queryByLabelText('New key')).toBeNull()
    expect(screen.queryByText('Replace the key…')).toBeNull()
    // The way out is on the dashboard too, past the setup screen.
    expect(screen.getByText('Forget the saved key and enter it again…')).toBeTruthy()
  })

  it('forgets a locked key on a confirmed press, and then asks for it', async () => {
    listSessions.mockResolvedValue(days())
    apiKeyStatus.mockResolvedValue('locked')
    render(<App />)
    fireEvent.click(await screen.findByText('Forget the saved key and enter it again…'))
    // Keep it, first and focused: a store only locked for now opens it next start.
    fireEvent.click(screen.getByText('Keep it'))
    expect(forgetApiKey).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('Forget the saved key and enter it again…'))
    fireEvent.click(screen.getByText('Forget it'))
    expect(await screen.findByLabelText('Key')).toBeTruthy()
    expect(forgetApiKey).toHaveBeenCalledTimes(1)
  })

  it('saves on Enter, as a form does', async () => {
    listSessions.mockResolvedValue(days())
    apiKeyStatus.mockResolvedValue('none')
    render(<App />)
    const field = await screen.findByLabelText('Key')
    fireEvent.change(field, { target: { value: KEY } })
    fireEvent.submit(field.closest('form')!)
    await vi.waitFor(() => expect(setApiKey).toHaveBeenCalledWith(KEY))
    // An empty field does nothing on Enter.
    setApiKey.mockClear()
    cleanup()
    render(<App />)
    fireEvent.submit((await screen.findByLabelText('Key')).closest('form')!)
    expect(setApiKey).not.toHaveBeenCalled()
  })
})


describe('whose check-ins: the person, named, and the demo apart (KV-18)', () => {
  // Says it is the demo first, so a real Margaret's heading cannot read the same
  // but for a word in brackets (review of #200).
  const DEMO_HEADING = 'The demo: Margaret’s invented check-ins'
  const days = (): SessionRecord[] =>
    history(3).map((r) => ({ ...r, personId: DEMO_PERSON_ID }))
  const named = (id: string, name: string) => ({ ok: true as const, person: { id, name } })

  it('asks once whose a history from before KV-18 is, and names that person', async () => {
    listPeople.mockResolvedValue({ people: [{ id: DEMO_PERSON_ID, name: null }], demo: false, checkedIn: true })
    listSessions.mockResolvedValue(days())
    const renamePerson = vi.fn(() => Promise.resolve(named(DEMO_PERSON_ID, 'Ann')))
    Object.assign(window.kinvue, { renamePerson, addPerson: vi.fn() })
    render(<App />)

    expect(await screen.findByText(/taken before Kinvue asked whose they are/)).toBeTruthy()
    // Named, the list says so: the dashboard is theirs.
    listPeople.mockResolvedValue({ people: [{ id: DEMO_PERSON_ID, name: 'Ann' }], demo: false, checkedIn: true })
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Ann' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save the name' }))

    expect(
      await screen.findByRole('heading', { level: 1, name: 'Ann’s check-ins' }),
    ).toBeTruthy()
    expect(renamePerson).toHaveBeenCalledWith(DEMO_PERSON_ID, 'Ann')
    expect(window.kinvue.addPerson).not.toHaveBeenCalled()
  })

  it('heads the screen the next reading for a history, and the first only for nobody yet (review of #200)', async () => {
    listPeople.mockResolvedValue({ people: [{ id: DEMO_PERSON_ID, name: null }], demo: false, checkedIn: true })
    listSessions.mockResolvedValue(days())
    Object.assign(window.kinvue, { renamePerson: vi.fn(), addPerson: vi.fn() })
    const { unmount } = render(<App />)
    expect(await screen.findByRole('heading', { level: 1, name: 'Before the next reading' })).toBeTruthy()
    unmount()

    listPeople.mockResolvedValue({ people: [], demo: false, checkedIn: false })
    listSessions.mockResolvedValue([])
    render(<App />)
    expect(await screen.findByRole('heading', { level: 1, name: 'Before the first reading' })).toBeTruthy()
  })

  // KV-342: the card is for the day the computer that was set up is gone.
  it('offers to use a recovery card on a computer never set up', async () => {
    listPeople.mockResolvedValue({ people: [], demo: false, checkedIn: false })
    listSessions.mockResolvedValue([])
    const useRecoveryCard = vi.fn(() => Promise.resolve())
    Object.assign(window.kinvue, { addPerson: vi.fn(), renamePerson: vi.fn(), useRecoveryCard })
    render(<App />)
    await screen.findByRole('heading', { level: 1, name: 'Before the first reading' })
    screen.getByRole('heading', { level: 2, name: 'Use a recovery card' })
    fireEvent.click(screen.getByRole('button', { name: 'Use a recovery card…' }))
    await vi.waitFor(() => expect(useRecoveryCard).toHaveBeenCalledTimes(1))
  })

  it('adds the first person on a computer with nobody yet', async () => {
    listPeople.mockResolvedValue({ people: [], demo: false, checkedIn: false })
    listSessions.mockResolvedValue([])
    const addPerson = vi.fn(() => Promise.resolve(named('p-1', 'Ann')))
    Object.assign(window.kinvue, { addPerson, renamePerson: vi.fn() })
    render(<App />)

    expect(await screen.findByText(/The name of the person who will take the readings/)).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Ann' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save the name' }))
    await vi.waitFor(() => expect(addPerson).toHaveBeenCalledWith('Ann'))
  })

  it('says why a name was not taken, and keeps what was typed', async () => {
    listPeople.mockResolvedValue({ people: [{ id: DEMO_PERSON_ID, name: null }], demo: false, checkedIn: true })
    listSessions.mockResolvedValue(days())
    Object.assign(window.kinvue, {
      renamePerson: vi.fn(() => Promise.resolve({ ok: false, problem: 'invisible' })),
    })
    render(<App />)
    const field = await screen.findByLabelText('Name')
    fireEvent.change(field, { target: { value: 'An\u200Bn' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save the name' }))
    expect(await screen.findByText(/a character in it that does not show/)).toBeTruthy()
    expect((field as HTMLInputElement).value).toBe('An\u200Bn')
  })

  it('asks for the name again, not the camera, when Take a reading is pressed unnamed', async () => {
    listPeople.mockResolvedValue({ people: [{ id: DEMO_PERSON_ID, name: null }], demo: false, checkedIn: true })
    listSessions.mockResolvedValue(days())
    const capture = vi.fn(() => new Promise<never>(() => undefined))
    Object.assign(window.kinvue, { capture, renamePerson: vi.fn() })
    render(<App />)
    fireEvent.click(await screen.findByText('Go to the check-ins'))
    // Past it, the dashboard reads the check-ins under no name.
    expect(await screen.findByRole('heading', { level: 1, name: 'Check-ins' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Take a reading' }))
    expect(await screen.findByText(/taken before Kinvue asked whose they are/)).toBeTruthy()
    expect(capture).not.toHaveBeenCalled()
  })

  it('takes a reading as the person, never the demo, even with the demo on screen', async () => {
    listPeople.mockResolvedValue({
      people: [{ id: DEMO_PERSON_ID, name: DEMO_PERSON_NAME }],
      demo: true, checkedIn: true,
    })
    listSessions.mockImplementation((id: string) =>
      Promise.resolve(
        id === THE_DEMO
          ? days().map((r) => ({ ...r, seeded: true as const, personId: THE_DEMO }))
          : days(),
      ),
    )
    const capture = vi.fn(() => new Promise<never>(() => undefined))
    Object.assign(window.kinvue, { capture })
    render(<App />)

    fireEvent.click(await screen.findByRole('button', { name: 'The demo' }))
    expect(
      await screen.findByRole('heading', { level: 1, name: DEMO_HEADING }),
    ).toBeTruthy()
    expect(listSessions).toHaveBeenLastCalledWith(THE_DEMO)

    fireEvent.click(screen.getByRole('button', { name: 'Take a reading' }))
    await vi.waitFor(() => expect(capture).toHaveBeenCalledWith(DEMO_PERSON_ID))
    expect(capture).not.toHaveBeenCalledWith(THE_DEMO)
  })

  it('shows the latest choice, whichever reload answers last (review of #200)', async () => {
    listPeople.mockResolvedValue({
      people: [{ id: DEMO_PERSON_ID, name: DEMO_PERSON_NAME }],
      demo: true, checkedIn: true,
    })
    listSessions.mockResolvedValue(days())
    render(<App />)
    await screen.findByRole('heading', { level: 1, name: `${DEMO_PERSON_NAME}’s check-ins` })

    // The demo's check-ins answer slowly; the person's at once.
    let demoAnswers: (records: SessionRecord[]) => void = () => undefined
    const demoDays = days().map((r) => ({ ...r, seeded: true as const, personId: THE_DEMO }))
    listSessions.mockImplementation((id: string) =>
      id === THE_DEMO
        ? new Promise((resolve) => (demoAnswers = resolve))
        : Promise.resolve(days()),
    )
    // Switched to the demo, and back before it answered.
    fireEvent.click(screen.getByRole('button', { name: 'The demo' }))
    fireEvent.click(screen.getByRole('button', { name: DEMO_PERSON_NAME }))
    await vi.waitFor(() => expect(listSessions).toHaveBeenLastCalledWith(DEMO_PERSON_ID))
    await act(async () => demoAnswers(demoDays))

    // The person's, as last chosen: never their heading over the demo's days,
    // nor the demo's heading over theirs.
    expect(screen.getByRole('heading', { level: 1, name: `${DEMO_PERSON_NAME}’s check-ins` })).toBeTruthy()
    expect(screen.queryByRole('heading', { level: 1, name: DEMO_HEADING })).toBeNull()
    expect(screen.queryByText(/demo day/i)).toBeNull()
  })

  it('says nothing of a failed reload a later one has answered since (second review of #200)', async () => {
    listPeople.mockResolvedValue({
      people: [{ id: DEMO_PERSON_ID, name: DEMO_PERSON_NAME }],
      demo: true, checkedIn: true,
    })
    listSessions.mockResolvedValue(days())
    render(<App />)
    await screen.findByRole('heading', { level: 1, name: `${DEMO_PERSON_NAME}’s check-ins` })

    // The demo's check-ins fail, but only once the person's are shown again.
    let demoFails: (e: Error) => void = () => undefined
    listSessions.mockImplementation((id: string) =>
      id === THE_DEMO
        ? new Promise((_, reject) => (demoFails = reject))
        : Promise.resolve(days()),
    )
    fireEvent.click(screen.getByRole('button', { name: 'The demo' }))
    fireEvent.click(screen.getByRole('button', { name: DEMO_PERSON_NAME }))
    await vi.waitFor(() => expect(listSessions).toHaveBeenLastCalledWith(DEMO_PERSON_ID))
    await act(async () =>
      demoFails(fromMain(new UnreadableStoreError(PATH, 'it is not JSON'), 'sessions:list')),
    )

    // No error over the screen the later reload drew, and no way out offered
    // for a file that reads.
    expect(screen.getByRole('heading', { level: 1, name: `${DEMO_PERSON_NAME}’s check-ins` })).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Start a new history' })).toBeNull()
  })

  it('keeps saying the first reading while the person just named is loading (second review of #200)', async () => {
    listPeople.mockResolvedValue({ people: [], demo: false, checkedIn: false })
    listSessions.mockResolvedValue([])
    cameraAccess.mockResolvedValue('off-for-apps')
    const addPerson = vi.fn(() => Promise.resolve(named('p-1', 'Ann')))
    Object.assign(window.kinvue, { addPerson, renamePerson: vi.fn() })
    render(<App />)
    expect(await screen.findByRole('heading', { level: 1, name: 'Before the first reading' })).toBeTruthy()

    // Named, the list has them at once; their check-ins have not answered yet.
    listPeople.mockResolvedValue({
      people: [{ id: 'p-1', name: 'Ann' }],
      demo: false,
      checkedIn: false,
    })
    listSessions.mockImplementation(() => new Promise<never>(() => undefined))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Ann' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save the name' }))
    await vi.waitFor(() => expect(listSessions).toHaveBeenLastCalledWith('p-1'))

    expect(screen.getByRole('heading', { level: 1, name: 'Before the first reading' })).toBeTruthy()
  })

  it('offers restore whoever is shown, the demo included: the file says whose it is (KV-18)', async () => {
    listPeople.mockResolvedValue({
      people: [{ id: DEMO_PERSON_ID, name: DEMO_PERSON_NAME }],
      demo: true, checkedIn: true,
    })
    listSessions.mockImplementation((id: string) =>
      Promise.resolve(
        id === THE_DEMO
          ? days().map((r) => ({ ...r, seeded: true as const, personId: THE_DEMO }))
          : days(),
      ),
    )
    render(<App />)
    const restore = await screen.findByRole('button', { name: 'Restore from an export…' })
    expect((restore as HTMLButtonElement).disabled).toBe(false)

    // Refused into the demo once (review of #200), when a restore went into
    // whoever was shown. It goes into whoever the file is now, so the demo
    // being shown changes nothing about it.
    fireEvent.click(screen.getByRole('button', { name: 'The demo' }))
    await screen.findByRole('heading', { level: 1, name: DEMO_HEADING })
    expect(
      (screen.getByRole('button', { name: 'Restore from an export…' }) as HTMLButtonElement)
        .disabled,
    ).toBe(false)
    expect(screen.getByText(/goes back into the history of whoever it is/)).toBeTruthy()
  })

  it('offers the switch only when there is a demo to show', async () => {
    listSessions.mockResolvedValue(days())
    render(<App />)
    await screen.findByRole('heading', { level: 1, name: `${DEMO_PERSON_NAME}’s check-ins` })
    expect(screen.queryByRole('navigation', { name: 'Whose check-ins are shown' })).toBeNull()
  })

  it('shows the seeded demo once it is added, as a person of its own', async () => {
    listSessions.mockResolvedValue([])
    seedDemo.mockImplementation(() => {
      listPeople.mockResolvedValue({
        people: [{ id: DEMO_PERSON_ID, name: DEMO_PERSON_NAME }],
        demo: true, checkedIn: true,
      })
      return Promise.resolve(14)
    })
    render(<App />)
    fireEvent.click(await screen.findByRole('button', { name: 'Seed demo history' }))
    expect(
      await screen.findByRole('heading', { level: 1, name: DEMO_HEADING }),
    ).toBeTruthy()
    expect(listSessions).toHaveBeenLastCalledWith(THE_DEMO)
  })

  it('draws the dashboard and its error when the people cannot be read, and asks no name', async () => {
    listPeople.mockRejectedValue(new Error('disk on fire'))
    listSessions.mockResolvedValue([])
    render(<App />)
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(screen.queryByText(/Whose check-ins/)).toBeNull()
  })
})

describe('more than one person: who is taking the reading, and whose check-ins are shown (KV-18)', () => {
  const ANN = { id: 'p-ann', name: 'Ann' }
  const BILL = { id: 'p-bill', name: 'Bill' }
  const theirs = (personId: string): SessionRecord[] =>
    history(3).map((r) => ({ ...r, id: `${personId}-${r.id}`, personId }))
  const measured = {
    captureId: 'c-1',
    vitals: { pulseRateBpm: 70, breathingRateBrpm: 14, hrvRmssdMs: 40 },
  }
  const two = (demo = false): void => {
    listPeople.mockResolvedValue({ people: [ANN, BILL], demo, checkedIn: true })
    listSessions.mockImplementation((id: string) => Promise.resolve(theirs(id)))
  }
  const dashboard = (name: string): Promise<HTMLElement> =>
    screen.findByRole('heading', { level: 1, name: `${name}’s check-ins` })

  it('asks who is taking the reading, and takes it as the name pressed', async () => {
    two(true)
    const capture = vi.fn(() => new Promise<never>(() => undefined))
    Object.assign(window.kinvue, { capture })
    render(<App />)
    await dashboard('Ann')
    // Every focus as the screen opens: its heading, and nothing before it.
    const focused = vi.spyOn(HTMLElement.prototype, 'focus')
    fireEvent.click(screen.getByRole('button', { name: 'Take a reading' }))

    const asked = await screen.findByRole('heading', { name: 'Who is taking the reading?' })
    expect(document.activeElement).toBe(asked)
    expect(focused.mock.contexts).toEqual([asked])
    // One full-width row per name, sized as the answers are; never the demo.
    const names = screen.getAllByRole('listitem').map((li) => li.textContent)
    expect(names).toEqual(['Ann', 'Bill'])
    expect(screen.getByRole('button', { name: 'Bill' }).className).toMatch(/\bmin-h-16\b/)
    expect(screen.queryByRole('button', { name: 'The demo' })).toBeNull()
    expect(capture).not.toHaveBeenCalled()

    // Not whoever the dashboard showed (Ann): the one pressed.
    fireEvent.click(screen.getByRole('button', { name: 'Bill' }))
    await vi.waitFor(() => expect(capture).toHaveBeenCalledWith(BILL.id))
    expect(await screen.findByText('capture for Bill')).toBeTruthy()
  })

  it('asks nothing, and names nobody on the screens, where one person takes readings', async () => {
    listPeople.mockResolvedValue({ people: [ANN], demo: true, checkedIn: true })
    listSessions.mockImplementation((id: string) => Promise.resolve(theirs(id)))
    const capture = vi.fn(() => new Promise<never>(() => undefined))
    Object.assign(window.kinvue, { capture })
    render(<App />)
    await dashboard('Ann')
    fireEvent.click(screen.getByRole('button', { name: 'Take a reading' }))

    await vi.waitFor(() => expect(capture).toHaveBeenCalledWith(ANN.id))
    expect(screen.queryByRole('heading', { name: 'Who is taking the reading?' })).toBeNull()
    expect(await screen.findByText('capture for nobody named')).toBeTruthy()
  })

  it('names the person on the questions too', async () => {
    two()
    listSessions.mockImplementation((id: string) =>
      id === BILL.id ? new Promise(() => undefined) : Promise.resolve(theirs(id)),
    )
    Object.assign(window.kinvue, { capture: vi.fn(() => Promise.resolve(measured)) })
    render(<App />)
    await dashboard('Ann')
    fireEvent.click(screen.getByRole('button', { name: 'Take a reading' }))
    // The names, not the switcher's button of the same name behind them.
    await screen.findByRole('heading', { name: 'Who is taking the reading?' })
    fireEvent.click(screen.getByRole('button', { name: 'Bill' }))

    expect(await screen.findByText('questions for Bill')).toBeTruthy()
    // Bill's readers, though his check-ins never came and Ann's are still shown behind the
    // questions; and asked of again on a change.
    expect(screen.getByText(`note of ${BILL.id}, asked 0`)).toBeTruthy()
    act(() => relayNoted.forEach((tell) => tell()))
    expect(screen.getByText(`note of ${BILL.id}, asked 1`)).toBeTruthy()
  })

  it('moves no focus between the name pressed and the capture (review of #203)', async () => {
    two()
    const capture = vi.fn(() => new Promise<never>(() => undefined))
    Object.assign(window.kinvue, { capture })
    render(<App />)
    await dashboard('Ann')
    fireEvent.click(screen.getByRole('button', { name: 'Take a reading' }))
    await screen.findByRole('heading', { name: 'Who is taking the reading?' })

    // The way out of the names, watched as the way in is: nothing focused
    // between them, least of all the dashboard's heading under Ann's name.
    const focused = vi.spyOn(HTMLElement.prototype, 'focus')
    fireEvent.click(screen.getByRole('button', { name: 'Bill' }))
    await vi.waitFor(() => expect(capture).toHaveBeenCalledWith(BILL.id))
    expect(focused.mock.contexts.map((el) => (el as HTMLElement).tagName)).not.toContain('H1')
  })

  it('asks Windows about the camera before asking who, so a name pressed is never dropped (review of #203)', async () => {
    two()
    const capture = vi.fn()
    Object.assign(window.kinvue, { capture })
    render(<App />)
    await dashboard('Ann')
    cameraAccess.mockResolvedValue('off-for-apps')
    fireEvent.click(screen.getByRole('button', { name: 'Take a reading' }))

    expect(await screen.findByRole('heading', { level: 1, name: SETUP_HEADING })).toBeTruthy()
    expect(screen.queryByRole('heading', { name: 'Who is taking the reading?' })).toBeNull()
    expect(capture).not.toHaveBeenCalled()
  })

  it('comes back to the person the reading was for, though another was being switched to (review of #203)', async () => {
    listPeople.mockResolvedValue({ people: [ANN], demo: true, checkedIn: true })
    // The demo's days answer only when told to: a switch still on its way.
    let demoAnswers: (records: SessionRecord[]) => void = () => undefined
    listSessions.mockImplementation((id: string) =>
      id === THE_DEMO
        ? new Promise((resolve) => (demoAnswers = resolve))
        : Promise.resolve(theirs(id)),
    )
    const capture = vi.fn(() => new Promise<never>(() => undefined))
    Object.assign(window.kinvue, { capture })
    render(<App />)
    await dashboard('Ann')

    fireEvent.click(screen.getByRole('button', { name: 'The demo' }))
    fireEvent.click(screen.getByRole('button', { name: 'Take a reading' }))
    await vi.waitFor(() => expect(capture).toHaveBeenCalledWith(ANN.id))
    await act(async () => demoAnswers(theirs(THE_DEMO)))
    fireEvent.click(screen.getByRole('button', { name: 'Go back' }))

    expect(await dashboard('Ann')).toBeTruthy()
    expect(screen.queryByRole('heading', { level: 1, name: /^The demo:/ })).toBeNull()
  })

  it('says the first reading for a household where nobody has taken one, whoever was looked at (review of #203)', async () => {
    // Two people, nothing taken, the camera off: a restart before anyone's
    // first reading. Only Ann's list is ever loaded; Bill's is never looked at.
    listPeople.mockResolvedValue({ people: [ANN, BILL], demo: false, checkedIn: false })
    listSessions.mockResolvedValue([])
    cameraAccess.mockResolvedValue('off-for-apps')
    render(<App />)
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Before the first reading' }),
    ).toBeTruthy()
    cleanup()

    // Someone has, though not the person shown: the next one.
    listPeople.mockResolvedValue({ people: [ANN, BILL], demo: false, checkedIn: true })
    render(<App />)
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Before the next reading' }),
    ).toBeTruthy()
  })

  it('goes back from the names to the dashboard, at its heading, with nothing started', async () => {
    two()
    const capture = vi.fn()
    Object.assign(window.kinvue, { capture })
    render(<App />)
    await dashboard('Ann')
    fireEvent.click(screen.getByRole('button', { name: 'Take a reading' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Go back' }))

    expect(document.activeElement).toBe(await dashboard('Ann'))
    expect(capture).not.toHaveBeenCalled()
  })

  it('shows each person’s own check-ins, chosen at the top, the demo after them', async () => {
    two(true)
    render(<App />)
    await dashboard('Ann')
    const nav = screen.getByRole('navigation', { name: 'Whose check-ins are shown' })
    expect([...nav.querySelectorAll('button')].map((b) => b.textContent)).toEqual([
      'Ann',
      'Bill',
      'The demo',
    ])

    fireEvent.click(screen.getByRole('button', { name: 'Bill' }))
    await dashboard('Bill')
    expect(listSessions).toHaveBeenLastCalledWith(BILL.id)
    expect(screen.getByRole('button', { name: 'Bill' }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('button', { name: 'Ann' }).getAttribute('aria-pressed')).toBe('false')
  })

  it('shows the latest choice between two people, whichever reload answers last', async () => {
    two()
    render(<App />)
    await dashboard('Ann')
    // Bill's check-ins answer slowly; Ann's at once.
    let billAnswers: (records: SessionRecord[]) => void = () => undefined
    listSessions.mockImplementation((id: string) =>
      id === BILL.id
        ? new Promise((resolve) => (billAnswers = resolve))
        : Promise.resolve(theirs(id)),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Bill' }))
    fireEvent.click(screen.getByRole('button', { name: 'Ann' }))
    await vi.waitFor(() => expect(listSessions).toHaveBeenLastCalledWith(ANN.id))
    await act(async () => billAnswers(theirs(BILL.id)))

    expect(screen.getByRole('heading', { level: 1, name: 'Ann’s check-ins' })).toBeTruthy()
    expect(screen.queryByRole('heading', { level: 1, name: 'Bill’s check-ins' })).toBeNull()
  })

  it('keeps adding and renaming with the history, below the person’s Take a reading (review of #203)', async () => {
    two()
    render(<App />)
    await dashboard('Ann')
    const take = screen.getByRole('button', { name: 'Take a reading' })
    const people = screen.getByRole('region', { name: 'People on this computer' })
    const history = screen.getByRole('region', { name: 'Ann’s history' })
    const after = (a: Node, b: Node): boolean =>
      (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
    expect(after(take, people)).toBe(true)
    expect(after(history, people)).toBe(true)
    expect(people.contains(screen.getByRole('button', { name: 'Add a person…' }))).toBe(true)
    expect(people.contains(screen.getByRole('button', { name: 'Rename Ann…' }))).toBe(true)
  })

  it('adds a person from the dashboard, and shows them', async () => {
    listPeople.mockResolvedValue({ people: [ANN], demo: false, checkedIn: true })
    listSessions.mockImplementation((id: string) =>
      Promise.resolve(id === ANN.id ? theirs(id) : []),
    )
    const addPerson = vi.fn(() => Promise.resolve({ ok: true as const, person: BILL }))
    Object.assign(window.kinvue, { addPerson, renamePerson: vi.fn() })
    render(<App />)
    await dashboard('Ann')

    fireEvent.click(screen.getByRole('button', { name: 'Add a person…' }))
    listPeople.mockResolvedValue({ people: [ANN, BILL], demo: false, checkedIn: true })
    fireEvent.change(screen.getByLabelText('Their name'), { target: { value: 'Bill' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save the name' }))

    await dashboard('Bill')
    expect(addPerson).toHaveBeenCalledWith('Bill')
    expect(listSessions).toHaveBeenLastCalledWith(BILL.id)
  })

  it('closes an open rename when another person is shown, never renaming them (review of #203)', async () => {
    two(true)
    const renamePerson = vi.fn()
    Object.assign(window.kinvue, { renamePerson, addPerson: vi.fn() })
    render(<App />)
    await dashboard('Ann')
    fireEvent.click(screen.getByRole('button', { name: 'Rename Ann…' }))
    expect(screen.getByLabelText('New name for Ann')).toBeTruthy()

    // Switched with the box open: it goes, rather than renaming Bill as Ann.
    fireEvent.click(screen.getByRole('button', { name: 'Bill' }))
    await dashboard('Bill')
    expect(screen.queryByLabelText(/^New name/)).toBeNull()
    expect(renamePerson).not.toHaveBeenCalled()
  })

  describe('restoring, into whoever the file is (KV-18)', () => {
    const outcome = { restored: 3, alreadyHere: 0, stayDeleted: 0, deletedAt: [], deletedThere: 0 }

    it('shows whoever the file went into, though someone else was shown', async () => {
      two()
      render(<App />)
      await dashboard('Ann')
      restoreHistory.mockResolvedValueOnce({
        ok: true,
        outcome,
        into: { personId: BILL.id, added: null },
      })
      fireEvent.click(screen.getByRole('button', { name: 'Restore from an export…' }))

      await dashboard('Bill')
      expect(restoreHistory).toHaveBeenCalledWith()
      expect(await screen.findByText('Restored 3 check-ins.')).toBeTruthy()
    })

    it('says when it added them, and offers to name someone who came without a name', async () => {
      two()
      render(<App />)
      await dashboard('Ann')
      const CORA = { id: 'p-cora', name: null }
      restoreHistory.mockResolvedValueOnce({
        ok: true,
        outcome,
        into: { personId: CORA.id, added: 'unnamed' },
      })
      listPeople.mockResolvedValue({ people: [ANN, BILL, CORA], demo: false, checkedIn: true })
      fireEvent.click(screen.getByRole('button', { name: 'Restore from an export…' }))

      expect(await screen.findByText(/^Restored 3 check-ins\. They were not on this computer, so they have been added, without a name/)).toBeTruthy()
      await screen.findByRole('heading', { level: 1, name: 'Check-ins' })
      fireEvent.click(screen.getByRole('button', { name: 'Name this person…' }))
      expect(screen.getByLabelText('New name for This person')).toBeTruthy()
    })

    it('asks whose an export from before keys is, and restores it only once told', async () => {
      two()
      const restoreConfirmed = vi.fn(() =>
        Promise.resolve({ ok: true as const, outcome, into: { personId: ANN.id, added: null } }),
      )
      Object.assign(window.kinvue, { restoreConfirmed })
      render(<App />)
      await dashboard('Ann')
      restoreHistory.mockResolvedValueOnce({
        ok: false,
        refusal: { kind: 'before-keys', into: 'Ann' },
      })
      fireEvent.click(screen.getByRole('button', { name: 'Restore from an export…' }))

      const asked = await screen.findByRole('group', {
        name: /^This file is from before Kinvue could tell people apart\. Restore it into Ann’s/,
      })
      // Nothing written yet; the choice that writes nothing has the focus, and
      // no second restore may drop the file main is holding.
      expect(restoreConfirmed).not.toHaveBeenCalled()
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Cancel' }))
      expect(
        (screen.getByRole('button', { name: 'Restore from an export…' }) as HTMLButtonElement)
          .disabled,
      ).toBe(true)

      fireEvent.click(screen.getByRole('button', { name: 'Restore it' }))
      expect(await screen.findByText('Restored 3 check-ins.')).toBeTruthy()
      expect(restoreConfirmed).toHaveBeenCalledTimes(1)
      expect(asked.isConnected).toBe(false)
    })

    it('says what a restore did though the reload after it fails, never "nothing changed" (review of #207)', async () => {
      two()
      render(<App />)
      await dashboard('Ann')
      restoreHistory.mockResolvedValueOnce({
        ok: true,
        outcome,
        into: { personId: BILL.id, added: null },
      })
      // Held by a backup agent, said the way the store says it: with a
      // sentence that ends "Nothing has been changed" (KV-235).
      listPeople.mockRejectedValue(
        fromMain(new UnreachableStoreError(PATH, 'EBUSY', new Error('busy')), 'people:list'),
      )
      fireEvent.click(screen.getByRole('button', { name: 'Restore from an export…' }))

      const alert = await screen.findByRole('alert')
      expect(alert.textContent).toBe(
        `Restored 3 check-ins. The list could not be reloaded. ${HELD}`,
      )
      // Once, in the alert, and not in the panel's own line as well.
      expect(timesSaid('Restored 3 check-ins.')).toBe(1)
      expect(document.body.textContent).not.toMatch(/Nothing has been changed/)
    })

    it('lets go of an export from before keys on Cancel, writing nothing', async () => {
      two()
      const restoreConfirmed = vi.fn()
      Object.assign(window.kinvue, { restoreConfirmed })
      render(<App />)
      await dashboard('Ann')
      restoreHistory.mockResolvedValueOnce({
        ok: false,
        refusal: { kind: 'before-keys', into: null },
      })
      fireEvent.click(screen.getByRole('button', { name: 'Restore from an export…' }))
      await screen.findByText(/the person on this computer who has not been named yet/)

      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
      expect(screen.queryByText(/who has not been named yet/)).toBeNull()
      // Said, not only gone: the question vanishing was all there was (review of #207).
      expect(screen.getByText('Nothing has been restored.')).toBeTruthy()
      expect(cancelRestore).toHaveBeenCalled()
      expect(restoreConfirmed).not.toHaveBeenCalled()
    })
  })

  describe('deleting a person', () => {
    const toBill = async (): Promise<void> => {
      render(<App />)
      await dashboard('Ann')
      fireEvent.click(screen.getByRole('button', { name: 'Bill' }))
      await dashboard('Bill')
    }

    it('says who goes, with how many check-ins, and deletes them on the press', async () => {
      two()
      const removePerson = vi.fn(() => Promise.resolve(3))
      Object.assign(window.kinvue, { removePerson })
      await toBill()
      fireEvent.click(screen.getByRole('button', { name: 'Delete Bill…' }))

      const asked = screen.getByRole('group', { name: 'Delete Bill from this computer?' })
      expect(asked.textContent).toMatch(/All 3 of their check-ins go with them, and so does their name/)
      expect(asked.textContent).toMatch(/cannot be undone, not even by restoring an export/)
      expect(asked.textContent).toMatch(/It holds no name, no readings and no answers/)
      // The choice that changes nothing has the focus.
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Keep them' }))

      listPeople.mockResolvedValue({ people: [ANN], demo: false, checkedIn: true })
      fireEvent.click(screen.getByRole('button', { name: 'Delete Bill' }))
      // Then whoever is first on the list.
      await dashboard('Ann')
      expect(removePerson).toHaveBeenCalledWith(BILL.id)
      expect(await screen.findByText('Deleted Bill and 3 check-ins.')).toBeTruthy()
    })

    it('says they were deleted when only the reload after it fails (KV-235)', async () => {
      two()
      const removePerson = vi.fn(() => Promise.resolve(3))
      Object.assign(window.kinvue, { removePerson })
      await toBill()
      fireEvent.click(screen.getByRole('button', { name: 'Delete Bill…' }))
      listPeople.mockRejectedValue(
        fromMain(new UnreachableStoreError(PATH, 'EBUSY', new Error('busy')), 'people:list'),
      )
      fireEvent.click(screen.getByRole('button', { name: 'Delete Bill' }))

      expect((await screen.findByRole('alert')).textContent).toBe(
        `Deleted Bill and 3 check-ins. The list could not be reloaded. ${HELD}`,
      )
      expect(removePerson).toHaveBeenCalledTimes(1)
      expect(document.body.textContent).not.toMatch(/Nothing has been changed/)
      expect(document.body.textContent).not.toMatch(/could not be deleted/)
    })

    it('says a name was saved when only the reload after it fails (KV-235)', async () => {
      two()
      const renamePerson = vi.fn(() =>
        Promise.resolve({ ok: true as const, person: { id: ANN.id, name: 'Anne' } }),
      )
      Object.assign(window.kinvue, { renamePerson, addPerson: vi.fn() })
      render(<App />)
      await dashboard('Ann')
      fireEvent.click(screen.getByRole('button', { name: 'Rename Ann…' }))
      fireEvent.change(screen.getByLabelText('New name for Ann'), { target: { value: 'Anne' } })
      listPeople.mockRejectedValue(
        fromMain(new UnreachableStoreError(PATH, 'EBUSY', new Error('busy')), 'people:list'),
      )
      fireEvent.click(screen.getByRole('button', { name: 'Save the name' }))

      expect((await screen.findByRole('alert')).textContent).toBe(
        `The name was saved. The list could not be reloaded. ${HELD}`,
      )
      expect(document.body.textContent).not.toMatch(/Nothing has been changed/)
    })

    it('stays on the dashboard, saying so, when the only person is deleted (review of #206)', async () => {
      listPeople.mockResolvedValue({ people: [ANN], demo: false, checkedIn: true })
      listSessions.mockImplementation((id: string) => Promise.resolve(theirs(id)))
      Object.assign(window.kinvue, { removePerson: vi.fn(() => Promise.resolve(3)) })
      render(<App />)
      await dashboard('Ann')
      fireEvent.click(screen.getByRole('button', { name: 'Delete Ann…' }))
      listPeople.mockResolvedValue({ people: [], demo: false, checkedIn: false })
      listSessions.mockResolvedValue([])
      fireEvent.click(screen.getByRole('button', { name: 'Delete Ann' }))

      // Said where it happened, not swapped for the first-run screen in silence.
      expect(await screen.findByText('Deleted Ann and 3 check-ins.')).toBeTruthy()
      expect(screen.queryByRole('heading', { level: 1, name: SETUP_HEADING })).toBeNull()
      expect(screen.getByRole('heading', { level: 1, name: 'Check-ins' })).toBeTruthy()

      // A reading from here asks for a name first, as on a first run.
      fireEvent.click(screen.getByRole('button', { name: 'Take a reading' }))
      expect(
        await screen.findByRole('heading', { level: 1, name: 'Before the first reading' }),
      ).toBeTruthy()
    })

    it('keeps them on Keep them, and closes when someone else is shown', async () => {
      two()
      const removePerson = vi.fn()
      Object.assign(window.kinvue, { removePerson })
      await toBill()
      fireEvent.click(screen.getByRole('button', { name: 'Delete Bill…' }))
      fireEvent.click(screen.getByRole('button', { name: 'Keep them' }))
      expect(screen.queryByRole('group', { name: /^Delete Bill/ })).toBeNull()

      // Open again, then switched to Ann: it goes, never offering to delete Ann
      // under Bill's name, or Bill from Ann's screen.
      fireEvent.click(screen.getByRole('button', { name: 'Delete Bill…' }))
      fireEvent.click(screen.getByRole('button', { name: 'Ann' }))
      await dashboard('Ann')
      expect(screen.queryByRole('group', { name: /^Delete Bill/ })).toBeNull()
      expect(removePerson).not.toHaveBeenCalled()
    })

    it('never offers to delete the demo as a person', async () => {
      two(true)
      render(<App />)
      await dashboard('Ann')
      fireEvent.click(screen.getByRole('button', { name: 'The demo' }))
      await screen.findByRole('heading', { level: 1, name: /^The demo:/ })
      // Its days go from the history panel, as anyone's do; not as a person.
      const people = screen.getByRole('region', { name: 'People on this computer' })
      expect(people.textContent).not.toMatch(/Delete/)
    })

    it('asks the questions after an offline capture, and does not blame the framing (KV-347)', async () => {
      two()
      const nothing = {
        captureId: 'c-1',
        vitals: { pulseRateBpm: null, breathingRateBrpm: null, hrvRmssdMs: null },
      }
      const capture = vi.fn(() => Promise.resolve({ ...nothing, noReading: 'offline' }))
      Object.assign(window.kinvue, { capture })
      render(<App />)
      await dashboard('Ann')
      fireEvent.click(screen.getByRole('button', { name: 'Take a reading' }))
      await screen.findByRole('heading', { name: 'Who is taking the reading?' })
      fireEvent.click(screen.getByRole('button', { name: 'Bill' }))
      await screen.findByRole('heading', { name: 'Nothing was measured' })
      expect(screen.getByText(/There was no internet connection/)).toBeDefined()
      expect(screen.queryByText(/framing/)).toBeNull()
      // The way forward first: another try gains nothing until the connection is back.
      const names = screen.getAllByRole('button').map((b) => b.textContent)
      expect(names.indexOf('Answer the questions')).toBeGreaterThan(-1)
      expect(names.indexOf('Answer the questions')).toBeLessThan(
        names.indexOf('Try the camera again'),
      )
      fireEvent.click(screen.getByRole('button', { name: 'Answer the questions' }))
      await screen.findByRole('button', { name: 'Finish the questions' })
    })

    it('does not go back to one person’s reading after another’s fails (review of #349)', async () => {
      two()
      const nothing = { pulseRateBpm: null, breathingRateBrpm: null, hrvRmssdMs: null }
      const capture = vi.fn((): Promise<unknown> => Promise.resolve({ captureId: 'c-1', vitals: nothing }))
      Object.assign(window.kinvue, { capture })
      render(<App />)
      await dashboard('Ann')
      const as = async (name: string): Promise<void> => {
        fireEvent.click(screen.getByRole('button', { name: 'Take a reading' }))
        await screen.findByRole('heading', { name: 'Who is taking the reading?' })
        fireEvent.click(screen.getByRole('button', { name }))
      }
      await as('Ann')
      await screen.findByRole('heading', { name: 'Nothing was measured' })
      capture.mockRejectedValue(new Error('kinvue/camera-unavailable: busy.'))
      await as('Bill')
      fireEvent.click(await screen.findByRole('button', { name: 'Go back' }))
      await dashboard('Bill')
      expect(screen.queryByRole('heading', { name: 'Nothing was measured' })).toBeNull()
    })

    it('drops a reading held for the person deleted, which could no longer be theirs', async () => {
      two()
      const nothingMeasured = {
        captureId: 'c-1',
        vitals: { pulseRateBpm: null, breathingRateBrpm: null, hrvRmssdMs: null },
      }
      Object.assign(window.kinvue, {
        capture: vi.fn(() => Promise.resolve(nothingMeasured)),
        removePerson: vi.fn(() => Promise.resolve(3)),
      })
      render(<App />)
      await dashboard('Ann')
      fireEvent.click(screen.getByRole('button', { name: 'Take a reading' }))
      await screen.findByRole('heading', { name: 'Who is taking the reading?' })
      fireEvent.click(screen.getByRole('button', { name: 'Bill' }))
      // Back on the dashboard, on Bill, with the reading waiting.
      await screen.findByRole('heading', { name: 'Nothing was measured' })
      await dashboard('Bill')

      listPeople.mockResolvedValue({ people: [ANN], demo: false, checkedIn: true })
      fireEvent.click(screen.getByRole('button', { name: 'Delete Bill…' }))
      fireEvent.click(screen.getByRole('button', { name: 'Delete Bill' }))
      await dashboard('Ann')
      expect(screen.queryByRole('heading', { name: 'Nothing was measured' })).toBeNull()
    })
  })

  it('renames the person shown, and never offers to rename the demo', async () => {
    two(true)
    const renamePerson = vi.fn(() =>
      Promise.resolve({ ok: true as const, person: { ...BILL, name: 'William' } }),
    )
    Object.assign(window.kinvue, { renamePerson, addPerson: vi.fn() })
    render(<App />)
    await dashboard('Ann')
    fireEvent.click(screen.getByRole('button', { name: 'Bill' }))
    await dashboard('Bill')

    fireEvent.click(screen.getByRole('button', { name: 'Rename Bill…' }))
    listPeople.mockResolvedValue({ people: [ANN, { ...BILL, name: 'William' }], demo: true, checkedIn: true })
    fireEvent.change(screen.getByLabelText('New name for Bill'), { target: { value: 'William' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save the name' }))
    await dashboard('William')
    expect(renamePerson).toHaveBeenCalledWith(BILL.id, 'William')

    fireEvent.click(screen.getByRole('button', { name: 'The demo' }))
    await screen.findByRole('heading', { level: 1, name: /^The demo:/ })
    expect(screen.queryByRole('button', { name: /^Rename/ })).toBeNull()
  })
})

describe('what a reading reports, where one is started (KV-232)', () => {
  it('is beside Take a reading before the camera opens, at the path’s sizes, whoever is shown', async () => {
    const ANN = { id: 'p-ann', name: 'Ann' }
    listPeople.mockResolvedValue({ people: [ANN], demo: true, checkedIn: true })
    listSessions.mockResolvedValue([])
    render(<App />)
    const started = (await screen.findByRole('button', { name: 'Take a reading' })).parentElement!
    expect(within(started).getByText(/tells Presage/)).toBeDefined()
    expectPersonSized(started)
    fireEvent.click(screen.getByRole('button', { name: 'The demo' }))
    await screen.findByRole('heading', { level: 1, name: /^The demo/ })
    expect(screen.getByText(/tells Presage/)).toBeDefined()
  })

  /** What a screen reader says of a button after its name, as focus reaches it. */
  const described = (button: HTMLElement): string =>
    document.getElementById(button.getAttribute('aria-describedby') ?? '')?.textContent ?? ''
  /** One note, so the id a button names is that one, and the lines are not on screen twice. */
  const oneNote = (): HTMLElement => {
    expect(document.querySelectorAll(`[id="${METER_NOTE_ID}"]`)).toHaveLength(1)
    return screen.getByText(/tells Presage/)
  }

  // Review of #373. Each press that opens the camera, by the way there.
  it('is above the names where there is more than one, since a name opens the camera', async () => {
    listPeople.mockResolvedValue({
      people: [{ id: 'p-ann', name: 'Ann' }, { id: 'p-bill', name: 'Bill' }], demo: false, checkedIn: true,
    })
    listSessions.mockResolvedValue([])
    const capture = vi.fn(() => new Promise<never>(() => undefined))
    Object.assign(window.kinvue, { capture })
    render(<App />)
    const take = await screen.findByRole('button', { name: 'Take a reading' })
    expect(described(take)).toBe(oneNote().textContent)
    fireEvent.click(take)
    await screen.findByRole('heading', { name: 'Who is taking the reading?' })
    const note = oneNote()
    const first = screen.getByRole('button', { name: 'Ann' })
    expect(note.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0)
    // The first button there is, and not again with each name after it.
    expect(document.querySelector('button')).toBe(first)
    expect(described(first)).toBe(note.textContent)
    expect(described(screen.getByRole('button', { name: 'Bill' }))).toBe('')
    expect(capture).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Bill' }))
    await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(1))
  })

  it('is said with the button that takes it again, since focus lands on the card below the note', async () => {
    listPeople.mockResolvedValue({ people: [{ id: 'p-ann', name: 'Ann' }], demo: false, checkedIn: true })
    listSessions.mockResolvedValue([])
    const capture = vi.fn(() =>
      Promise.resolve({
        captureId: 'c-1', capturedAt: new Date().toISOString(),
        vitals: { pulseRateBpm: null, breathingRateBrpm: null, hrvRmssdMs: null },
      }),
    )
    Object.assign(window.kinvue, { capture })
    render(<App />)
    fireEvent.click(await screen.findByRole('button', { name: 'Take a reading' }))
    const again = await screen.findByRole('button', { name: 'Try the camera again' })
    expect(described(again)).toBe(oneNote().textContent)
  })
})

describe('sharing on the dashboard (KV-298)', () => {
  it('is its own section, after the people it is for and before the key', async () => {
    const ANN = { id: 'p-ann', name: 'Ann' }
    listPeople.mockResolvedValue({ people: [ANN], demo: false, checkedIn: true })
    listSessions.mockImplementation((id: string) =>
      Promise.resolve(history(3).map((r) => ({ ...r, id: `${id}-${r.id}`, personId: id }))),
    )
    render(<App />)
    await screen.findByRole('heading', { level: 1, name: 'Ann’s check-ins' })
    const sharing = await screen.findByRole('region', { name: 'Sharing check-ins' })
    const people = screen.getByRole('region', { name: 'People on this computer' })
    const key = screen.getByRole('region', { name: 'The SmartSpectra key' })
    const after = (a: Node, b: Node): boolean =>
      (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
    expect(after(people, sharing)).toBe(true)
    expect(after(sharing, key)).toBe(true)
    expect(await screen.findByText('Sharing is not offered yet.')).toBeTruthy()
    expect(sharingStatus).toHaveBeenCalled()
  })
})

describe('a recovery card that was used (KV-340)', () => {
  it('is said at the top whoever is shown, and what cancelling came to where it is heard', async () => {
    const ANN = { id: 'p-ann', name: 'Ann' }
    listPeople.mockResolvedValue({ people: [ANN], demo: false, checkedIn: true })
    listSessions.mockResolvedValue(history(3).map((r) => ({ ...r, personId: ANN.id })))
    recoveryCard.mockResolvedValueOnce({ step: 'used', at: Date.now(), endsAt: Date.now() + 72 * 3_600_000 })
    recoveryCard.mockResolvedValue({ step: 'none', unfinished: null })
    const cancelRecoveryCard = vi.fn(() => Promise.resolve({ ok: true, words: 'Cancelled. Sharing goes on.' }))
    Object.assign(window.kinvue, { cancelRecoveryCard })
    render(<App />)
    const heading = await screen.findByRole('heading', { level: 1, name: 'Ann’s check-ins' })
    const used = await screen.findByRole('region', { name: 'A recovery card was used' })
    expect(used.textContent).toMatch(/^A recovery card was used on/)
    const sharing = await screen.findByRole('region', { name: 'Sharing check-ins' })
    // Worth a look, not an alarm (review of #341).
    expect(screen.queryByRole('alert')).toBeNull()
    expect(used.compareDocumentPosition(sharing) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0)
    fireEvent.click(within(used).getByRole('button', { name: 'Cancel, and go on sharing…' }))
    const said = await screen.findByText('Cancelled. Sharing goes on.')
    expect(said.closest('[role="status"]')).not.toBeNull()
    await vi.waitFor(() =>
      expect(screen.queryByRole('region', { name: 'A recovery card was used' })).toBeNull(),
    )
    expect(document.activeElement).toBe(heading)
  })
})

describe('a relay found to have forgotten something (KV-352)', () => {
  const NOTE = { at: '2026-12-29T17:00:00.000Z', card: 'works', calledOff: false, useLost: false } as const
  const nobody: Extract<AccessNow, { known: true }> = { known: true, over: false, viewers: [], offers: [] }
  const closed = vi.fn(() => Promise.resolve())
  const open = async (access: AccessNow) => {
    const ANN = { id: 'p-ann', name: 'Ann' }
    listPeople.mockResolvedValue({ people: [ANN], demo: false, checkedIn: true })
    listSessions.mockResolvedValue(history(3).map((r) => ({ ...r, personId: ANN.id })))
    sharingStatus.mockResolvedValue({ step: 'ready', address: 'https://relay.example' })
    const sharingAccess = vi.fn<() => Promise<AccessNow>>(() => Promise.resolve(access))
    Object.assign(window.kinvue, { sharingAccess, closeDisagreed: closed, pairing: () => Promise.resolve(null) })
    render(<App />)
    await screen.findByRole('heading', { level: 1, name: 'Ann’s check-ins' })
    await screen.findByRole('region', { name: 'Sharing check-ins' })
    return sharingAccess
  }

  it('is pointed to at the top as main finds it, spoken, until the note is closed', async () => {
    const sharingAccess = await open(nobody)
    await screen.findByRole('heading', { name: 'Who has access' })
    expect(screen.queryByText(DISAGREED_POINTER)).toBeNull()

    sharingAccess.mockResolvedValue({ ...nobody, disagreed: NOTE })
    act(() => relayNoted.forEach((fn) => fn()))
    const said = await screen.findByText(DISAGREED_POINTER)
    expect(said.getAttribute('aria-live')).toBe('polite')
    expect(checkPersonSized(said)).toBe(1)
    const note = await screen.findByRole('group', { name: 'The relay and this computer' })
    expect(said.compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0)

    // Not known for a moment: it is not taken for closed.
    sharingAccess.mockResolvedValue({ known: false, words: 'Not just now.' })
    act(() => relayNoted.forEach((fn) => fn()))
    await screen.findByText('Not just now.')
    screen.getByText(DISAGREED_POINTER)

    sharingAccess.mockResolvedValue({ ...nobody, disagreed: NOTE })
    act(() => relayNoted.forEach((fn) => fn()))
    const close = await screen.findByRole('button', { name: 'Close what is said of the relay' })
    sharingAccess.mockResolvedValue(nobody)
    fireEvent.click(close)
    await vi.waitFor(() => expect(screen.queryByText(DISAGREED_POINTER)).toBeNull())
    expect(closed).toHaveBeenCalledTimes(1)
  })

  it('asks about the card again as main finds it, so one called off is not still said to be used', async () => {
    recoveryCard.mockResolvedValue({ step: 'used', at: Date.now(), endsAt: Date.now() + 3_600_000 })
    await open(nobody)
    await screen.findByRole('region', { name: 'A recovery card was used' })
    recoveryCard.mockResolvedValue({ step: 'made', unfinished: null })
    act(() => relayNoted.forEach((fn) => fn()))
    await vi.waitFor(() => expect(screen.queryByRole('region', { name: 'A recovery card was used' })).toBeNull())
  })

  it('is there from the start, and not once sharing is over, which has more to say', async () => {
    await open({ ...nobody, disagreed: NOTE })
    await screen.findByText(DISAGREED_POINTER)
    cleanup()
    expect(relayNoted.size).toBe(0)
    const asked = await open({ ...nobody, over: true, disagreed: NOTE })
    await vi.waitFor(() => expect(asked.mock.calls.length).toBeGreaterThan(1))
    expect(screen.queryByText(DISAGREED_POINTER)).toBeNull()
  })
})

describe('whether the latest check-in was sent (KV-304)', () => {
  const ANN = { id: 'p-ann', name: 'Ann' }

  it('is said under the latest check-in alone, asked of main for that check-in', async () => {
    listPeople.mockResolvedValue({ people: [ANN], demo: false, checkedIn: true })
    const days = history(3).map((r) => ({ ...r, id: `${ANN.id}-${r.id}`, personId: ANN.id }))
    listSessions.mockResolvedValue(days)
    checkInDelivery.mockResolvedValue({ viewers: [{ shareId: 'share-1', name: 'Ana', state: 'sent' }], unreachableSince: null })
    render(<App />)
    const line = await screen.findByText('Sent for Ana. Their phone has not collected it yet.')
    expect(screen.getAllByRole('list', { name: 'Sent to' })).toHaveLength(1)
    expect(checkInDelivery.mock.calls.map((c) => c[1])).toEqual([days.at(-1)!.id])
    // Under the latest card, before the one taken before it.
    const cards = [...document.querySelectorAll('article')]
    if (cards.length >= 2) {
      expect((line.compareDocumentPosition(cards[1]!) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0).toBe(true)
    }
  })

  it('is never asked of the demo', async () => {
    listPeople.mockResolvedValue({ people: [{ id: DEMO_PERSON_ID, name: DEMO_PERSON_NAME }], demo: true, checkedIn: true })
    listSessions.mockResolvedValue(
      history(3).map((r) => ({ ...r, seeded: true, personId: DEMO_PERSON_ID })),
    )
    render(<App />)
    await screen.findByRole('heading', { level: 1 })
    await vi.waitFor(() => expect(listSessions).toHaveBeenCalled())
    expect(checkInDelivery).not.toHaveBeenCalled()
  })

  it('says under the history whose phones have not deleted what was deleted here, but not for the demo (KV-325)', async () => {
    const ana = { shareId: 'share-1', name: 'Ana', done: 0, waiting: 1, stuck: null }
    deletedThere.mockResolvedValue({ known: true, deletions: 1, viewers: [ana] })
    listSessions.mockResolvedValue([session({ id: 'a', capturedAt: '2026-09-15T09:00:00.000Z' })])
    render(<App />)
    expect(await screen.findByText(/1 check-in deleted here may still be on Ana's phone/)).toBeTruthy()
  })
})

describe('who can see the check-ins, shown after one without anyone asking (KV-313)', () => {
  const PAT = { id: 'p-pat', name: 'Pat' }
  const SAM = { id: 'p-sam', name: 'Sam' }
  const measured = {
    captureId: 'c-1',
    vitals: { pulseRateBpm: 70, breathingRateBrpm: 14, hrvRmssdMs: 40 },
  }
  const viewer = (personId: string, name: string) => ({
    shareId: `share-${name}`,
    personId,
    name,
    painNote: false,
    approvedAt: '2026-11-01T10:00:00.000Z',
    ending: false,
  })
  const offer = (personId: string, due: boolean) => ({
    personId,
    last: null,
    next: '2026-11-29T10:00:00.000Z',
    due,
    show: due,
  })
  const HEADING = 'Pat, who can see your check-ins'

  let sharingAccess: ReturnType<typeof vi.fn<() => Promise<AccessNow>>>
  let accessShown: ReturnType<typeof vi.fn<(personId: string) => Promise<void>>>
  let submit: ReturnType<typeof vi.fn<() => Promise<unknown>>>
  const set = (people: PersonShown[] = [PAT]): void => {
    listPeople.mockResolvedValue({ people, demo: false, checkedIn: true })
    listSessions.mockImplementation((id: string) =>
      Promise.resolve(history(3).map((r) => ({ ...r, id: `${id}-${r.id}`, personId: id }))),
    )
    sharingAccess = vi.fn<() => Promise<AccessNow>>(() =>
      Promise.resolve({ known: true, over: false, viewers: [viewer(PAT.id, 'Ana')], offers: [offer(PAT.id, true)] }),
    )
    accessShown = vi.fn<(personId: string) => Promise<void>>(() => Promise.resolve())
    submit = vi.fn<() => Promise<unknown>>(() => Promise.resolve({}))
    Object.assign(window.kinvue, {
      capture: vi.fn(() => Promise.resolve(measured)),
      submit,
      sharingAccess,
      accessShown,
    })
  }
  const checkIn = async (): Promise<void> => {
    fireEvent.click(await screen.findByRole('button', { name: 'Take a reading' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Finish the questions' }))
    await screen.findByRole('button', { name: 'Take a reading' })
  }
  const list = (): Promise<HTMLElement> => screen.findByRole('region', { name: HEADING })
  /** Not there under any name: drawn over someone else's check-ins it would have theirs. */
  const gone = async (): Promise<void> => {
    await act(async () => {
      await new Promise((done) => setTimeout(done, 20))
    })
    expect(screen.queryByRole('region', { name: /who can see your check-ins/i })).toBeNull()
  }

  it('is not shown until a check-in has been saved, however overdue', async () => {
    set()
    render(<App />)
    await screen.findByRole('heading', { level: 1, name: 'Pat’s check-ins' })
    await vi.waitFor(() => expect(sharingAccess).toHaveBeenCalled())
    await gone()
  })

  it('is shown after it, above the check-ins, without taking the focus, and said', async () => {
    set()
    render(<App />)
    await checkIn()
    const region = await list()
    expect(submit).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toBe(screen.getByRole('heading', { level: 1 }))
    const card = document.querySelector('article')!
    expect((region.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0).toBe(true)
    expect(screen.getByText(/^Who can see your check-ins is shown here/).getAttribute('role')).toBe('status')
    // Only shown is not yet closed: nothing is kept.
    expect(accessShown).not.toHaveBeenCalled()
  })

  it('says when the answers were saved without the reading, and only then (KV-347)', async () => {
    const SAID = /saved without the reading/
    set()
    render(<App />)
    await checkIn()
    expect(screen.queryByText(SAID)).toBeNull()
    submit.mockResolvedValue({ noReading: 'offline' })
    await checkIn()
    expect(screen.queryByText(SAID)).toBeNull()
    submit.mockResolvedValue({ noReading: 'expired' })
    await checkIn()
    await screen.findByText(SAID)
  })

  it('still says the reading was dropped when the list will not reload (review of #349)', async () => {
    set()
    submit.mockImplementation(() => {
      listSessions.mockRejectedValue(new Error('disk'))
      return Promise.resolve({ noReading: 'expired' })
    })
    render(<App />)
    await checkIn()
    const said = await screen.findByText(/saved without the reading/)
    expect(said.textContent).toMatch(/could not be reloaded/)
  })

  it('keeps nobody from the check-in while main is slow to say, or cannot', async () => {
    set()
    sharingAccess.mockReturnValue(new Promise(() => undefined))
    render(<App />)
    await checkIn()
    expect(document.querySelectorAll('article').length).toBeGreaterThan(0)
    await gone()
  })

  it('counts as shown when it is closed, and the focus goes back to the top', async () => {
    set()
    render(<App />)
    await checkIn()
    await list()
    const reads = sharingAccess.mock.calls.length
    const close = screen.getByRole('button', { name: 'Close this list' })
    close.focus()
    fireEvent.click(close)
    expect(accessShown.mock.calls).toEqual([[PAT.id]])
    await gone()
    expect(document.activeElement).toBe(screen.getByRole('heading', { level: 1 }))
    // The sharing section reads the new date.
    await vi.waitFor(() => expect(sharingAccess.mock.calls.length).toBeGreaterThan(reads))
  })

  it('is never shown to, or counted for, someone else', async () => {
    set([PAT, SAM])
    render(<App />)
    await screen.findByRole('heading', { level: 1, name: 'Pat’s check-ins' })
    fireEvent.click(screen.getByRole('button', { name: 'Take a reading' }))
    await screen.findByRole('heading', { name: 'Who is taking the reading?' })
    fireEvent.click(screen.getByRole('button', { name: 'Sam' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Finish the questions' }))
    await screen.findByRole('heading', { level: 1, name: 'Sam’s check-ins' })
    await gone()
  })

  it('goes, not counted as shown, when the dashboard is turned to someone else', async () => {
    set([PAT, SAM])
    render(<App />)
    await screen.findByRole('heading', { level: 1, name: 'Pat’s check-ins' })
    fireEvent.click(screen.getByRole('button', { name: 'Take a reading' }))
    await screen.findByRole('heading', { name: 'Who is taking the reading?' })
    fireEvent.click(screen.getByRole('button', { name: 'Pat' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Finish the questions' }))
    await list()
    fireEvent.click(screen.getByRole('button', { name: 'Sam' }))
    await screen.findByRole('heading', { level: 1, name: 'Sam’s check-ins' })
    await gone()
    expect(accessShown).not.toHaveBeenCalled()
    // Not closed, so it is there again for the person it is for (review of #314).
    fireEvent.click(screen.getByRole('button', { name: 'Pat' }))
    await list()
  })

  it('goes when another reading starts, and is shown again after it if it was not closed', async () => {
    set()
    render(<App />)
    await checkIn()
    await list()
    const nothing = vi.fn(() =>
      Promise.resolve({
        captureId: 'c-2',
        vitals: { pulseRateBpm: null, breathingRateBrpm: null, hrvRmssdMs: null },
      }),
    )
    Object.assign(window.kinvue, { capture: nothing })
    fireEvent.click(screen.getByRole('button', { name: 'Take a reading' }))
    // A capture that measured nothing: back on the dashboard, and no check-in saved.
    await vi.waitFor(() => expect(nothing).toHaveBeenCalled())
    await screen.findByRole('heading', { level: 1, name: 'Pat’s check-ins' })
    await gone()
    expect(accessShown).not.toHaveBeenCalled()
    Object.assign(window.kinvue, { capture: vi.fn(() => Promise.resolve(measured)) })
    await checkIn()
    await list()
  })

  it('takes someone removed in it off the sharing section too', async () => {
    set()
    sharingStatus.mockResolvedValue({ step: 'ready', address: 'https://relay.example' })
    const removeViewer = vi.fn(() => {
      sharingAccess.mockResolvedValue({ known: true, over: false, viewers: [], offers: [] })
      return Promise.resolve({ ok: true, ended: true })
    })
    Object.assign(window.kinvue, { removeViewer, pairing: () => Promise.resolve({ step: 'none' }) })
    render(<App />)
    await checkIn()
    const region = await list()
    const section = await screen.findByRole('region', { name: 'Sharing check-ins' })
    await vi.waitFor(() => expect(section.textContent).toContain('Ana:'))
    const reads = sharingAccess.mock.calls.length
    fireEvent.click(within(region).getByRole('button', { name: 'Remove Ana…' }))
    await vi.waitFor(() => expect(region.textContent).toContain('Ana no longer has access.'))
    await vi.waitFor(() => expect(section.textContent).toContain('Nobody yet.'))
    expect(removeViewer).toHaveBeenCalledWith('share-Ana')
    // Once for each of the two lists (review of #314), and for the pointer at the top (KV-352).
    expect(sharingAccess.mock.calls.length - reads).toBe(3)
  })

  it('reads who has access once for each list when it is changed in the sharing section', async () => {
    set()
    sharingStatus.mockResolvedValue({ step: 'ready', address: 'https://relay.example' })
    const removeViewer = vi.fn(() => {
      sharingAccess.mockResolvedValue({ known: true, over: false, viewers: [], offers: [] })
      return Promise.resolve({ ok: true, ended: true })
    })
    Object.assign(window.kinvue, { removeViewer, pairing: () => Promise.resolve({ step: 'none' }) })
    render(<App />)
    const section = await screen.findByRole('region', { name: 'Sharing check-ins' })
    const remove = await within(section).findByRole('button', { name: 'Remove Ana…' })
    const reads = sharingAccess.mock.calls.length
    fireEvent.click(remove)
    await vi.waitFor(() => expect(section.textContent).toContain('Nobody yet.'))
    // Here and at the top (KV-352).
    expect(sharingAccess.mock.calls.length - reads).toBe(2)
  })
})
