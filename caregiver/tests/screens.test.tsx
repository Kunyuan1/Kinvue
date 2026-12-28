// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { JOIN_POLL_MS } from '@kinvue/core/sync/protocol'
import { type SharedRecord, toShared } from '@kinvue/core/share'
import { scoreSession } from '@kinvue/core/scoring'
import { history as days, session } from '../../core/tests/helpers'
import type { PairingState } from '../pairing'
import type { CaregiverClient, ShareListed, ShareShown } from '../phone'
import type { Received } from '../receive'
import App from '../screens/App'
import { DAYS_AT_ONCE } from '../screens/History'
import { ASK_EVERY_MS } from '../screens/useShare'

/**
 * The phone's screens (KV-318), with the client stood in for: that each draws what it is
 * told, asks for the right thing at the right time, and leaves nothing that went wrong
 * unsaid. `screens-end-to-end.test.tsx` has the real one, against the real other ends.
 */

const NOW = Date.parse('2026-09-20T12:00:00Z')
const RECEIVED: Received = { kind: 'received', added: 0, trouble: null, ack: 'done' }
const MUM: ShareListed = { id: 'a', name: 'Mum', pairedAt: null, ended: false }

function checkIn(id: string, capturedAt: string, overrides: Parameters<typeof session>[0] = {}): SharedRecord {
  const s = session({ id, capturedAt, timeZone: 'UTC', ...overrides })
  const shared = toShared({ ...s, assessment: scoreSession(s, days(12)) }, { shareId: 'a', painNote: true })
  if (shared === null) throw new Error('not shared')
  return shared
}
const holding = (...checkIns: SharedRecord[]): ShareShown => ({
  ended: false,
  trouble: null,
  checkIns,
  aside: [],
})
const TODAY = checkIn('today', '2026-09-20T09:00:00.000Z')

const HELD = holding(TODAY) as Extract<ShareShown, { ended: false }>

let shares: ShareListed[]
let client: ReturnType<typeof stand>
function stand() {
  return {
    pairing: {
      state: vi.fn<() => Promise<PairingState>>(async () => ({ step: 'none' })),
      start: vi.fn<CaregiverClient['pairing']['start']>(),
      poll: vi.fn<() => Promise<PairingState>>(),
      compared: vi.fn<(same: boolean) => Promise<PairingState>>(),
      cancel: vi.fn<() => Promise<PairingState>>(async () => ({ step: 'none' })),
    },
    shares: vi.fn(async () => shares),
    rename: vi.fn<CaregiverClient['rename']>(async () => ({ ok: true })),
    receive: vi.fn<(id: string) => Promise<Received>>(async () => RECEIVED),
    read: vi.fn<(id: string) => Promise<ShareShown>>(async () => holding(TODAY)),
    forget: vi.fn<(id: string) => Promise<void>>(async () => undefined),
  }
}

const settle = () => act(async () => void (await vi.advanceTimersByTimeAsync(0)))
const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))
async function open(): Promise<void> {
  render(<App client={client as unknown as CaregiverClient} now={() => NOW} />)
  await settle()
}
const press = async (name: string): Promise<void> => {
  fireEvent.click(screen.getByRole('button', { name }))
  await settle()
}

