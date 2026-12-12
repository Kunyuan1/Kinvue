// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { SessionRecord } from '@kinvue/core/session/types'
import { shareSetStart } from '@kinvue/core/share'
import { session } from '../../core/tests/helpers'
import SharingSettings, {
  dayOf,
  grouped,
  POLL_MS,
  UNREACHABLE,
} from '@renderer/components/SharingSettings'
import type { PersonShown } from '../shared/people'
import type {
  AccessNow,
  ApprovalAsked,
  ApproveResult,
  PairingCloses,
  PairingResult,
  PairingShown,
  SetUpResult,
  SharingStatus,
} from '../shared/sharing'

/**
 * The sharing screen (KV-298, #40), with the main process stood in for: where sharing
 * stands, setting it up, a pairing from opening to the person's decision, and who has
 * access. What main decides — the dialog it draws, the words it refuses in — is its own
 * tests'; here, that the screen asks for the right thing and says what it is told.
 */

const PAT: PersonShown = { id: 'test-person', name: 'Pat' }
const RELAY = 'https://relay.example'
const READY: SharingStatus = { step: 'ready', address: RELAY }
const WAITING: PairingShown = {
  step: 'waiting',
  pairing: 'ABCDE12345',
  expiresAt: Date.UTC(2026, 11, 12, 15, 30),
}
const JOINED: PairingShown = { ...WAITING, step: 'joined' } as PairingShown
const CODE: PairingShown = { ...WAITING, step: 'code', code: 'apple river 42' } as PairingShown

let api: ReturnType<typeof stand>
function stand() {
  return {
    sharingStatus: vi.fn<() => Promise<SharingStatus>>(() => Promise.resolve(READY)),
    setRelay: vi.fn<(typed: string) => Promise<SetUpResult>>(),
    enrolDevice: vi.fn<(typed: string) => Promise<SetUpResult>>(),
    sharingAccess: vi.fn<() => Promise<AccessNow>>(() =>
      Promise.resolve({ known: true, viewers: [] }),
    ),
    pairing: vi.fn<() => Promise<PairingShown>>(() => Promise.resolve({ step: 'none' })),
    openPairing: vi.fn<() => Promise<PairingResult>>(() =>
      Promise.resolve({ ok: true, pairing: WAITING }),
    ),
    pollPairing: vi.fn<() => Promise<PairingResult>>(() =>
      Promise.resolve({ ok: true, pairing: WAITING }),
    ),
    approvePairing: vi.fn<(asked: ApprovalAsked) => Promise<ApproveResult>>(() =>
      Promise.resolve({ ok: true, pairing: { step: 'confirmed' } }),
    ),
    closePairing: vi.fn<(reason: PairingCloses) => Promise<PairingResult>>(() =>
      Promise.resolve({ ok: true, pairing: { step: 'closed', words: 'The pairing was closed.' } }),
    ),
    listSessions: vi.fn<(personId: string) => Promise<SessionRecord[]>>(() => Promise.resolve([])),
  }
}

