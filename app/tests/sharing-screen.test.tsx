// @vitest-environment jsdom
import { useCallback, useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import type { SessionRecord } from '@kinvue/core/session/types'
import { shareSetStart } from '@kinvue/core/share'
import { session } from '../../core/tests/helpers'
import SharingSettings, {
  grouped,
  POLL_MS,
} from '@renderer/components/SharingSettings'
import { CARD_ASK_MS, CARD_RETRY_MS, CardUsed, useRecoveryCard } from '@renderer/components/RecoveryCard'
import { UNREACHABLE } from '@renderer/components/access'
import type { PersonShown } from '../shared/people'
import { checkPersonSized, expectPersonSized } from './person-sized'
import {
  type AccessNow,
  type ApprovalAsked,
  type CardNow,
  type CardResult,
  type ApproveResult,
  dayOf,
  FETCHED_CUT,
  FETCHED_MEANS,
  type FetchedNow,
  type KeptViewer,
  momentOf,
  type PairingCloses,
  type PairingResult,
  type PairingShown,
  type ForgetResult,
  type RelayNote,
  type RemoveResult,
  type SetUpResult,
  type SharingStatus,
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
const CODE: PairingShown = {
  ...WAITING,
  step: 'code',
  code: 'apple river 42',
  kept: null,
} as PairingShown
/** Ana, as main kept her once the person said yes. */
const ANA: KeptViewer = { name: 'Ana', painNote: true }

let api: ReturnType<typeof stand>
let onChanged: ReturnType<typeof vi.fn<() => void>>
let onDone: ReturnType<typeof vi.fn<(result: CardResult) => void>>
function stand() {
  return {
    sharingStatus: vi.fn<() => Promise<SharingStatus>>(() => Promise.resolve(READY)),
    setRelay: vi.fn<(typed: string) => Promise<SetUpResult>>(),
    enrolDevice: vi.fn<(typed: string) => Promise<SetUpResult>>(),
    sharingAccess: vi.fn<() => Promise<AccessNow>>(() =>
      Promise.resolve({ known: true, over: false, offers: [], viewers: [] }),
    ),
    sharingFetched: vi.fn<() => Promise<FetchedNow>>(() =>
      Promise.resolve({ known: true, readAt: 0, viewers: [] }),
    ),
    pairing: vi.fn<() => Promise<PairingShown>>(() => Promise.resolve({ step: 'none' })),
    openPairing: vi.fn<() => Promise<PairingResult>>(() =>
      Promise.resolve({ ok: true, pairing: WAITING }),
    ),
    pollPairing: vi.fn<() => Promise<PairingResult>>(() =>
      Promise.resolve({ ok: true, pairing: WAITING }),
    ),
    approvePairing: vi.fn<(asked: ApprovalAsked) => Promise<ApproveResult>>(() =>
      Promise.resolve({ ok: true, pairing: { step: 'confirmed' }, kept: ANA }),
    ),
    closePairing: vi.fn<(reason: PairingCloses) => Promise<PairingResult>>(() =>
      Promise.resolve({ ok: true, pairing: { step: 'closed', words: 'The pairing was closed.' } }),
    ),
    listSessions: vi.fn<(personId: string) => Promise<SessionRecord[]>>(() => Promise.resolve([])),
    removeViewer: vi.fn<(shareId: string) => Promise<RemoveResult>>(() =>
      Promise.resolve({ ok: true, ended: true }),
    ),
    recoveryCard: vi.fn<() => Promise<CardNow>>(() => Promise.resolve({ step: 'not-set-up' })),
    makeRecoveryCard: vi.fn<() => Promise<CardResult>>(),
    cancelRecoveryCard: vi.fn<() => Promise<CardResult>>(),
    useRecoveryCard: vi.fn<() => Promise<void>>(() => Promise.resolve()),
    clearEnded: vi.fn<() => Promise<ForgetResult>>(() => Promise.resolve({ ok: true })),
    startSharingAgain: vi.fn<() => Promise<SetUpResult>>(),
    closeDisagreed: vi.fn<() => Promise<void>>(() => Promise.resolve()),
    forgetViewer: vi.fn<(shareId: string) => Promise<ForgetResult>>(() => Promise.resolve({ ok: true })),
  }
}

beforeEach(() => {
  api = stand()
  onChanged = vi.fn<() => void>()
  onDone = vi.fn<(result: CardResult) => void>()
  Object.defineProperty(window, 'kinvue', { configurable: true, value: api })
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})
afterEach(() => {
  try {
    // Whatever a test here leaves drawn is at the person's sizes (KV-355).
    checkPersonSized(document.body)
  } finally {
    cleanup()
  }
  vi.useRealTimers()
  vi.restoreAllMocks()
})

/** The section as the dashboard holds it: a change it makes is counted, and handed back. */
function Page({ people, more = 0 }: { people: PersonShown[]; more?: number }) {
  const [changes, setChanges] = useState(0)
  const changed = useCallback(() => {
    onChanged()
    setChanges((n) => n + 1)
  }, [])
  const card = useRecoveryCard()
  return (
    <>
      <CardUsed asked={card} onDone={onDone} />
      <SharingSettings people={people} changes={changes + more} onChanged={changed} card={card} />
    </>
  )
}
const shown = (people: PersonShown[] = [PAT]): ReturnType<typeof render> =>
  render(<Page people={people} />)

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

  it('says, where sharing was started again, what phones from before keep, and why the relay may give no token (KV-357)', async () => {
    api.sharingStatus.mockResolvedValue({ step: 'no-relay', startedAgain: true })
    const { unmount } = shown()
    await settle()
    screen.getByText(/starting again on this computer\. Phones that had access before keep the check-ins/)
    // It is not known that nobody can: a phone from before may hold them.
    expect(screen.queryByText(/Nobody else can see/)).toBeNull()
    screen.getByLabelText("The relay's address")
    unmount()
    api.sharingStatus.mockResolvedValue({ step: 'not-enrolled', address: RELAY, startedAgain: true })
    const again = shown()
    await settle()
    screen.getByText(/gives no token until a recovery card has been used and its 72 hours are over/)
    screen.getByLabelText('Enrolment token')
    again.unmount()
    api.sharingStatus.mockResolvedValue({ step: 'not-enrolled', address: RELAY })
    shown()
    await settle()
    expect(screen.queryByText(/72 hours/)).toBeNull()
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

  it('reads who has access and any pairing held when keeping a relay finds it ready (review of #299)', async () => {
    api.sharingStatus.mockResolvedValueOnce({ step: 'no-relay' })
    api.setRelay.mockResolvedValue({ ok: true, status: READY })
    api.pairing.mockResolvedValue(WAITING)
    shown()
    await screen.findByLabelText("The relay's address")
    type("The relay's address", RELAY)
    fireEvent.click(screen.getByText('Keep this relay'))
    expect(await screen.findByText('Nobody yet.')).toBeTruthy()
    expect(await screen.findByRole('heading', { name: 'Waiting for their phone' })).toBeTruthy()
  })

  it('says who has access could not be asked, and still where sharing stands, when only that read fails (review of #299)', async () => {
    api.sharingAccess.mockRejectedValue(new Error('no answer'))
    shown()
    expect(await screen.findByText(/Who has access could not be asked just now/)).toBeTruthy()
    expect(screen.getByText(`Sharing goes through your household's relay at ${RELAY}.`)).toBeTruthy()
    expect(screen.queryByText(UNREACHABLE)).toBeNull()
    expect(screen.getByText('Pair a phone…')).toBeTruthy()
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
  const viewer = (shareId: string, name: string) => ({
    shareId,
    personId: PAT.id,
    name,
    painNote: false,
    approvedAt: '2026-12-01T10:00:00.000Z',
    ending: false,
  })

  it('lists each viewer, whose check-ins, the pain note and since when, and says what it is not', async () => {
    api.sharingAccess.mockResolvedValue({
      known: true, over: false,
      offers: [],
      viewers: [
        {
          shareId: 's1',
          personId: PAT.id,
          name: 'Ana',
          painNote: true,
          approvedAt: '2026-12-01T10:00:00.000Z',
          ending: false,
        },
        {
          shareId: 's2',
          personId: PAT.id,
          name: 'Ben',
          painNote: false,
          approvedAt: '2026-12-02T10:00:00.000Z',
          ending: false,
        },
      ],
    })
    shown()
    const ana = await screen.findByText(/^Ana:/)
    expect(ana.textContent).toContain("Pat's check-ins, with the pain note, since")
    expect(screen.getByText(/^Ben:/).textContent).toContain('without the pain note')
    // Check-ins are sent since #305: the list says so, and no longer that they are not.
    expect(screen.getByText(/Each new check-in is sent, through the relay, to everyone listed/)).toBeTruthy()
    expect(screen.queryByText(/No check-in is sent/)).toBeNull()
    // The dashboard's word for that line, and no third one (review of #312).
    expect(screen.getByText(/it says whether each phone has collected it/)).toBeTruthy()
    expect(screen.queryByText(/cannot be done from here yet/)).toBeNull()
  })

  it('says when the list was last shown after a check-in, and when next, for each person (KV-313)', async () => {
    const offer = { last: '2026-12-01T10:00:00.000Z', next: '2026-12-29T10:00:00.000Z', due: false, show: false }
    api.sharingAccess.mockResolvedValue({
      known: true, over: false,
      offers: [{ personId: PAT.id, ...offer }],
      viewers: [viewer('s1', 'Ana')],
    })
    shown()
    const said = await screen.findByText(/^This list was last shown/)
    expect(said.textContent).toContain(`a check-in of Pat's on ${dayOf({ capturedAt: offer.last })}`)
    expect(said.textContent).toContain(`from ${dayOf({ capturedAt: offer.next })}`)
  })

  it('reads the list again when it changed elsewhere on the page, and says when it changed here (KV-313)', async () => {
    api.sharingAccess
      .mockResolvedValueOnce({ known: true, over: false, offers: [], viewers: [viewer('s1', 'Ana'), viewer('s2', 'Ben')] })
      .mockResolvedValue({ known: true, over: false, offers: [], viewers: [viewer('s2', 'Ben')] })
    const { rerender } = shown()
    await screen.findByText(/^Ana:/)
    expect(onChanged).not.toHaveBeenCalled()
    rerender(<Page people={[PAT]} more={1} />)
    await vi.waitFor(() => expect(screen.queryByText(/^Ana:/)).toBeNull())
    expect(onChanged).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Remove Ben…' }))
    await vi.waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1))
  })

  it('draws the latest read of the list, whichever is answered last (review of #314)', async () => {
    let early = (_: AccessNow): void => undefined
    api.sharingAccess
      .mockReturnValueOnce(new Promise((done) => (early = done)))
      .mockResolvedValue({ known: true, over: false, offers: [], viewers: [viewer('s2', 'Ben')] })
    const { rerender } = shown()
    await vi.waitFor(() => expect(api.sharingAccess).toHaveBeenCalledTimes(1))
    // Ana removed elsewhere on the page, while the first read is still out.
    rerender(<Page people={[PAT]} more={1} />)
    await vi.waitFor(() => expect(api.sharingAccess).toHaveBeenCalledTimes(2))
    await act(async () => {
      early({ known: true, over: false, offers: [], viewers: [viewer('s1', 'Ana'), viewer('s2', 'Ben')] })
      await Promise.resolve()
    })
    expect(await screen.findByText(/^Ben:/)).toBeTruthy()
    expect(screen.queryByText(/^Ana:/)).toBeNull()
  })

  it('removes a viewer through main, says so, asks again who has access, and keeps the focus on the list (KV-300)', async () => {
    api.sharingAccess
      .mockResolvedValueOnce({ known: true, over: false, offers: [], viewers: [viewer('s1', 'Ana')] })
      .mockResolvedValue({ known: true, over: false, offers: [], viewers: [] })
    shown()
    const remove = await screen.findByRole('button', { name: 'Remove Ana…' })
    remove.focus()
    fireEvent.click(remove)
    expect(await screen.findByText('Ana no longer has access.')).toBeTruthy()
    expect(api.removeViewer).toHaveBeenCalledWith('s1')
    expect(await screen.findByText('Nobody yet.')).toBeTruthy()
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Who has access' }))
  })

  it('lists one the relay has not answered for as being removed, never as gone, and asks it again (KV-300)', async () => {
    api.removeViewer.mockResolvedValueOnce({ ok: true, ended: false })
    api.sharingAccess
      .mockResolvedValueOnce({ known: true, over: false, offers: [], viewers: [viewer('s1', 'Ana')] })
      .mockResolvedValue({ known: true, over: false, offers: [], viewers: [{ ...viewer('s1', 'Ana'), ending: true }] })
    shown()
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Ana…' }))
    expect(await screen.findByText(/Nothing more will be sent to Ana. The relay has not ended their share yet/)).toBeTruthy()
    expect(await screen.findByText(/^Ana: being removed/)).toBeTruthy()
    const again = screen.getByRole('button', { name: 'Finish removing Ana' })
    expect(again.textContent).toBe('Finish removing')
    fireEvent.click(again)
    expect(await screen.findByText('Ana no longer has access.')).toBeTruthy()
    expect(api.removeViewer).toHaveBeenLastCalledWith('s1')
  })

  it('offers taking one being removed off without the relay, through main, and says what it left (review of #301)', async () => {
    api.sharingAccess
      .mockResolvedValueOnce({ known: true, over: false, offers: [], viewers: [{ ...viewer('s1', 'Ana'), ending: true }] })
      .mockResolvedValue({ known: true, over: false, offers: [], viewers: [] })
    shown()
    fireEvent.click(await screen.findByRole('button', { name: 'Take Ana off this list without the relay…' }))
    expect(await screen.findByText('Ana is off this list. The relay did not confirm that their share ended.')).toBeTruthy()
    expect(api.forgetViewer).toHaveBeenCalledWith('s1')
    expect(api.removeViewer).not.toHaveBeenCalled()
    expect(await screen.findByText('Nobody yet.')).toBeTruthy()
  })

  it('offers taking off without the relay only for one being removed, and says a refusal in main’s words', async () => {
    api.sharingAccess.mockResolvedValue({
      known: true, over: false,
      offers: [],
      viewers: [viewer('s1', 'Ana'), { ...viewer('s2', 'Ben'), ending: true }],
    })
    api.forgetViewer.mockResolvedValueOnce({ ok: false, words: 'Nobody was taken off the list: it was not confirmed.' })
    shown()
    expect(await screen.findByRole('button', { name: 'Take Ben off this list without the relay…' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Take Ana off/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Take Ben off this list without the relay…' }))
    expect(await screen.findByText('Nobody was taken off the list: it was not confirmed.')).toBeTruthy()
  })

  it('says main’s words when nobody was removed, and that it could not ask when the call threw', async () => {
    api.sharingAccess.mockResolvedValue({ known: true, over: false, offers: [], viewers: [viewer('s1', 'Ana')] })
    api.removeViewer.mockResolvedValueOnce({ ok: false, words: 'Nobody was removed: it was not confirmed.' })
    shown()
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Ana…' }))
    expect(await screen.findByText('Nobody was removed: it was not confirmed.')).toBeTruthy()
    api.removeViewer.mockRejectedValueOnce(new Error('no handler'))
    fireEvent.click(screen.getByRole('button', { name: 'Remove Ana…' }))
    expect(await screen.findByText(UNREACHABLE)).toBeTruthy()
  })

  it('lists who has access, and lets a removal start, while the relay cannot be reached (KV-300)', async () => {
    api.sharingStatus.mockResolvedValue({ step: 'unreachable', address: RELAY, words: 'The relay did not answer.' })
    api.sharingAccess.mockResolvedValue({ known: true, over: false, offers: [], viewers: [viewer('s1', 'Ana')] })
    shown()
    expect(await screen.findByRole('button', { name: 'Remove Ana…' })).toBeTruthy()
    // No pairing without the relay.
    expect(screen.queryByText('Pair a phone…')).toBeNull()
  })

  it.each([
    { step: 'not-offered', why: 'more-than-one', words: 'More than one person takes readings here.' },
    { step: 'will-not-open', words: 'The relay address was kept by another build.' },
  ] as const)('lists who has access, with Remove, where sharing is $step (review of #301)', async (status) => {
    api.sharingStatus.mockResolvedValue(status)
    api.sharingAccess.mockResolvedValue({ known: true, over: false, offers: [], viewers: [viewer('s1', 'Ana')] })
    shown()
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Ana…' }))
    expect(await screen.findByText('Ana no longer has access.')).toBeTruthy()
    expect(api.removeViewer).toHaveBeenCalledWith('s1')
  })

  it('draws no list where sharing is not set up and nobody is on it', async () => {
    api.sharingStatus.mockResolvedValue({ step: 'no-relay' })
    shown()
    expect(await screen.findByText("The relay's address")).toBeTruthy()
    expect(screen.queryByRole('heading', { name: 'Who has access' })).toBeNull()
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

describe('when each phone fetched check-ins (KV-311)', () => {
  const ana = {
    shareId: 's1',
    personId: PAT.id,
    name: 'Ana',
    painNote: false,
    approvedAt: '2026-12-01T10:00:00.000Z',
    ending: false,
  }
  const ben = { ...ana, shareId: 's2', name: 'Ben' }
  const at = (day: number): number => new Date(2026, 11, day, 9, 5).getTime()
  const known = (viewers: Extract<FetchedNow, { known: true }>['viewers']): FetchedNow => ({
    known: true,
    readAt: at(27),
    viewers,
  })
  beforeEach(() => {
    api.sharingAccess.mockResolvedValue({ known: true, over: false, offers: [], viewers: [ana, ben] })
  })

  it('says it under each viewer, each time to open, and what the times are not', async () => {
    api.sharingFetched.mockResolvedValue(
      known([
        { shareId: 's2', times: [], mayBeCut: false },
        { shareId: 's1', times: [at(24), at(26)], mayBeCut: false },
      ]),
    )
    shown()
    const last = await screen.findByText(/^Ana's phone last fetched check-ins on .*26/)
    expect(last.closest('li')?.textContent).toContain('Ana:')
    const none = screen.getByText(/^The relay has no record of Ben's phone/)
    expect(none.closest('li')?.textContent).toContain('Ben:')
    const each = screen.getByText(/^Each time Ana's phone fetched check-ins in the last 30 days \(2\)$/)
    expect(each.closest('details')?.querySelectorAll('li')).toHaveLength(2)
    expect(screen.queryByText(/^Each time Ben's phone/)).toBeNull()
    expect(screen.getByText(FETCHED_MEANS, { exact: false })).toBeTruthy()
    expect(screen.queryByText(FETCHED_CUT)).toBeNull()
  })

  it('says when earlier times may be missing', async () => {
    api.sharingFetched.mockResolvedValue(known([{ shareId: 's1', times: [at(26)], mayBeCut: true }]))
    shown()
    expect(await screen.findByText(FETCHED_CUT)).toBeTruthy()
  })

  it('says it is not known, in main’s words or its own, and never that nobody fetched', async () => {
    api.sharingFetched.mockResolvedValueOnce({ known: false, words: 'The relay could not say.' })
    shown()
    expect(await screen.findByText('The relay could not say.')).toBeTruthy()
    expect(screen.queryByText(/has no record/)).toBeNull()
    api.sharingFetched.mockRejectedValueOnce(new Error('no handler'))
    fireEvent.click(screen.getByRole('button', { name: 'Ask again when each phone last fetched check-ins' }))
    expect(await screen.findByText(/could not be asked just now/)).toBeTruthy()
    expect(screen.queryByText(/has no record/)).toBeNull()
  })

  it('lists who has access, with Remove, while the relay has yet to answer', async () => {
    api.sharingFetched.mockReturnValue(new Promise(() => undefined))
    shown()
    expect(await screen.findByRole('button', { name: 'Remove Ana…' })).toBeTruthy()
    expect(screen.getByText(/^Asking the relay when each phone/)).toBeTruthy()
  })

  it('keeps the last answer, and a list of times open, while it asks again, and says so (review of #312)', async () => {
    let answer = (_: FetchedNow): void => undefined
    api.sharingFetched
      .mockResolvedValueOnce(known([{ shareId: 's1', times: [at(24)], mayBeCut: false }]))
      .mockReturnValueOnce(new Promise((done) => (answer = done)))
    shown()
    const each = (await screen.findByText(/^Each time Ana's phone/)).closest('details')
    if (each === null) throw new Error('no list of times')
    each.open = true
    const again = screen.getByRole<HTMLButtonElement>('button', {
      name: 'Ask again when each phone last fetched check-ins',
    })
    fireEvent.click(again)
    expect(again.disabled).toBe(true)
    expect(screen.getByText(/^Asking the relay .* Until it answers, this is as the relay had it at/)).toBeTruthy()
    expect(each.isConnected && each.open).toBe(true)
    await act(async () => {
      answer(known([{ shareId: 's1', times: [at(24), at(26)], mayBeCut: false }]))
      await Promise.resolve()
    })
    expect(again.disabled).toBe(false)
    expect(each.isConnected && each.open).toBe(true)
    expect(each.querySelectorAll('li')).toHaveLength(2)
    expect(screen.getByText(/^As the relay had it at/)).toBeTruthy()
  })

  it('says one listed since the last answer is not known, never nothing (review of #312)', async () => {
    api.sharingFetched.mockResolvedValue(known([{ shareId: 's1', times: [at(26)], mayBeCut: false }]))
    shown()
    const ben2 = await screen.findByText(/^The relay has not said yet when Ben's phone last fetched/)
    expect(ben2.closest('li')?.textContent).toContain('Ben:')
    expect(screen.getByText(/^Ana's phone last fetched/)).toBeTruthy()
  })

  it('asks once for a list, again when who is on it changes, and drops the answer to the first', async () => {
    let first = (_: FetchedNow): void => undefined
    api.sharingFetched
      .mockReturnValueOnce(new Promise((done) => (first = done)))
      .mockResolvedValueOnce(known([{ shareId: 's2', times: [at(26)], mayBeCut: false }]))
    api.sharingAccess
      .mockResolvedValueOnce({ known: true, over: false, offers: [], viewers: [ana, ben] })
      .mockResolvedValue({ known: true, over: false, offers: [], viewers: [ben] })
    shown()
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Ana…' }))
    expect(await screen.findByText(/^Ben's phone last fetched/)).toBeTruthy()
    expect(api.sharingFetched).toHaveBeenCalledTimes(2)
    await act(async () => {
      first(known([{ shareId: 's2', times: [], mayBeCut: false }]))
      await Promise.resolve()
    })
    expect(screen.getByText(/^Ben's phone last fetched/)).toBeTruthy()
  })

  it('asks the relay nothing while nobody has access', async () => {
    api.sharingAccess.mockResolvedValue({ known: true, over: false, offers: [], viewers: [] })
    shown()
    expect(await screen.findByText('Nobody yet.')).toBeTruthy()
    expect(api.sharingFetched).not.toHaveBeenCalled()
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
    const pair = await screen.findByText('Pair a phone…')
    // Clicking a button focuses it in Chromium, not in jsdom.
    pair.focus()
    fireEvent.click(pair)
    const heading = await screen.findByRole('heading', { name: 'Waiting for their phone' })
    expect(document.activeElement).toBe(heading)
    expect(screen.getByText(RELAY)).toBeTruthy()
    expect(screen.getByText('ABCDE 12345')).toBeTruthy()
    expect(screen.getByText(/This pairing ends at/)).toBeTruthy()
  })

  it('does not take the focus when the dashboard is first drawn', async () => {
    api.pairing.mockResolvedValue(WAITING)
    shown()
    await screen.findByRole('heading', { name: 'Waiting for their phone' })
    expect(document.activeElement).toBe(document.body)
  })

  it('draws a held pairing at its own step first, whatever order main answers in, so says nothing (review of #299)', async () => {
    let access: (a: AccessNow) => void = () => undefined
    api.sharingAccess.mockReturnValue(new Promise((r) => (access = r)))
    api.pairing.mockResolvedValue(WAITING)
    shown()
    await settle()
    await act(async () => access({ known: true, over: false, offers: [], viewers: [] }))
    expect(await screen.findByRole('heading', { name: 'Waiting for their phone' })).toBeTruthy()
    // Nothing moved: neither focused nor said.
    expect(document.activeElement).toBe(document.body)
    expect(screen.queryAllByText('Waiting for their phone')).toHaveLength(1)
  })

  it('says a step a poll brings, and leaves the focus, while the person is working elsewhere (review of #299)', async () => {
    vi.useFakeTimers()
    api.pairing.mockResolvedValue(WAITING)
    shown()
    await settle()
    await settle()
    // Someone renaming a person, up the dashboard.
    const elsewhere = document.body.appendChild(document.createElement('input'))
    elsewhere.focus()
    api.pollPairing.mockResolvedValue({ ok: true, pairing: JOINED })
    await act(() => vi.advanceTimersByTimeAsync(POLL_MS))
    await settle()
    expect(screen.getByRole('heading', { name: 'Their phone has joined' })).toBeTruthy()
    expect(document.activeElement).toBe(elsewhere)
    // Said instead, in a live region of its own.
    const said = screen.getAllByText('Their phone has joined').find((e) => e.tagName === 'P')
    expect(said?.getAttribute('aria-live')).toBe('polite')
    elsewhere.remove()
  })

  it('moves the focus with a step a poll brings while the person is working here', async () => {
    vi.useFakeTimers()
    api.pairing.mockResolvedValue(WAITING)
    shown()
    await settle()
    await settle()
    screen.getByText('Cancel').focus()
    api.pollPairing.mockResolvedValue({ ok: true, pairing: JOINED })
    await act(() => vi.advanceTimersByTimeAsync(POLL_MS))
    await settle()
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Their phone has joined' }))
  })

  it('asks while the pairing is open, every few seconds, the code included, and stops once it is not (review of #299)', async () => {
    vi.useFakeTimers()
    api.pairing.mockResolvedValue(WAITING)
    shown()
    await settle()
    await settle()
    expect(screen.getByRole('heading', { name: 'Waiting for their phone' })).toBeTruthy()
    await act(() => vi.advanceTimersByTimeAsync(POLL_MS - 1))
    expect(api.pollPairing).not.toHaveBeenCalled()
    await act(() => vi.advanceTimersByTimeAsync(1))
    expect(api.pollPairing).toHaveBeenCalledTimes(1)
    api.pollPairing.mockResolvedValue({ ok: true, pairing: CODE })
    await act(() => vi.advanceTimersByTimeAsync(POLL_MS))
    await settle()
    expect(screen.getByRole('heading', { name: 'Compare the codes' })).toBeTruthy()
    // Still asked at the code, and the name being typed is not drawn again.
    type('Their name', 'An')
    const atCode = api.pollPairing.mock.calls.length
    await act(() => vi.advanceTimersByTimeAsync(POLL_MS * 2))
    await settle()
    expect(api.pollPairing).toHaveBeenCalledTimes(atCode + 2)
    expect((screen.getByLabelText('Their name') as HTMLInputElement).value).toBe('An')
    // Closed by the relay, at the code: seen before anyone approves.
    api.pollPairing.mockResolvedValue({ ok: true, pairing: { step: 'closed', words: 'The pairing ended.' } })
    await act(() => vi.advanceTimersByTimeAsync(POLL_MS))
    await settle()
    expect(screen.getByText('The pairing ended.')).toBeTruthy()
    const asked = api.pollPairing.mock.calls.length
    await act(() => vi.advanceTimersByTimeAsync(POLL_MS * 5))
    expect(api.pollPairing).toHaveBeenCalledTimes(asked)
  })

  it('clears what a poll said once the next moves on, and says when one could not ask at all (review of #299)', async () => {
    vi.useFakeTimers()
    api.pairing.mockResolvedValue(WAITING)
    shown()
    await settle()
    await settle()
    api.pollPairing.mockResolvedValueOnce({ ok: false, words: 'The relay said no.' })
    await act(() => vi.advanceTimersByTimeAsync(POLL_MS))
    await settle()
    expect(screen.getByText('The relay said no.')).toBeTruthy()
    api.pollPairing.mockResolvedValueOnce({ ok: true, pairing: JOINED })
    await act(() => vi.advanceTimersByTimeAsync(POLL_MS))
    await settle()
    expect(screen.queryByText('The relay said no.')).toBeNull()
    api.pollPairing.mockRejectedValueOnce(new Error('no handler'))
    await act(() => vi.advanceTimersByTimeAsync(POLL_MS))
    await settle()
    expect(screen.getByText(UNREACHABLE)).toBeTruthy()
    api.pollPairing.mockResolvedValueOnce({ ok: true, pairing: JOINED })
    await act(() => vi.advanceTimersByTimeAsync(POLL_MS))
    await settle()
    expect(screen.queryByText(UNREACHABLE)).toBeNull()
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
    await screen.findByRole('heading', { name: 'Compare the codes' })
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
    expect(screen.getByText(/If you choose it, any already written in their history are shared too\./)).toBeTruthy()
    // The code compared, the name, the box to tick and its label, and each button (KV-355).
    expectPersonSized(document.body)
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
    expect(screen.queryByText(/any already written/)).toBeNull()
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
    // Named from main's answer, as kept, never from the field (review of #299): told apart
    // here by a name the field never held.
    api.approvePairing.mockResolvedValue({
      ok: true,
      pairing: { step: 'confirmed' },
      kept: { name: 'Ana as kept', painNote: true },
    })
    await atCode()
    await screen.findByText(/Nothing from before today/)
    type('Their name', '  Ana ')
    fireEvent.click(screen.getByLabelText('Share the pain note with them'))
    fireEvent.click(screen.getByText(/The codes match/))
    expect(await screen.findByRole('heading', { name: 'Added' })).toBeTruthy()
    expect(api.approvePairing).toHaveBeenCalledWith({
      personId: PAT.id,
      name: '  Ana ',
      painNote: true,
    })
    expect(
      screen.getByText(/Ana as kept can now see Pat's check-ins, once this computer sends them/),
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
    expect(screen.getByRole('heading', { name: 'Compare the codes' })).toBeTruthy()
    expect(api.pairing).toHaveBeenCalledTimes(1)
  })

  it('shows the viewer main kept, not the fields, once yes is said and the relay has not answered (review of #299)', async () => {
    // Kept, and the confirmation unanswered: the code stays, and says who is kept.
    api.approvePairing.mockResolvedValue({
      ok: true,
      pairing: { ...CODE, kept: ANA } as PairingShown,
      kept: ANA,
    })
    await atCode()
    await screen.findByText(/Nothing from before today/)
    type('Their name', 'Ana')
    fireEvent.click(screen.getByLabelText('Share the pain note with them'))
    fireEvent.click(screen.getByText(/The codes match/))
    expect(await screen.findByText(/Ana is kept, with the pain note. The relay has not answered yet/)).toBeTruthy()
    const name = screen.getByLabelText('Their name') as HTMLInputElement
    const pain = screen.getByLabelText('Share the pain note with them') as HTMLInputElement
    expect(name.readOnly).toBe(true)
    expect(pain.disabled).toBe(true)
    // Whatever is typed now, what is sent again, and shown, is who was kept.
    type('Their name', 'Bob')
    expect(name.value).toBe('Ana')
    expect(pain.checked).toBe(true)
    // This time the relay answers: who was added is named as kept, never as typed since.
    api.approvePairing.mockResolvedValue({ ok: true, pairing: { step: 'confirmed' }, kept: ANA })
    fireEvent.click(screen.getByText('Confirm again'))
    await settle()
    expect(api.approvePairing).toHaveBeenLastCalledWith({ personId: PAT.id, name: 'Ana', painNote: true })
    expect(await screen.findByText(/Ana can now see Pat's check-ins/)).toBeTruthy()
  })

  it('names who was added as main kept them when a poll finds the relay took them (review of #299)', async () => {
    vi.useFakeTimers()
    api.pairing.mockResolvedValue({ ...CODE, kept: ANA } as PairingShown)
    shown()
    await settle()
    await settle()
    api.pollPairing.mockResolvedValue({ ok: true, pairing: { step: 'confirmed' } })
    await act(() => vi.advanceTimersByTimeAsync(POLL_MS))
    await settle()
    expect(screen.getByText(/Ana can now see Pat's check-ins/)).toBeTruthy()
    expect(api.sharingAccess).toHaveBeenCalledTimes(2)
    expect(api.approvePairing).not.toHaveBeenCalled()
  })

  it('says when the pairing ends while the codes are compared', async () => {
    await atCode()
    expect(screen.getByText(/This pairing ends at/).textContent).toContain(
      new Date(WAITING.step === 'waiting' ? WAITING.expiresAt : 0).toLocaleTimeString(undefined, {
        hour: 'numeric',
        minute: '2-digit',
      }),
    )
  })

  it('shows who is kept for a pairing held in main when the screen is drawn again', async () => {
    api.pairing.mockResolvedValue({ ...CODE, kept: { name: 'Ana', painNote: false } } as PairingShown)
    shown()
    expect(await screen.findByText(/Ana is kept, without the pain note/)).toBeTruthy()
    expect((screen.getByLabelText('Their name') as HTMLInputElement).value).toBe('Ana')
    expect(screen.getByText('Confirm again')).toBeTruthy()
  })

  it.each(['keys-held', 'keys-removed'] as const)('says %s as the pairing’s, not as a problem with the name (review of #299)', async (problem) => {
    const words = 'Those keys are already known to this computer, so it was not added again.'
    api.approvePairing.mockResolvedValue({ ok: false, problem, words })
    await atCode()
    await screen.findByText(/Nothing from before today/)
    type('Their name', 'Ana')
    fireEvent.click(screen.getByText(/The codes match/))
    await screen.findByText(words)
    const described = screen.getByLabelText('Their name').getAttribute('aria-describedby')
    expect(document.getElementById(described ?? '')?.textContent).not.toBe(words)
    expect(screen.getByRole('heading', { name: 'Compare the codes' })).toBeTruthy()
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
    expect(await screen.findByRole('heading', { name: 'The pairing was closed' })).toBeTruthy()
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
    expect(screen.getByRole('heading', { name: 'Compare the codes' })).toBeTruthy()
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

describe('the recovery card (KV-340)', () => {
  const AT = new Date(2026, 11, 28, 9, 0).getTime()
  const USED = { step: 'used', at: AT, endsAt: Date.now() + 71 * 60 * 60 * 1000 } satisfies CardNow
  const top = (): HTMLElement => screen.getByRole('region', { name: 'A recovery card was used' })
  const noTop = (): void =>
    expect(screen.queryByRole('region', { name: 'A recovery card was used' })).toBeNull()
  const button = (name: string | RegExp): HTMLElement => screen.getByRole('button', { name })

  it('is not said to be there or not until there is a relay to ask', async () => {
    shown()
    await settle()
    expect(api.recoveryCard).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('heading', { name: 'Recovery card' })).toBeNull()
  })

  it.each([
    [{ step: 'none', unfinished: null }, /There is no recovery card\./, 'Make a recovery card…'],
    [{ step: 'made', unfinished: null }, /A recovery card has been made\./, 'Make a new card…'],
    [{ step: 'none', unfinished: Date.now() + 60_000 }, /nobody has its code yet/, 'Finish making the card'],
    [{ step: 'made', unfinished: Date.now() + 60_000 }, /nobody has its code yet/, 'Finish making the card'],
  ] as Array<[CardNow, RegExp, string]>)('says where it stands and offers one: %o', async (now, words, offer) => {
    api.recoveryCard.mockResolvedValue(now)
    shown()
    await settle()
    expect(document.body.textContent).toMatch(words)
    button(offer)
    noTop()
  })

  it('makes one, says what main said, and asks again where it stands', async () => {
    api.recoveryCard.mockResolvedValueOnce({ step: 'none', unfinished: null })
    api.recoveryCard.mockResolvedValue({ step: 'made', unfinished: null })
    api.makeRecoveryCard.mockResolvedValue({ ok: true, words: 'The card is in a window of its own.' })
    shown()
    await settle()
    fireEvent.click(button('Make a recovery card…'))
    expect(button('Make a recovery card…').hasAttribute('disabled')).toBe(true)
    await settle()
    screen.getByText('The card is in a window of its own.')
    button('Make a new card…')
  })

  it('says so when main could not be reached, claiming nothing was made', async () => {
    api.recoveryCard.mockResolvedValue({ step: 'none', unfinished: null })
    api.makeRecoveryCard.mockRejectedValue(new Error('gone'))
    shown()
    await settle()
    fireEvent.click(button('Make a recovery card…'))
    await settle()
    screen.getByText(UNREACHABLE)
  })

  it('never says there is none when it is not known, and asks again', async () => {
    api.recoveryCard.mockRejectedValueOnce(new Error('gone'))
    api.recoveryCard.mockResolvedValue({ step: 'none', unfinished: null })
    shown()
    await settle()
    expect(document.body.textContent).toContain('could not be asked just now')
    expect(document.body.textContent).not.toContain('There is no recovery card')
    fireEvent.click(button('Ask again about the recovery card'))
    await settle()
    expect(document.body.textContent).toContain('There is no recovery card')
  })

  it('says one was used and when sharing ends, and cancels it, handing on what main said', async () => {
    api.recoveryCard.mockResolvedValueOnce(USED)
    api.recoveryCard.mockResolvedValue({ step: 'none', unfinished: null })
    api.cancelRecoveryCard.mockResolvedValue({ ok: true, words: 'Cancelled.' })
    shown()
    await settle()
    expect(top().querySelector('[aria-live]')?.textContent).toBe(
      `A recovery card was used on ${momentOf(USED.at)}. Sharing ends for everyone on ` +
        `${momentOf(USED.endsAt)}, unless it is cancelled here.`,
    )
    expect(screen.queryByRole('button', { name: /Make a/ })).toBeNull()
    fireEvent.click(within(top()).getByRole('button', { name: 'Cancel, and go on sharing…' }))
    await settle()
    expect(onDone).toHaveBeenCalledWith({ ok: true, words: 'Cancelled.' })
    noTop()
  })

  // Review of #341: with no answer to the ask after it, the line stayed up beside "Cancelled."
  it('stops saying one was used as soon as it is cancelled, whatever the ask after it comes to', async () => {
    api.recoveryCard.mockResolvedValueOnce(USED)
    api.recoveryCard.mockReturnValue(new Promise(() => undefined))
    api.cancelRecoveryCard.mockResolvedValue({ ok: true, words: 'Cancelled.' })
    shown()
    await settle()
    fireEvent.click(within(top()).getByRole('button', { name: /^Cancel/ }))
    await settle()
    expect(api.recoveryCard).toHaveBeenCalledTimes(2)
    noTop()
  })

  it('goes on saying it when cancelling did not work', async () => {
    api.recoveryCard.mockResolvedValue(USED)
    api.cancelRecoveryCard.mockResolvedValue({ ok: false, words: 'The relay did not answer.' })
    shown()
    await settle()
    fireEvent.click(within(top()).getByRole('button', { name: /^Cancel/ }))
    await settle()
    top()
  })

  // Review of #341: main keeps a known use, and is not heard from when the call itself fails.
  it('goes on saying one was used when main does not answer', async () => {
    vi.useFakeTimers()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    api.recoveryCard.mockResolvedValueOnce(USED)
    api.recoveryCard.mockRejectedValue(new Error('no answer'))
    shown()
    await settle()
    act(() => void vi.advanceTimersByTime(CARD_ASK_MS))
    await settle()
    expect(api.recoveryCard).toHaveBeenCalledTimes(2)
    top()
  })

  // Review of #341: pressed one after the other, the second was told there was nothing to cancel.
  it('is cancelled once, whichever of its two buttons is pressed', async () => {
    api.recoveryCard.mockResolvedValue(USED)
    api.cancelRecoveryCard.mockReturnValue(new Promise(() => undefined))
    shown()
    await settle()
    const [first, second] = screen.getAllByRole('button', { name: /^Cancel, and/ }) as [HTMLElement, HTMLElement]
    fireEvent.click(first)
    fireEvent.click(second)
    await settle()
    expect(api.cancelRecoveryCard).toHaveBeenCalledTimes(1)
    expect((second as HTMLButtonElement).disabled).toBe(true)
  })

  // Review of #341: main lets go of it by itself, and this went on offering to finish it.
  it('stops offering to finish a card as main lets go of it', async () => {
    vi.useFakeTimers()
    api.recoveryCard.mockResolvedValueOnce({ step: 'made', unfinished: Date.now() + 60_000 })
    api.recoveryCard.mockResolvedValue({ step: 'made', unfinished: null })
    shown()
    await settle()
    button('Finish making the card')
    act(() => void vi.advanceTimersByTime(60_000))
    await settle()
    button('Make a new card…')
  })

  it('says why it cannot ask, and does not go on asking every few minutes', async () => {
    vi.useFakeTimers()
    api.recoveryCard.mockResolvedValue({ step: 'cannot-ask', words: 'It will not open here.' })
    shown()
    await settle()
    expect(document.body.textContent).toContain('It will not open here.')
    expect(screen.queryByRole('button', { name: /Ask again about/ })).toBeNull()
    act(() => void vi.advanceTimersByTime(CARD_RETRY_MS))
    await settle()
    expect(api.recoveryCard).toHaveBeenCalledTimes(1)
  })

  // Review of #341: the top's own fallback sends whoever reads it here.
  it('can be cancelled under Sharing too, where focus goes to its heading', async () => {
    api.recoveryCard.mockResolvedValueOnce(USED)
    api.recoveryCard.mockResolvedValue({ step: 'none', unfinished: null })
    api.cancelRecoveryCard.mockResolvedValue({ ok: true, words: 'Cancelled.' })
    shown()
    await settle()
    const section = screen.getByRole('region', { name: 'Sharing check-ins' })
    fireEvent.click(within(section).getByRole('button', { name: /^Cancel/ }))
    await settle()
    expect(section.textContent).toContain('Cancelled.')
    expect(document.activeElement?.textContent).toBe('Recovery card')
  })

  it('asks again soon when it was not known, as after a slow start', async () => {
    vi.useFakeTimers()
    api.recoveryCard.mockResolvedValueOnce({ step: 'unknown', words: 'Not known.' })
    api.recoveryCard.mockResolvedValue(USED)
    shown()
    await settle()
    act(() => void vi.advanceTimersByTime(CARD_RETRY_MS))
    await settle()
    top()
  })

  // Review of #341: read again only by the hour, it said sharing would end after it had.
  it('asks again as sharing is due to end', async () => {
    vi.useFakeTimers()
    api.recoveryCard.mockResolvedValueOnce({ ...USED, endsAt: Date.now() + 60_000 })
    api.recoveryCard.mockResolvedValue({ step: 'ended' })
    shown()
    await settle()
    expect(top().textContent).toContain('unless it is cancelled here')
    act(() => void vi.advanceTimersByTime(60_000))
    await settle()
    noTop()
    expect(document.body.textContent).toContain('A recovery card ended sharing with everyone')
  })

  it('finds one used on a dashboard left open, within the hour', async () => {
    vi.useFakeTimers()
    api.recoveryCard.mockResolvedValueOnce({ step: 'made', unfinished: null })
    api.recoveryCard.mockResolvedValue(USED)
    shown()
    await settle()
    noTop()
    expect(CARD_ASK_MS).toBeLessThanOrEqual(60 * 60 * 1000)
    act(() => void vi.advanceTimersByTime(CARD_ASK_MS))
    await settle()
    top()
  })

  it('does not say sharing ends on a time already past', async () => {
    api.recoveryCard.mockResolvedValue({ step: 'used', at: AT, endsAt: Date.now() - 1000 })
    shown()
    await settle()
    expect(top().querySelector('[aria-live]')?.textContent).toMatch(/was due to end .+ has not said yet that it has\.$/)
  })

  it('says a card ended sharing, and offers no card from here', async () => {
    api.recoveryCard.mockResolvedValue({ step: 'ended' })
    shown()
    await settle()
    expect(document.body.textContent).toContain('A recovery card ended sharing with everyone')
    expect(screen.queryByRole('button', { name: /(make|new|finish).*card/i })).toBeNull()
  })
})

describe('a relay found to disagree with this computer (KV-351)', () => {
  const nobody: AccessNow = { known: true, over: false, offers: [], viewers: [] }
  const NOTE: RelayNote = { at: '2026-12-29T17:00:00.000Z', card: 'unsure', calledOff: false, useLost: false }
  const note = (): HTMLElement | null => screen.queryByRole('group', { name: 'The relay and this computer' })

  it('says when, what is left to do, and nobody’s name, until it is closed', async () => {
    api.sharingStatus.mockResolvedValue(READY)
    api.sharingAccess.mockResolvedValue({ ...nobody, disagreed: NOTE })
    shown()
    await settle()
    const said = note()?.textContent ?? ''
    expect(said).toContain(dayOf({ capturedAt: '2026-12-29T17:00:00.000Z' }))
    expect(said).toContain('restored from an older backup')
    expect(said).toContain('If you have a recovery card, the relay may not know it either')
    // Only a restore is noted (review of #353), so it is not said as one thing it might be.
    expect(said).not.toContain('could not be reached')

    api.sharingAccess.mockResolvedValue(nobody)
    fireEvent.click(screen.getByRole('button', { name: 'Close what is said of the relay' }))
    await settle()
    expect(api.closeDisagreed).toHaveBeenCalledTimes(1)
    expect(note()).toBeNull()
    expect(document.activeElement?.textContent).toBe('Who has access')
  })

  it('stays when it could not be closed, and is not there when nothing was found', async () => {
    api.sharingStatus.mockResolvedValue(READY)
    api.sharingAccess.mockResolvedValue(nobody)
    shown()
    await settle()
    expect(note()).toBeNull()
    cleanup()
    api.sharingAccess.mockResolvedValue({ ...nobody, disagreed: NOTE })
    api.closeDisagreed.mockRejectedValueOnce(new Error('disk full'))
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    shown()
    await settle()
    fireEvent.click(screen.getByRole('button', { name: 'Close what is said of the relay' }))
    await settle()
    expect(note()).not.toBeNull()
  })
})

describe('what a relay that has forgotten comes to for the recovery card (KV-352)', () => {
  const at = '2026-12-29T17:00:00.000Z'
  const said = async (note: Partial<RelayNote>, status: SharingStatus = READY): Promise<string> => {
    cleanup()
    api.sharingStatus.mockResolvedValue(status)
    api.sharingAccess.mockResolvedValue({
      known: true, over: false, offers: [], viewers: [],
      disagreed: { at, card: null, calledOff: false, useLost: false, ...note },
    })
    shown()
    await settle()
    return screen.getByRole('group', { name: 'The relay and this computer' }).textContent ?? ''
  }
  const WORKS = 'The recovery card made last still works'
  const UNSURE = 'Make a new one below'
  const CALLED_OFF = 'This computer called that off again, so sharing goes on'
  const USE_LOST = 'Sharing will not end unless the card is used again'

  it('says each thing that is so, and nothing that is not', async () => {
    const all = [WORKS, UNSURE, CALLED_OFF, USE_LOST]
    for (const [note, expected] of [
      [{}, []],
      [{ card: 'works' }, [WORKS]],
      [{ card: 'unsure' }, [UNSURE]],
      [{ calledOff: true }, [CALLED_OFF]],
      [{ card: 'works', useLost: true }, [WORKS, USE_LOST]],
    ] as const) {
      const text = await said(note)
      expect(all.filter((line) => text.includes(line))).toEqual(expected)
    }
  })

  it('is said whatever the step, with nobody listed', async () => {
    expect(await said({ card: 'works' }, { step: 'not-enrolled', address: RELAY })).toContain(WORKS)
  })
})

describe('once a recovery card has ended every share (KV-342)', () => {
  const OVER: SharingStatus = { step: 'ended', address: RELAY }
  const listed = (...names: string[]): AccessNow => ({
    known: true, over: true,
    offers: [],
    viewers: names.map((name) => ({
      shareId: `s-${name}`,
      personId: PAT.id,
      name,
      painNote: false,
      approvedAt: '2026-12-01T09:00:00.000Z',
      ending: false,
    })),
  })
  const clear = (): HTMLElement | null => screen.queryByRole('button', { name: 'Clear this list…' })
  const token = (): HTMLElement | null => screen.queryByLabelText(/token/i)

  beforeEach(() => {
    api.sharingStatus.mockResolvedValue(OVER)
    api.recoveryCard.mockResolvedValue({ step: 'ended' })
    api.sharingAccess.mockResolvedValue(listed('Ana', 'Ben'))
  })

  it('says what is known of the card when no good one was seen used, and only then (KV-352)', async () => {
    const SAID = {
      heard: /no recovery card was still good.*older backup/,
      unheard: /was cancelled here, but the relay did not confirm it.*did not hear in time/,
      'not-seen': /did not see the recovery card made last being used.*may have been.*Or the relay was restored/,
    }
    shown()
    await settle()
    for (const said of Object.values(SAID)) expect(screen.queryByText(said)).toBeNull()
    for (const [noGoodCard, said] of Object.entries(SAID)) {
      cleanup()
      api.sharingAccess.mockResolvedValue({ ...listed('Ana'), noGoodCard } as AccessNow)
      shown()
      await settle()
      screen.getByText(said)
      if (noGoodCard === 'unheard') expect(screen.queryByText(/older backup/)).toBeNull()
    }
  })

  it('says who had access, not has, and offers no enrolment until the list is cleared', async () => {
    shown()
    await settle()
    screen.getByText(/says a recovery card ended sharing with everyone/)
    screen.getByRole('heading', { name: 'Who had access' })
    screen.getByText("Ana: Pat's check-ins")
    expect(screen.queryByText(/who has access/i)).toBeNull()
    expect(screen.queryByRole('button', { name: /remove/i })).toBeNull()
    expect(api.sharingFetched).not.toHaveBeenCalled()
    expect(token()).toBeNull()

    api.sharingAccess.mockResolvedValue(listed())
    fireEvent.click(clear()!)
    await settle()
    expect(api.clearEnded).toHaveBeenCalledTimes(1)
    screen.getByText('The list is cleared.')
    expect(clear()).toBeNull()
    expect(document.activeElement?.textContent).toBe('Sharing check-ins')
    expect(token()).not.toBeNull()
  })

  it('says main’s words when it was not cleared, and that main could not be reached', async () => {
    shown()
    await settle()
    api.clearEnded.mockResolvedValueOnce({ ok: false, words: 'The list was not cleared: it was not confirmed.' })
    fireEvent.click(clear()!)
    await settle()
    screen.getByText('The list was not cleared: it was not confirmed.')
    api.clearEnded.mockRejectedValueOnce(new Error('gone'))
    fireEvent.click(clear()!)
    await settle()
    screen.getByText(UNREACHABLE)
    screen.getByText("Ben: Pat's check-ins")
  })

  it.each([
    [{ step: 'unreachable', address: RELAY, words: 'The relay did not answer.' }],
    [READY],
    [{ step: 'not-enrolled', address: RELAY }],
  ] as [SharingStatus][])('shows the way out its words name when it was not cleared: %o (review of #343)', async (now) => {
    shown()
    await settle()
    const words = 'The list was not cleared. Remove people one at a time, under Who has access.'
    api.clearEnded.mockResolvedValueOnce({ ok: false, words })
    api.sharingStatus.mockResolvedValue(now)
    fireEvent.click(clear()!)
    await settle()
    screen.getByText(words)
    screen.getByRole('heading', { name: 'Who has access' })
    screen.getByRole('button', { name: 'Remove Ana…' })
    expect(clear()).toBeNull()
    expect(document.activeElement?.textContent).toBe('Sharing check-ins')
  })

  it('says why when who had access cannot be told, offering neither to clear nor to enrol', async () => {
    api.sharingAccess.mockResolvedValue({ known: false, words: 'The list will not open.' })
    shown()
    await settle()
    screen.getByText('The list will not open.')
    expect(clear()).toBeNull()
    expect(token()).toBeNull()
  })

  it('stops saying who has access on a dashboard left open past the 72 hours', async () => {
    vi.useFakeTimers()
    api.sharingStatus.mockResolvedValueOnce(READY)
    api.recoveryCard.mockReset()
    api.recoveryCard.mockResolvedValueOnce({ step: 'used', at: 1, endsAt: Date.now() + 60_000 })
    api.recoveryCard.mockResolvedValue({ step: 'ended' })
    shown()
    await settle()
    expect(screen.queryByRole('heading', { name: 'Who had access' })).toBeNull()
    act(() => void vi.advanceTimersByTime(60_000))
    await settle()
    screen.getByRole('heading', { name: 'Who had access' })
    // Once, not over and over.
    expect(api.sharingStatus).toHaveBeenCalledTimes(2)
  })
})

describe('using a recovery card from this computer (KV-342)', () => {
  const use = (): HTMLElement => screen.getByRole('button', { name: 'Use a recovery card…' })

  it.each([
    { step: 'no-relay' },
    { step: 'unreachable', address: RELAY, words: 'No answer.' },
    { step: 'will-not-open', words: 'The list will not open.' },
    { step: 'ended', address: RELAY },
    READY,
  ] as SharingStatus[])('is offered wherever sharing stands here: %o', async (status) => {
    api.sharingStatus.mockResolvedValue(status)
    shown()
    await settle()
    fireEvent.click(use())
    await settle()
    expect(api.useRecoveryCard).toHaveBeenCalledTimes(1)
  })

  it('is offered though where sharing stands could not be asked', async () => {
    api.sharingStatus.mockRejectedValue(new Error('gone'))
    shown()
    await settle()
    use()
  })

  it('says so when its window would not open, and can be pressed again', async () => {
    api.useRecoveryCard.mockRejectedValueOnce(new Error('no window'))
    shown()
    await settle()
    fireEvent.click(use())
    await settle()
    screen.getByText(/could not be opened, so nothing has changed/)
    fireEvent.click(use())
    await settle()
    expect(screen.queryByText(/could not be opened/)).toBeNull()
  })
})

describe('keys that will never open (KV-357)', () => {
  const LOST: SharingStatus = { step: 'will-not-open', words: 'The keys will not open any more.', startAgain: true }
  const start = (): HTMLElement | null => screen.queryByRole('button', { name: 'Start sharing again…' })

  it('says first how to end the sharing from before, then offers to start again', async () => {
    api.sharingStatus.mockResolvedValue(LOST)
    shown()
    await settle()
    screen.getByText('The keys will not open any more.')
    const ends = screen.getByText(/To end that, use the recovery card/)
    expect(ends.compareDocumentPosition(start()!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    screen.getByText(/The relay takes this computer only once the card has ended/)
    // The card's own step is there to use, as its words say.
    screen.getByRole('heading', { name: 'Use a recovery card' })
  })

  it('offers it for no other file that will not open', async () => {
    api.sharingStatus.mockResolvedValue({ step: 'will-not-open', words: 'The list will not open.' })
    shown()
    await settle()
    expect(start()).toBeNull()
  })

  it('goes on to setting up once started, says the files were kept, and reads the rest again', async () => {
    api.sharingStatus.mockResolvedValue(LOST)
    shown()
    await settle()
    const cards = api.recoveryCard.mock.calls.length
    const next: SharingStatus = { step: 'no-relay', startedAgain: true }
    let done = (_: SetUpResult): void => undefined
    api.startSharingAgain.mockReturnValueOnce(new Promise((r) => (done = r)))
    fireEvent.click(start()!)
    await settle()
    expect(start()).toHaveProperty('disabled', true)
    api.sharingStatus.mockResolvedValue(next)
    done({ ok: true, status: next })
    await settle()
    await settle()
    screen.getByText(/The old files were set aside, not deleted/)
    screen.getByLabelText("The relay's address")
    expect(start()).toBeNull()
    expect(api.recoveryCard.mock.calls.length).toBeGreaterThan(cards)
    expect(onChanged).toHaveBeenCalledTimes(1)
    expect(document.activeElement?.textContent).toBe('Sharing check-ins')
  })

  it('cannot be pressed again before where it stands is known, and is no longer said once a step is taken (review of #358)', async () => {
    api.sharingStatus.mockResolvedValue(LOST)
    shown()
    await settle()
    const next: SharingStatus = { step: 'no-relay', startedAgain: true }
    let stands = (_: SharingStatus): void => undefined
    api.sharingStatus.mockReturnValueOnce(new Promise((r) => (stands = r)))
    api.startSharingAgain.mockResolvedValueOnce({ ok: true, status: next })
    fireEvent.click(start()!)
    await settle()
    expect(start()).toHaveProperty('disabled', true)
    stands(next)
    await settle()
    await settle()
    screen.getByText(/The old files were set aside/)

    api.setRelay.mockResolvedValueOnce({ ok: true, status: { step: 'not-enrolled', address: RELAY, startedAgain: true } })
    fireEvent.change(screen.getByLabelText("The relay's address"), { target: { value: RELAY } })
    fireEvent.click(screen.getByRole('button', { name: 'Keep this relay' }))
    await settle()
    screen.getByLabelText('Enrolment token')
    expect(screen.queryByText(/The old files were set aside/)).toBeNull()
  })

  it('says main’s words when it was not, and that main could not be reached, and offers it still', async () => {
    api.sharingStatus.mockResolvedValue(LOST)
    shown()
    await settle()
    api.startSharingAgain.mockResolvedValueOnce({ ok: false, words: 'Nothing was set aside: it was not confirmed.' })
    fireEvent.click(start()!)
    await settle()
    await settle()
    screen.getByText('Nothing was set aside: it was not confirmed.')
    api.startSharingAgain.mockRejectedValueOnce(new Error('gone'))
    fireEvent.click(start()!)
    await settle()
    await settle()
    screen.getByText(UNREACHABLE)
    expect(start()).toHaveProperty('disabled', false)
  })
})