beforeEach(() => {
  vi.useFakeTimers()
  shares = [MUM]
  client = stand()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('the latest check-ins', () => {
  it('shows what this phone holds before the relay has answered', async () => {
    client.receive.mockReturnValue(new Promise(() => undefined))
    await open()
    expect(screen.getByText('Looks normal')).toBeTruthy()
  })

  it('shows the verdict and every rule that fired with its explanation, none behind a press', async () => {
    const worse = checkIn('worse', '2026-09-20T09:00:00.000Z', {
      vitals: { pulseRateBpm: 110 },
      answers: { sleep: 'poorly', skippedMeal: true },
    })
    const rules = worse.assessment?.firedRules ?? []
    expect(rules.length).toBeGreaterThan(1)
    client.read.mockResolvedValue(holding(worse))
    await open()
    expect(screen.getByText('Looks different')).toBeTruthy()
    for (const rule of rules) expect(document.body.textContent).toContain(rule.explanation)
    expect(document.querySelector('details')).toBeNull()
    expect(document.body.textContent).not.toMatch(/severity|score/i)
  })

  it('never lets an unusable check-in read as a good one', async () => {
    client.read.mockResolvedValue(
      holding(checkIn('none', '2026-09-20T09:00:00.000Z', {
        vitals: { pulseRateBpm: null, breathingRateBrpm: null, hrvRmssdMs: null },
      })),
    )
    await open()
    expect(screen.queryByText('Looks normal')).toBeNull()
    expect(document.body.textContent).not.toContain('0 bpm')
  })

  it('shows the latest day only, and says so when it is not today', async () => {
    const [older, latest] = [
      checkIn('older', '2026-09-17T09:00:00.000Z'),
      checkIn('latest', '2026-09-18T09:00:00.000Z'),
    ]
    client.read.mockResolvedValue(holding(older, latest))
    await open()
    expect(screen.getAllByText('Looks normal')).toHaveLength(1)
    expect(screen.getByText(/No check-in from today has reached this phone/)).toBeTruthy()
  })

  it('keeps the cards, and says what is wrong beside them', async () => {
    client.receive.mockResolvedValue({ kind: 'unreachable' })
    client.read.mockResolvedValue({
      ...(holding(TODAY) as Extract<ShareShown, { ended: false }>),
      trouble: { stream: 4, what: 'missing' },
      aside: [{ stream: 2, why: 'x', kind: 'newer' }],
    })
    await open()
    expect(screen.getByText('Looks normal')).toBeTruthy()
    const said = screen.getByRole('status').textContent
    expect(said).toContain('The relay could not be reached')
    expect(said).toContain('has not arrived')
    expect(said).toContain('needs a newer version of this app')
    // It did not answer, so nothing says when it did.
    expect(screen.queryByText(/last answered/)).toBeNull()
  })

  it('shows what it holds when asking fails outright, and says so', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    client.receive.mockRejectedValue(new Error('disk full'))
    await open()
    expect(screen.getByText('Looks normal')).toBeTruthy()
    expect(screen.getByRole('alert').textContent).toContain('could not be read or saved')
  })

  it('costs one check-in its card, never the others, when one cannot be drawn', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const broken = { ...TODAY, id: 'broken', assessment: {} } as unknown as SharedRecord
    client.read.mockResolvedValue(holding(broken, TODAY))
    await open()
    expect(screen.getByText(/This check-in could not be shown/)).toBeTruthy()
    expect(screen.getByText('Looks normal')).toBeTruthy()
  })

  it('says none has come yet, rather than nothing', async () => {
    client.read.mockResolvedValue(holding())
    await open()
    expect(screen.getByText(/No check-in has reached this phone yet/)).toBeTruthy()
  })

  it('asks on opening, while it is shown, on coming back to it, and when pressed', async () => {
    await open()
    expect(client.receive).toHaveBeenCalledTimes(1)
    await pass(ASK_EVERY_MS)
    expect(client.receive).toHaveBeenCalledTimes(2)
    await act(async () => void document.dispatchEvent(new Event('visibilitychange')))
    expect(client.receive).toHaveBeenCalledTimes(3)
    await press('Ask for new check-ins')
    expect(client.receive).toHaveBeenCalledTimes(4)
    expect(screen.getByText(/The relay last answered at/)).toBeTruthy()
    cleanup()
    await pass(ASK_EVERY_MS)
    expect(client.receive).toHaveBeenCalledTimes(4)
  })
})