beforeEach(() => {
  api = stand()
  Object.defineProperty(window, 'kinvue', { configurable: true, value: api })
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const shown = (people: PersonShown[] = [PAT]): ReturnType<typeof render> =>
  render(<SharingSettings people={people} />)

const type = (label: string | RegExp, text: string): void => {
  fireEvent.change(screen.getByLabelText(label), { target: { value: text } })
}

/** Lets the screen's calls to main settle, under fake timers as under real ones. */
const settle = (): Promise<void> =>
  act(async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve()
  })

describe('where sharing stands', () => {
  it.each([
    [
      { step: 'not-offered', why: 'more-than-one', words: 'Not with more than one person.' },
      'Not with more than one person.',
    ],
    [{ step: 'will-not-open', words: 'The list will not open.' }, 'The list will not open.'],
    [
      { step: 'unreachable', address: RELAY, words: 'The relay did not answer.' },
      'The relay did not answer.',
    ],
    [
      { step: 'not-enrolled', address: RELAY },
      `The relay at ${RELAY} does not know this computer yet.`,
    ],
    [READY, `Sharing goes through your household's relay at ${RELAY}.`],
    [{ step: 'no-relay' }, "Sharing them starts with the address of your household's own relay."],
  ] as Array<[SharingStatus, string]>)('says it for %o', async (status, words) => {
    api.sharingStatus.mockResolvedValue(status)
    shown()
    expect(await screen.findByText(words, { exact: false })).toBeTruthy()
  })

  it('keeps a relay through main, and says main’s words when it is refused', async () => {
    api.sharingStatus.mockResolvedValue({ step: 'no-relay' })
    api.setRelay.mockResolvedValueOnce({
      ok: false,
      words: 'The relay was not kept: it was not confirmed.',
    })
    api.setRelay.mockResolvedValueOnce({
      ok: true,
      status: { step: 'not-enrolled', address: RELAY },
    })
    shown()
    await screen.findByLabelText("The relay's address")
    type("The relay's address", ` ${RELAY}/ `)
    fireEvent.click(screen.getByText('Keep this relay'))
    expect(await screen.findByText('The relay was not kept: it was not confirmed.')).toBeTruthy()
    // What was typed, as typed: the address is parsed in main, which shows it in its dialog.
    expect(api.setRelay).toHaveBeenLastCalledWith(` ${RELAY}/ `)
    fireEvent.click(screen.getByText('Keep this relay'))
    expect(await screen.findByLabelText('Enrolment token')).toBeTruthy()
  })

  it('enrols, and once ready asks again where it stands and who has access', async () => {
    api.sharingStatus.mockResolvedValueOnce({ step: 'not-enrolled', address: RELAY })
    api.enrolDevice.mockResolvedValue({ ok: true, status: READY })
    shown()
    await screen.findByLabelText('Enrolment token')
    type('Enrolment token', 'tok')
    fireEvent.click(screen.getByText('Enrol this computer'))
    expect(await screen.findByText('Who has access')).toBeTruthy()
    expect(api.enrolDevice).toHaveBeenCalledWith('tok')
    expect(api.sharingStatus).toHaveBeenCalledTimes(2)
    expect(api.sharingAccess).toHaveBeenCalled()
  })

  it('asks again when main says to try again in a minute, and only then', async () => {
    api.sharingStatus.mockResolvedValueOnce({
      step: 'not-offered',
      why: 'not-yet',
      words: 'Try again in a minute.',
    })
    shown()
    fireEvent.click(await screen.findByText('Ask again'))
    expect(await screen.findByText('Who has access')).toBeTruthy()
    expect(api.sharingStatus).toHaveBeenCalledTimes(2)
    cleanup()
    api.sharingStatus.mockResolvedValue({
      step: 'not-offered',
      why: 'more-than-one',
      words: 'Not here.',
    })
    shown()
    await screen.findByText('Not here.')
    expect(screen.queryByText('Ask again')).toBeNull()
  })

  it('offers no field where sharing is not offered here', async () => {
    api.sharingStatus.mockResolvedValue({
      step: 'not-offered',
      why: 'more-than-one',
      words: 'Not here.',
    })
    shown()
    await screen.findByText('Not here.')
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.queryByText('Pair a phone…')).toBeNull()
  })

  it('says a call that never reached main changed nothing, and asks again', async () => {
    api.sharingStatus.mockRejectedValueOnce(new Error('no handler'))
    shown()
    expect(await screen.findByText(UNREACHABLE)).toBeTruthy()
    fireEvent.click(screen.getByText('Ask again'))
    expect(await screen.findByText('Who has access')).toBeTruthy()
  })
})

describe('who has access', () => {
  it('lists each viewer, whose check-ins, the pain note and since when, and says what it is not', async () => {
    api.sharingAccess.mockResolvedValue({
      known: true,
      viewers: [
        {
          shareId: 's1',
          personId: PAT.id,
          name: 'Ana',
          painNote: true,
          approvedAt: '2026-12-01T10:00:00.000Z',
        },
        {
          shareId: 's2',
          personId: PAT.id,
          name: 'Ben',
          painNote: false,
          approvedAt: '2026-12-02T10:00:00.000Z',
        },
      ],
    })
    shown()
    const ana = await screen.findByText(/^Ana:/)
    expect(ana.textContent).toContain("Pat's check-ins, with the pain note, since")
    expect(screen.getByText(/^Ben:/).textContent).toContain('without the pain note')
    // Until the outbox (#41) and taking access back (#45), the list is no more than a list.
    expect(screen.getByText(/No check-in is sent to anyone yet/).textContent).toContain(
      'Taking someone off this list cannot be done from here yet.',
    )
  })

  it('says nobody when nobody, and says it cannot tell when it cannot, never an empty list', async () => {
    shown()
    expect(await screen.findByText('Nobody yet.')).toBeTruthy()
    cleanup()
    api.sharingAccess.mockResolvedValue({ known: false, words: 'Who has access cannot be told.' })
    shown()
    expect(await screen.findByText('Who has access cannot be told.')).toBeTruthy()
    expect(screen.queryByText('Nobody yet.')).toBeNull()
  })
})

