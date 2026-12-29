// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import AccessReview from '@renderer/components/AccessReview'
import { UNREACHABLE } from '@renderer/components/access'
import {
  ACCESS_SHOWN_EVERY_MS,
  type AccessNow,
  dayOf,
  type FetchedNow,
  type RemoveResult,
  type ViewerShown,
} from '../shared/sharing'
import { expectPersonSized } from './person-sized'

/**
 * The list the person is shown after a check-in (KV-313), on its own: when it draws, what
 * it says to them, and removing someone from it. Where it sits on the dashboard, and that
 * it never holds up a check-in, are `dashboard.test.tsx`'s.
 */

const PAT = 'p-pat'
const SAM = 'p-sam'
const viewer = (name: string, more: Partial<ViewerShown> = {}): ViewerShown => ({
  shareId: `share-${name}`,
  personId: PAT,
  name,
  painNote: false,
  approvedAt: '2026-11-01T10:00:00.000Z',
  ending: false,
  ...more,
})
const access = (viewers: ViewerShown[], show = true, of = PAT, due = show): AccessNow => ({
  known: true, over: false,
  viewers,
  offers: [{ personId: of, last: null, next: '2026-11-29T10:00:00.000Z', due, show }],
})

let api: ReturnType<typeof stand>
const stand = () => ({
  sharingAccess: vi.fn<() => Promise<AccessNow>>(() => Promise.resolve(access([viewer('Ana')]))),
  sharingFetched: vi.fn<() => Promise<FetchedNow>>(() =>
    Promise.resolve({
      known: true,
      readAt: Date.UTC(2026, 11, 27, 15),
      viewers: [{ shareId: 'share-Ana', times: [Date.UTC(2026, 11, 26, 9)], mayBeCut: false }],
    }),
  ),
  removeViewer: vi.fn<(shareId: string) => Promise<RemoveResult>>(() =>
    Promise.resolve({ ok: true, ended: true }),
  ),
  accessShown: vi.fn<(personId: string) => Promise<void>>(() => Promise.resolve()),
})
const onChanged = vi.fn()
const onClose = vi.fn()
const review = (changes = 0, name: string | null = 'Pat') => (
  <AccessReview personId={PAT} name={name} changes={changes} onChanged={onChanged} onClose={onClose} />
)
const region = (): Promise<HTMLElement> => screen.findByRole('region')
const settle = (): Promise<void> =>
  act(async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve()
  })

beforeEach(() => {
  api = stand()
  Object.defineProperty(window, 'kinvue', { configurable: true, value: api })
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  onChanged.mockReset()
  onClose.mockReset()
})

describe('when it is shown', () => {
  it.each([
    ['is not due', () => Promise.resolve(access([viewer('Ana')], false))],
    ['is due, with no check-in since', () => Promise.resolve(access([viewer('Ana')], false, PAT, true))],
    ['is to be shown to someone else alone', () => Promise.resolve(access([viewer('Ana')], true, SAM))],
    ['cannot be told', () => Promise.resolve<AccessNow>({ known: false, words: 'Cannot tell.' })],
    ['could not be asked', () => Promise.reject(new Error('gone'))],
  ])('draws and asks the relay nothing where it %s', async (_, reads) => {
    api.sharingAccess.mockImplementation(reads)
    render(review())
    await settle()
    expect(screen.queryByRole('region')).toBeNull()
    expect(screen.getByRole('status').textContent).toBe('')
    expect(api.sharingFetched).not.toHaveBeenCalled()
  })
})