describe('asked twice at once (review of #319)', () => {
  it('asks the relay once, says "Asking…" until that answers, and says what it came to', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    let fail: (e: Error) => void = () => undefined
    client.receive.mockReturnValue(new Promise((_, reject) => (fail = reject)))
    await open()
    await pass(ASK_EVERY_MS)
    await act(async () => void document.dispatchEvent(new Event('visibilitychange')))
    expect(client.receive).toHaveBeenCalledTimes(1)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Asking…' }).disabled).toBe(true)
    await act(async () => fail(new Error('disk full')))
    expect(document.body.textContent).toContain('could not be read or saved')
    // And the next one is a new ask, not the one that failed.
    client.receive.mockResolvedValue(RECEIVED)
    await press('Ask for new check-ins')
    expect(client.receive).toHaveBeenCalledTimes(2)
    expect(document.body.textContent).not.toContain('could not be read or saved')
  })
})

describe('while it is hidden (review of #319)', () => {
  const seen = (state: DocumentVisibilityState) =>
    act(async () => {
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(state)
      document.dispatchEvent(new Event('visibilitychange'))
    })

  it('asks the relay nothing, so no fetch is recorded that nobody saw, and asks on being seen', async () => {
    await open()
    expect(client.receive).toHaveBeenCalledTimes(1)
    await seen('hidden')
    await pass(ASK_EVERY_MS * 12)
    expect(client.receive).toHaveBeenCalledTimes(1)
    await seen('visible')
    expect(client.receive).toHaveBeenCalledTimes(2)
  })

  it('asks nothing when it is opened hidden, and still draws what it holds', async () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    await open()
    expect(client.receive).not.toHaveBeenCalled()
    expect(screen.getByText('Looks normal')).toBeTruthy()
  })
})

describe('who they are', () => {
  it('asks for a name until there is one, and says it stays here', async () => {
    shares = [{ ...MUM, name: null }]
    await open()
    expect(screen.getByRole('heading', { name: 'Someone you follow' })).toBeTruthy()
    expect(screen.getByText(/Kept on this phone only/)).toBeTruthy()
    fireEvent.change(screen.getByLabelText(/What you call them/), { target: { value: 'Mum' } })
    client.rename.mockImplementation(async () => {
      shares = [MUM]
      return { ok: true }
    })
    await press('Save the name')
    expect(client.rename).toHaveBeenCalledWith('a', 'Mum')
    expect(screen.getByRole('heading', { name: 'Mum' })).toBeTruthy()
    expect(screen.queryByLabelText(/What you call them/)).toBeNull()
  })

  it('tells two nobody has named yet apart, by when each was paired', async () => {
    shares = [
      { ...MUM, name: null, pairedAt: '2026-09-18T10:00:00.000Z' },
      { ...MUM, id: 'b', name: null, pairedAt: '2026-09-19T10:00:00.000Z' },
    ]
    await open()
    expect(screen.getAllByRole('region', { name: /Someone you follow Paired with this phone on/ })).toHaveLength(2)
    expect(screen.getByRole('region', { name: /September 18|18 September/ })).toBeTruthy()
    expect(screen.getByRole('region', { name: /September 19|19 September/ })).toBeTruthy()
  })

  it('says why a name was refused, and keeps what was typed', async () => {
    client.rename.mockResolvedValue({ ok: false, words: 'Not that one.' })
    await open()
    await press('Change the name')
    const field = screen.getByLabelText<HTMLInputElement>(/What you call them/)
    expect(field.value).toBe('Mum')
    fireEvent.change(field, { target: { value: 'Dad' } })
    await press('Save the name')
    expect(screen.getByRole('alert').textContent).toBe('Not that one.')
    expect(field.value).toBe('Dad')
  })

  it('keeps each person’s check-ins under their own name', async () => {
    shares = [MUM, { id: 'b', name: 'Dad', pairedAt: null, ended: false }]
    client.read.mockImplementation(async (id) => (id === 'a' ? holding(TODAY) : holding()))
    await open()
    expect(within(screen.getByRole('region', { name: 'Mum' })).getByText('Looks normal')).toBeTruthy()
    const dad = within(screen.getByRole('region', { name: 'Dad' }))
    expect(dad.queryByText('Looks normal')).toBeNull()
    expect(dad.getByText(/No check-in has reached this phone yet/)).toBeTruthy()
  })
})