describe('a pairing', () => {
  it('starts only once there is someone to share for', async () => {
    shown([])
    expect(await screen.findByText(/Add the person whose check-ins these are first/)).toBeTruthy()
    expect(screen.queryByText('Pair a phone…')).toBeNull()
  })

  it('shows what the phone needs, and moves the focus to the new step', async () => {
    shown()
    fireEvent.click(await screen.findByText('Pair a phone…'))
    const heading = await screen.findByText('Waiting for their phone')
    expect(document.activeElement).toBe(heading)
    expect(screen.getByText(RELAY)).toBeTruthy()
    expect(screen.getByText('ABCDE 12345')).toBeTruthy()
    expect(screen.getByText(/This pairing ends at/)).toBeTruthy()
  })

  it('does not take the focus when the dashboard is first drawn', async () => {
    api.pairing.mockResolvedValue(WAITING)
    shown()
    await screen.findByText('Waiting for their phone')
    expect(document.activeElement).toBe(document.body)
  })

  it('asks while it waits for a phone, every few seconds, and stops once there is a code', async () => {
    vi.useFakeTimers()
    api.pairing.mockResolvedValue(WAITING)
    shown()
    await settle()
    await settle()
    expect(screen.getByText('Waiting for their phone')).toBeTruthy()
    await act(() => vi.advanceTimersByTimeAsync(POLL_MS - 1))
    expect(api.pollPairing).not.toHaveBeenCalled()
    await act(() => vi.advanceTimersByTimeAsync(1))
    expect(api.pollPairing).toHaveBeenCalledTimes(1)
    api.pollPairing.mockResolvedValue({ ok: true, pairing: CODE })
    await act(() => vi.advanceTimersByTimeAsync(POLL_MS))
    await settle()
    expect(screen.getByText('Compare the codes')).toBeTruthy()
    const asked = api.pollPairing.mock.calls.length
    await act(() => vi.advanceTimersByTimeAsync(POLL_MS * 5))
    expect(api.pollPairing).toHaveBeenCalledTimes(asked)
  })

  it('stops asking when the screen goes', async () => {
    vi.useFakeTimers()
    api.pairing.mockResolvedValue(WAITING)
    const { unmount } = shown()
    await settle()
    await settle()
    unmount()
    await act(() => vi.advanceTimersByTimeAsync(POLL_MS * 5))
    expect(api.pollPairing).not.toHaveBeenCalled()
  })

  it('closes as cancelled, or as a code on the phone alone, and shows main’s words', async () => {
    api.pairing.mockResolvedValue(JOINED)
    shown()
    fireEvent.click(await screen.findByText('Their phone shows a code, and this computer does not'))
    expect(await screen.findByText('The pairing was closed.')).toBeTruthy()
    expect(api.closePairing).toHaveBeenCalledWith('other-code')
    cleanup()
    api.pairing.mockResolvedValue(WAITING)
    shown()
    fireEvent.click(await screen.findByText('Cancel'))
    await screen.findByText('The pairing was closed.')
    expect(api.closePairing).toHaveBeenLastCalledWith('cancelled')
    expect(screen.getByText('Pair another phone…')).toBeTruthy()
  })

  it('says why a pairing could not be opened', async () => {
    api.openPairing.mockResolvedValue({ ok: false, words: 'A pairing is already open.' })
    shown()
    fireEvent.click(await screen.findByText('Pair a phone…'))
    expect(await screen.findByText('A pairing is already open.')).toBeTruthy()
  })
})