describe('what it says', () => {
  it('is to the person whose check-ins they are: who, since when, the pain note, and the last fetch', async () => {
    api.sharingAccess.mockResolvedValue(
      access([viewer('Ana', { painNote: true }), viewer('Ben'), viewer('Cal', { personId: SAM })]),
    )
    render(review())
    const text = (await region()).textContent ?? ''
    const since = dayOf({ capturedAt: '2026-11-01T10:00:00.000Z' })
    expect(text).toContain('Pat, who can see your check-ins')
    expect(text).toContain(`Ana, since ${since}, with your pain note.`)
    expect(text).toContain(`Ben, since ${since}, without your pain note.`)
    expect(await screen.findByText(/^Ana's phone last fetched check-ins on/)).toBeTruthy()
    // Nobody listed for another person here is shown to this one.
    expect(text).not.toContain('Cal')
    expect(screen.getByRole('status').textContent).toMatch(/is shown here/)
  })

  it('names nobody it has no name for', async () => {
    render(review(0, null))
    expect((await region()).getAttribute('aria-labelledby')).toBe('access-review-heading')
    expect(screen.getByRole('heading').textContent).toBe('Who can see your check-ins')
  })

  it('says how often it is shown as main has it', async () => {
    render(review())
    await region()
    expect(ACCESS_SHOWN_EVERY_MS).toBe(4 * 7 * 24 * 60 * 60 * 1000)
    expect(screen.getByText(/^This is shown every four weeks, after a check-in\./)).toBeTruthy()
  })

  it('is sized for them, throughout (KV-20)', async () => {
    api.sharingAccess.mockResolvedValue(access([viewer('Ana'), viewer('Ben', { ending: true })]))
    render(review())
    const shown = await region()
    await screen.findByText(/^Ana's phone last fetched/)
    expectPersonSized(shown)
    // Opened by a press too, and not a button, so not in what that checks.
    expect(shown.querySelector('summary')?.className).toMatch(/\bmin-h-12\b/)
  })
})

describe('while the relay says a recovery card ended sharing (review of #343)', () => {
  it('is shown still, as who could see them, with nobody to remove and nothing asked of the relay', async () => {
    api.sharingAccess.mockResolvedValue({ ...access([viewer('Ana'), viewer('Ben', { ending: true })]), over: true } as AccessNow)
    render(review())
    const it = await region()
    expect(screen.getByRole('heading').textContent).toBe('Pat, who could see your check-ins')
    expect(it.textContent).toMatch(/The relay says a recovery card was used/)
    expect(it.textContent).toContain('Ana, from ')
    expect(it.textContent).toContain('Ben, from ')
    expect(it.textContent).not.toMatch(/who can see|You can stop|being removed|, since/i)
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Close this list'])
    expect(api.sharingFetched).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button'))
    expect(api.accessShown).toHaveBeenCalledWith(PAT)
  })
})

describe('removing someone from it', () => {
  it('asks main, says what it came to, and stays, with nobody on it, until it is closed', async () => {
    const { rerender } = render(review())
    await region()
    fireEvent.click(screen.getByRole('button', { name: 'Remove Ana…' }))
    expect(await screen.findByText('Ana no longer has access.')).toBeTruthy()
    expect(api.removeViewer).toHaveBeenCalledWith('share-Ana')
    expect(onChanged).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toBe(screen.getByRole('heading'))

    // Read again as the page counts the change: nobody is listed, so nothing is due either.
    api.sharingAccess.mockResolvedValue({ known: true, over: false, viewers: [], offers: [] })
    rerender(review(1))
    expect(await screen.findByText('Nobody can see new check-ins of yours now.')).toBeTruthy()
    expect(screen.getByText('Ana no longer has access.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Remove|Ask again/ })).toBeNull()
  })

  it('says one the relay has not ended is being removed, and can finish it', async () => {
    api.sharingAccess.mockResolvedValue(access([viewer('Ana', { ending: true })]))
    render(review())
    await region()
    expect(screen.getByText(/^Ana is being removed\. Nothing is sent to them;/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Finish removing Ana' }))
    await vi.waitFor(() => expect(api.removeViewer).toHaveBeenCalledWith('share-Ana'))
  })

  it('keeps everyone listed when main could not be reached, and says so', async () => {
    api.removeViewer.mockRejectedValue(new Error('gone'))
    render(review())
    await region()
    fireEvent.click(screen.getByRole('button', { name: 'Remove Ana…' }))
    expect(await screen.findByText(UNREACHABLE)).toBeTruthy()
    expect(screen.getByText(/^Ana, since/)).toBeTruthy()
  })

  it('asks once, however often it is pressed while it is being asked', async () => {
    api.removeViewer.mockReturnValue(new Promise(() => undefined))
    render(review())
    await region()
    const remove = screen.getByRole('button', { name: 'Remove Ana…' })
    fireEvent.click(remove)
    fireEvent.click(remove)
    expect(api.removeViewer).toHaveBeenCalledTimes(1)
  })

  it('shows nothing that can be pressed to no effect while one is being removed (review of #314)', async () => {
    let answer = (_: RemoveResult): void => undefined
    api.removeViewer.mockReturnValue(new Promise((done) => (answer = done)))
    api.sharingAccess.mockResolvedValue(access([viewer('Ana'), viewer('Ben')]))
    render(review())
    await region()
    const of = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name })
    const all = () => ['Remove Ana…', 'Remove Ben…', 'Close this list'].map((n) => of(n).disabled)
    expect(all()).toEqual([false, false, false])
    fireEvent.click(of('Remove Ana…'))
    expect(all()).toEqual([true, true, true])
    // Closed now, what it came to would never be said.
    fireEvent.click(of('Close this list'))
    expect(onClose).not.toHaveBeenCalled()
    await act(async () => {
      answer({ ok: true, ended: true })
      await Promise.resolve()
    })
    expect(all()).toEqual([false, false, false])
    expect(screen.getByText('Ana no longer has access.')).toBeTruthy()
  })

  it('leaves the list as it was when it cannot be read again, never an empty one', async () => {
    const { rerender } = render(review())
    await region()
    api.sharingAccess.mockResolvedValue({ known: false, words: 'Cannot tell.' })
    rerender(review(1))
    await settle()
    expect(screen.getByText(/^Ana, since/)).toBeTruthy()
  })
})

describe('closing it', () => {
  it('keeps that this person was shown it, then has the page read the new date', async () => {
    let kept = (): void => undefined
    api.accessShown.mockReturnValue(new Promise((done) => (kept = done)))
    render(review())
    await region()
    fireEvent.click(screen.getByRole('button', { name: 'Close this list' }))
    expect(api.accessShown.mock.calls).toEqual([[PAT]])
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onChanged).not.toHaveBeenCalled()
    kept()
    await vi.waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1))
  })

  it('closes all the same when that could not be kept', async () => {
    api.accessShown.mockRejectedValue(new Error('disk full'))
    render(review())
    await region()
    fireEvent.click(screen.getByRole('button', { name: 'Close this list' }))
    expect(onClose).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => expect(console.error).toHaveBeenCalled())
  })
})