describe('sharing that has ended (KV-31)', () => {
  it('says that and nothing else, asks no more, and can be taken off the list', async () => {
    client.receive.mockImplementation(async () => {
      shares = [{ ...MUM, ended: true }]
      return { kind: 'ended' }
    })
    client.read.mockResolvedValueOnce(holding(TODAY)).mockResolvedValue({ ended: true })
    await open()
    expect(screen.getByText('Mum: sharing with this phone has ended.')).toBeTruthy()
    expect(screen.queryByText('Looks normal')).toBeNull()
    expect(document.body.textContent).not.toMatch(/removed you|because|20 Sep|September/)
    await pass(ASK_EVERY_MS)
    expect(client.receive).toHaveBeenCalledTimes(1)
    client.forget.mockImplementation(async () => void (shares = []))
    await press('Take this off the list')
    expect(client.forget).toHaveBeenCalledWith('a')
    expect(screen.getByText(/does not follow anyone yet/)).toBeTruthy()
  })
})

describe('a share that ended before this opening (T12, review of #319)', () => {
  it('is read once, which deletes what an app killed as it ended left, and never asked for', async () => {
    shares = [{ ...MUM, ended: true }]
    client.read.mockResolvedValue({ ended: true })
    await open()
    expect(client.read).toHaveBeenCalledTimes(1)
    expect(client.read).toHaveBeenCalledWith('a')
    await pass(ASK_EVERY_MS)
    expect(client.read).toHaveBeenCalledTimes(1)
    expect(client.receive).not.toHaveBeenCalled()
  })
})