describe('the person’s decision', () => {
  /** Twenty of Pat's check-ins, at 23:30 UTC: already the next day in Tokyo. */
  const days = Array.from({ length: 20 }, (_, i) =>
    session({
      id: `d-${String(i)}`,
      capturedAt: new Date(Date.UTC(2026, 7, 1, 23, 30) + i * 86_400_000).toISOString(),
      timeZone: 'Asia/Tokyo',
    }),
  )

  const atCode = async (): Promise<void> => {
    api.pairing.mockResolvedValue(CODE)
    shown()
    await screen.findByText('Compare the codes')
  }

  it('shows on one screen the code, what they will see, the pain note off, and the date it reaches back to', async () => {
    api.listSessions.mockResolvedValue(days)
    await atCode()
    expect(screen.getByText('apple river 42')).toBeTruthy()
    expect(
      screen.getByText(/the readings, your answers and what the app made of them/).textContent,
    ).toContain('This is Pat’s decision.')
    const pain = screen.getByLabelText('Share the pain note with them') as HTMLInputElement
    expect(pain.checked).toBe(false)
    const start = shareSetStart(days, PAT.id)
    expect(start).not.toBeNull()
    expect(
      await screen.findByText(`Their history would begin on ${dayOf(start!)}`, { exact: false }),
    ).toBeTruthy()
    expect(api.listSessions).toHaveBeenCalledWith(PAT.id)
  })

  it('names the day in the zone the check-in was taken in', () => {
    const late = { capturedAt: '2026-08-06T23:30:00.000Z', timeZone: 'Asia/Tokyo' }
    expect(dayOf(late)).toBe(
      new Date(late.capturedAt).toLocaleDateString(undefined, {
        timeZone: 'Asia/Tokyo',
        day: 'numeric',
        month: 'long',
        year: 'numeric',
      }),
    )
    expect(dayOf(late)).toContain('7')
  })

  it('says nothing from before today is shared when nothing would be sent', async () => {
    await atCode()
    expect(await screen.findByText(/Nothing from before today would be shared/)).toBeTruthy()
  })

  it('cannot approve without a name, or before the date is worked out, or when it could not be', async () => {
    let answer: (records: SessionRecord[]) => void = () => undefined
    api.listSessions.mockReturnValue(new Promise((r) => (answer = r)))
    await atCode()
    const approve = screen.getByText(/The codes match/) as HTMLButtonElement
    type('Their name', 'Ana')
    expect(approve.disabled).toBe(true)
    await act(async () => answer([]))
    expect(approve.disabled).toBe(false)
    type('Their name', '   ')
    expect(approve.disabled).toBe(true)
    cleanup()
    api.listSessions.mockRejectedValue(new Error('no history'))
    await atCode()
    type('Their name', 'Ana')
    await screen.findByText(/could not be worked out just now/)
    expect((screen.getByText(/The codes match/) as HTMLButtonElement).disabled).toBe(true)
  })

  it('asks main to approve with the person, the name and the pain note, and says who was added', async () => {
    await atCode()
    await screen.findByText(/Nothing from before today/)
    type('Their name', '  Ana ')
    fireEvent.click(screen.getByLabelText('Share the pain note with them'))
    fireEvent.click(screen.getByText(/The codes match/))
    expect(await screen.findByText('Added')).toBeTruthy()
    expect(api.approvePairing).toHaveBeenCalledWith({
      personId: PAT.id,
      name: '  Ana ',
      painNote: true,
    })
    expect(
      screen.getByText(/Ana can now see Pat's check-ins, once this computer sends them/),
    ).toBeTruthy()
    expect(api.sharingAccess).toHaveBeenCalledTimes(2)
  })

  it('says a problem with the name under the name, and keeps the step', async () => {
    api.approvePairing.mockResolvedValue({
      ok: false,
      problem: 'taken',
      words: 'That name is taken.',
    })
    await atCode()
    await screen.findByText(/Nothing from before today/)
    type('Their name', 'Ana')
    fireEvent.click(screen.getByText(/The codes match/))
    await screen.findByText('That name is taken.')
    // Under the name, which the field is described by, so a screen reader hears it there.
    const described = screen.getByLabelText('Their name').getAttribute('aria-describedby')
    expect(document.getElementById(described ?? '')?.textContent).toBe('That name is taken.')
    expect(screen.getByText('Compare the codes')).toBeTruthy()
    expect(api.pairing).toHaveBeenCalledTimes(1)
  })

  it('says why nobody was added otherwise, and shows the pairing as main now holds it', async () => {
    api.approvePairing.mockResolvedValue({
      ok: false,
      problem: null,
      words: 'The pairing was closed, and nobody was added.',
    })
    await atCode()
    await screen.findByText(/Nothing from before today/)
    api.pairing.mockResolvedValue({
      step: 'closed',
      words: 'The pairing was closed, and nobody was added.',
    })
    type('Their name', 'Ana')
    fireEvent.click(screen.getByText(/The codes match/))
    expect(await screen.findByText('The pairing was closed')).toBeTruthy()
    // Said in the step, once: not again beneath it (seen in the built app).
    expect(screen.getAllByText('The pairing was closed, and nobody was added.')).toHaveLength(1)
    expect(api.sharingAccess).toHaveBeenCalledTimes(1)
  })

  it('says why nobody was added beneath the step when the pairing is still open', async () => {
    api.approvePairing.mockResolvedValue({
      ok: false,
      problem: null,
      words: 'The relay did not answer.',
    })
    await atCode()
    await screen.findByText(/Nothing from before today/)
    type('Their name', 'Ana')
    fireEvent.click(screen.getByText(/The codes match/))
    expect(await screen.findByText('The relay did not answer.')).toBeTruthy()
    expect(screen.getByText('Compare the codes')).toBeTruthy()
  })

  it('closes as the codes differing', async () => {
    await atCode()
    fireEvent.click(screen.getByText('The codes differ'))
    await screen.findByText('The pairing was closed.')
    expect(api.closePairing).toHaveBeenCalledWith('codes-differ')
    expect(api.approvePairing).not.toHaveBeenCalled()
  })
})

describe('words', () => {
  it('groups a pairing’s id in fives', () => {
    expect(grouped('ABCDE12345')).toBe('ABCDE 12345')
  })
})