describe('pairing', () => {
  const PAIRING = 'ABCDE12345'
  const begin = async (): Promise<void> => {
    shares = []
    await open()
    await press('Follow someone')
    fireEvent.change(screen.getByLabelText(/relay’s address/), { target: { value: 'https://relay.example' } })
    fireEvent.change(screen.getByLabelText(/letters and numbers/), { target: { value: 'abcde 12345' } })
    client.pairing.start.mockResolvedValue({
      ok: true,
      state: { step: 'joining', pairing: PAIRING, heard: false },
    })
    await press('Start pairing')
  }

  it('goes from what was read out, to the code, to a yes on both sides, to a name', async () => {
    await begin()
    expect(client.pairing.start).toHaveBeenCalledWith('https://relay.example', 'abcde 12345')
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Pairing' }))

    client.pairing.poll.mockResolvedValue({ step: 'code', pairing: PAIRING, code: '123 456' })
    await pass(JOIN_POLL_MS)
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Compare the code' }))
    expect(screen.getByText('123 456')).toBeTruthy()
    expect(screen.getByText(/Do not go by a code sent in a message/)).toBeTruthy()

    client.pairing.compared.mockResolvedValue({ step: 'matched', pairing: PAIRING, code: '123 456' })
    await press('They are the same')
    expect(client.pairing.compared).toHaveBeenCalledWith(true)
    expect(screen.queryByRole('button', { name: 'They are the same' })).toBeNull()

    shares = [{ ...MUM, name: null }]
    client.pairing.poll.mockResolvedValue({ step: 'paired', share: 'a' })
    await pass(JOIN_POLL_MS)
    fireEvent.change(screen.getByLabelText(/What you call them/), { target: { value: 'Mum' } })
    shares = [MUM]
    await press('Save the name')
    expect(client.rename).toHaveBeenCalledWith('a', 'Mum')
    expect(screen.getByRole('region', { name: 'Mum' })).toBeTruthy()
  })

  it('says why it closed, in the words it is given, and can start again', async () => {
    await begin()
    client.pairing.poll.mockResolvedValue({ step: 'closed', reason: 'ended', words: 'It ran out.' })
    await pass(JOIN_POLL_MS)
    expect(screen.getByRole('heading', { name: 'Not paired' })).toBeTruthy()
    expect(screen.getByText('It ran out.')).toBeTruthy()
    const asked = client.pairing.poll.mock.calls.length
    await pass(JOIN_POLL_MS * 3)
    expect(client.pairing.poll).toHaveBeenCalledTimes(asked)
    await press('Start again')
    expect(screen.getByLabelText(/letters and numbers/)).toBeTruthy()
  })

  it('asks again after a poll that failed, one at a time and never slower than the device allows', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await begin()
    client.pairing.poll.mockRejectedValueOnce(new Error('disk'))
    await pass(JOIN_POLL_MS)
    expect(screen.getByRole('alert').textContent).toContain('keeps trying')
    client.pairing.poll.mockReturnValue(new Promise(() => undefined))
    await pass(JOIN_POLL_MS)
    expect(client.pairing.poll).toHaveBeenCalledTimes(2)
    await pass(JOIN_POLL_MS * 5)
    expect(client.pairing.poll).toHaveBeenCalledTimes(2)
  })

  it('hands on an address the browser would refuse, so our own words say what is wrong', async () => {
    await open()
    await press('Follow someone else')
    client.pairing.start.mockResolvedValue({ ok: false, words: 'It has to start with https.' })
    fireEvent.change(screen.getByLabelText(/relay’s address/), { target: { value: 'relay.example' } })
    // A press, not a submit event: only a press runs the browser's own check first.
    screen.getByRole('button', { name: 'Start pairing' }).click()
    await settle()
    expect(client.pairing.start).toHaveBeenCalledWith('relay.example', '')
    expect(screen.getByRole('alert').textContent).toBe('It has to start with https.')
  })

  it('says why it did not start, and keeps what was typed', async () => {
    await open()
    await press('Follow someone else')
    client.pairing.start.mockResolvedValue({ ok: false, words: 'That is not an address.' })
    const field = screen.getByLabelText<HTMLInputElement>(/letters and numbers/)
    fireEvent.change(field, { target: { value: 'abc' } })
    await press('Start pairing')
    expect(screen.getByRole('alert').textContent).toBe('That is not an address.')
    expect(field.value).toBe('abc')
    await press('Back')
    expect(screen.getByRole('region', { name: 'Mum' })).toBeTruthy()
  })

  it('goes on with one under way when the app is opened', async () => {
    client.pairing.state.mockResolvedValue({ step: 'code', pairing: PAIRING, code: '123 456' })
    await open()
    expect(screen.getByText('123 456')).toBeTruthy()
    client.pairing.compared.mockResolvedValue({ step: 'closed', reason: 'codes-differ', words: 'Not the same.' })
    await press('They are different')
    expect(client.pairing.compared).toHaveBeenCalledWith(false)
    expect(screen.getByText('Not the same.')).toBeTruthy()
  })

  it('comes back to one left open, where it can be stopped, not to a form that is refused', async () => {
    client.pairing.state.mockResolvedValue({ step: 'unreadable', words: 'From a newer app.' })
    await open()
    await press('Back')
    await press('Follow someone else')
    expect(screen.getByText('From a newer app.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Stop pairing' })).toBeTruthy()
  })

  it('cannot be left while one is starting, which would open with nobody asking it', async () => {
    await open()
    await press('Follow someone else')
    client.pairing.start.mockReturnValue(new Promise(() => undefined))
    await press('Start pairing')
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Back' }).disabled).toBe(true)
  })

  it('opens the form when what is kept cannot be read just now, or the last one is over', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await open()
    client.pairing.state.mockResolvedValue({ step: 'closed', reason: 'ended', words: 'Over.' })
    await press('Follow someone else')
    expect(screen.getByLabelText(/letters and numbers/)).toBeTruthy()
    await press('Back')
    client.pairing.state.mockRejectedValue(new Error('disk'))
    await press('Follow someone else')
    expect(screen.getByLabelText(/letters and numbers/)).toBeTruthy()
  })

  it('stops one, even one it cannot read', async () => {
    client.pairing.state.mockResolvedValue({ step: 'unreadable', words: 'From a newer app.' })
    await open()
    expect(screen.getByText('From a newer app.')).toBeTruthy()
    await press('Stop pairing')
    expect(client.pairing.cancel).toHaveBeenCalled()
    expect(screen.getByLabelText(/letters and numbers/)).toBeTruthy()
  })
})

describe('for the hand and the eye that use it', () => {
  it('sizes and outlines every control, and hides nothing by colour alone', async () => {
    shares = [{ ...MUM, name: null }, { id: 'b', name: 'Dad', pairedAt: null, ended: true }]
    await open()
    const controls = [...document.querySelectorAll('button, input')]
    expect(controls.length).toBeGreaterThan(3)
    await press('Follow someone else')
    controls.push(...document.querySelectorAll('button, input'))
    for (const control of controls) {
      expect(control.className, control.outerHTML).toMatch(/min-h-12/)
      expect(control.className, control.outerHTML).toMatch(/border-2 border-\(--color-(control|ink)\)/)
    }
  })

  it('says it is not a diagnosis or an alert where the check-ins are', async () => {
    await open()
    expect(screen.getByText('Not a diagnosis, and not an emergency alert.')).toBeTruthy()
  })
})

const daily = (n: number, over: Parameters<typeof session>[0] = {}): SharedRecord[] =>
  Array.from({ length: n }, (_, i) =>
    checkIn(`d${i}`, new Date(Date.UTC(2026, 8, 20 - (n - 1 - i), 9)).toISOString(), over),
  )
const LOOKS_DIFFERENT = { vitals: { pulseRateBpm: 110 }, answers: { sleep: 'poorly', skippedMeal: true } } as const

describe('one person’s history (KV-321)', () => {
  const openHistory = async () => {
    await open()
    await press('History and trends')
  }

  it('has every check-in by day, newest first, each with its rules in full', async () => {
    const all = [checkIn('worse', '2026-09-14T09:00:00.000Z', LOOKS_DIFFERENT), ...daily(3)]
    client.read.mockResolvedValue(holding(...all))
    await openHistory()
    expect(document.activeElement?.textContent).toBe('Mum')
    expect(document.querySelectorAll('article')).toHaveLength(4)
    const days = screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)
    expect(days.filter((d) => /September/.test(d ?? '')).map((d) => /\d+/.exec(d ?? '')?.[0])).toEqual(['20', '19', '18', '14'])
    for (const rule of all[0]!.assessment!.firedRules) expect(document.body.textContent).toContain(rule.explanation)
    expect(screen.getByText('No check-in is shown here for the 3 days between.')).toBeTruthy()
    expect(screen.getAllByText(/history starts on .*14.*may hold earlier ones/)).toHaveLength(1)
    expect(document.body.textContent).not.toMatch(/severity|score/i)
  })

  it('draws a fortnight of days at once, and goes on from where it stopped', async () => {
    client.read.mockResolvedValue(holding(...daily(DAYS_AT_ONCE + 3)))
    await openHistory()
    expect(document.querySelectorAll('article')).toHaveLength(DAYS_AT_ONCE)
    await press('Show earlier check-ins')
    expect(document.querySelectorAll('article')).toHaveLength(DAYS_AT_ONCE + 3)
    // On the first day it added, which is the 15th newest.
    expect(document.activeElement?.textContent).toMatch(/September 6|6 September/)
    expect(screen.queryByRole('button', { name: 'Show earlier check-ins' })).toBeNull()
    expect(screen.getAllByText(/history starts on/)).toHaveLength(2)
  })

  it('draws the chart from what was sent, and no usual the cards were not compared with', async () => {
    client.read.mockResolvedValue(holding(...daily(6)))
    await openHistory()
    expect(screen.getByRole('img', { name: /^Pulse, bpm/ })).toBeTruthy()
    // Each here was scored against twelve days this phone does not hold.
    expect(document.body.textContent).toContain('this phone may not have every check-in')
    expect(document.body.textContent).not.toContain('their usual 7')
    await press('HRV')
    expect(screen.getByRole('img', { name: /^HRV, ms/ })).toBeTruthy()
  })

  it('is drawn for a phone, and keeps a tapped day’s reading up as the finger lifts', async () => {
    client.read.mockResolvedValue(holding(...daily(6)))
    await openHistory()
    const svg = screen.getByRole('img', { name: /^Pulse/ })
    // Near a phone's own width, or the text is drawn at half its size.
    expect(svg.getAttribute('viewBox')).toBe('0 0 300 200')
    vi.spyOn(svg, 'getBoundingClientRect').mockReturnValue({ left: 0, width: 300 } as DOMRect)
    const area = svg.querySelector('[data-pointer-area]')!
    fireEvent.pointerDown(area, { clientX: 230, pointerType: 'touch' })
    fireEvent.pointerLeave(area, { pointerType: 'touch' })
    expect(screen.getByRole('tooltip').textContent).toContain('72 bpm')
    fireEvent.pointerLeave(area, { pointerType: 'mouse' })
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('charts them all, whatever id each came under', async () => {
    const [a, b, c] = daily(3) as [SharedRecord, SharedRecord, SharedRecord]
    client.read.mockResolvedValue(holding({ ...a, personId: 'earlier-id' }, b, c))
    await openHistory()
    expect(screen.getByRole('img', { name: /over the last 3 check-ins/ })).toBeTruthy()
  })

  it('says what is wrong beside it, and goes on asking', async () => {
    client.receive.mockResolvedValue({ kind: 'unreachable' })
    client.read.mockResolvedValue({
      ...(holding(TODAY) as Extract<ShareShown, { ended: false }>),
      trouble: { stream: 4, what: 'missing' },
    })
    await openHistory()
    expect(screen.getByRole('status').textContent).toContain('has not arrived')
    expect(screen.getByRole('status').textContent).toContain('could not be reached')
    const asked = client.receive.mock.calls.length
    await pass(ASK_EVERY_MS)
    expect(client.receive).toHaveBeenCalledTimes(asked + 1)
  })

  it('shows nothing of a share that ends while it is open', async () => {
    await openHistory()
    client.receive.mockResolvedValue({ kind: 'ended' })
    client.read.mockResolvedValue({ ended: true })
    await press('Ask for new check-ins')
    expect(screen.getByText('Mum: sharing with this phone has ended.')).toBeTruthy()
    expect(document.querySelector('article, svg')).toBeNull()
    expect(document.body.textContent).not.toMatch(/September|history starts/)
    client.forget.mockImplementation(async () => void (shares = []))
    await press('Take this off the list')
    expect(screen.getByRole('heading', { name: 'Latest check-ins' })).toBeTruthy()
  })

  it('has a way back even when it cannot be drawn', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await open()
    // Days that are no dates: nothing about the page can be worked out.
    client.read.mockResolvedValue(holding({ ...TODAY, capturedAt: 'never' }))
    await press('History and trends')
    await press('Back to the latest check-ins')
    expect(screen.getByRole('heading', { name: 'Latest check-ins' })).toBeTruthy()
  })

  it('is not offered before there is anything in it', async () => {
    client.read.mockResolvedValue(holding())
    await open()
    expect(screen.queryByRole('button', { name: 'History and trends' })).toBeNull()
  })
})

describe('several people (KV-321)', () => {
  const DAD: ShareListed = { id: 'b', name: 'Dad', pairedAt: null, ended: false }
  const held = (a: ShareShown, b: ShareShown) => client.read.mockImplementation(async (id) => (id === 'a' ? a : b))
  const lines = () =>
    within(screen.getByRole('navigation', { name: 'Everyone you follow' }))
      .getAllByRole('button')
      .map((b) => b.textContent)

  it('has a line for each, in the order they were paired and never by how they are', async () => {
    shares = [MUM, DAD]
    held(holding(TODAY), holding(checkIn('w', '2026-09-20T09:00:00.000Z', LOOKS_DIFFERENT)))
    await open()
    expect(lines()).toEqual(['MumLooks normal', 'DadLooks different'])
    fireEvent.click(within(screen.getByRole('navigation')).getByRole('button', { name: /Dad/ }))
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Dad' }))
  })

  it('has none for one person, whose check-ins are right there', async () => {
    shares = [MUM, { ...DAD, ended: true }]
    await open()
    expect(screen.queryByRole('navigation')).toBeNull()
  })

  it('never lets the line reassure more than the cards do', async () => {
    shares = [MUM, DAD]
    held(
      // A morning that looked different, and an evening that did not.
      holding(checkIn('am', '2026-09-20T07:00:00.000Z', LOOKS_DIFFERENT), TODAY),
      holding(checkIn('old', '2026-09-18T09:00:00.000Z')),
    )
    await open()
    expect(lines()[0]).toBe('MumLooks different, then Looks normal')
    // An old verdict is not news of today.
    expect(lines()[1]).toMatch(/^DadLast check-in .*18/)
    expect(lines()[1]).not.toContain('normal')
  })

  it.each<[string, () => void]>([
    ['the relay did not answer', () => void client.receive.mockResolvedValue({ kind: 'unreachable' })],
    ['one has not arrived', () => held({ ...HELD, trouble: { stream: 2, what: 'missing' } }, holding())],
    ['one needs a newer app', () => held({ ...HELD, aside: [{ stream: 2, why: 'x', kind: 'newer' }] }, holding())],
  ])('says there may be newer when %s', async (_, wrong) => {
    shares = [MUM, DAD]
    held(HELD, holding())
    wrong()
    await open()
    expect(lines()[0]).toBe('MumLooks normal. There may be newer')
  })

  it('says of each that nothing has come, that it could not be read, or that sharing ended', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    shares = [MUM, DAD, { ...DAD, id: 'c', name: 'Gran' }]
    client.read.mockImplementation(async (id) => {
      if (id === 'a') return holding()
      if (id === 'b') throw new Error('disk')
      return { ended: true }
    })
    await open()
    expect(lines()).toEqual(['MumNo check-in yet', 'DadCould not be read', 'GranSharing has ended'])
    fireEvent.click(within(screen.getByRole('navigation')).getByRole('button', { name: /Gran/ }))
    expect(document.activeElement?.textContent).toBe('Gran: sharing with this phone has ended.')
  })

  it('goes from one person’s history to another’s, leaving nothing of the first', async () => {
    shares = [MUM, DAD]
    held(holding(...daily(3)), holding(checkIn('w', '2026-09-20T09:00:00.000Z', LOOKS_DIFFERENT)))
    await open()
    fireEvent.click(screen.getAllByRole('button', { name: 'History and trends' })[0]!)
    await settle()
    expect(document.querySelectorAll('article')).toHaveLength(3)
    // Dad's own are slow to be read: until they are, there is nothing under that name.
    let read!: (shown: ShareShown) => void
    client.read.mockReturnValue(new Promise((resolve) => (read = resolve)))
    await press('Go to Dad')
    expect(document.activeElement?.textContent).toBe('Dad')
    expect(document.querySelectorAll('article')).toHaveLength(0)
    read(holding(checkIn('w', '2026-09-20T09:00:00.000Z', LOOKS_DIFFERENT)))
    await settle()
    expect(document.querySelectorAll('article')).toHaveLength(1)
    expect(screen.getByText('Looks different')).toBeTruthy()
    expect(screen.queryByText('Looks normal')).toBeNull()
  })
})
