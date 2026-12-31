// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { JOIN_POLL_MS, REQUEST_WINDOW_MS } from '@kinvue/core/sync/protocol'
import { type SharedRecord, toShared } from '@kinvue/core/share'
import { scoreSession } from '@kinvue/core/scoring'
import { history as days, NOTHING, session } from '../../core/tests/helpers'
import { NewerKeptError } from '../keeping'
import type { PairingState } from '../pairing'
import type { CaregiverClient, ShareListed, ShareShown } from '../phone'
import type { Received } from '../receive'
import type { DailyReminder } from '../reminder'
import App from '../screens/App'
import { BACK } from '../screens/back'
import { DAYS_AT_ONCE } from '../screens/History'
import { ASK_EVERY_MS } from '../screens/share-states'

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
  deleted: { count: 0, latest: false },
})
const TODAY = checkIn('today', '2026-09-20T09:00:00.000Z')

const HELD = holding(TODAY) as Extract<ShareShown, { ended: false }>

let shares: ShareListed[]
let client: ReturnType<typeof stand>
let reminder: ReturnType<typeof reminding>
function reminding() {
  return {
    read: vi.fn<DailyReminder['read']>(async () => ({ at: null, allowed: true })),
    set: vi.fn<DailyReminder['set']>(async (at) => ({ at, allowed: true })),
    off: vi.fn<DailyReminder['off']>(async () => ({ at: null, allowed: true })),
  }
}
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
    card: vi.fn<CaregiverClient['card']>(async () => null),
    toldCalledOff: vi.fn<CaregiverClient['toldCalledOff']>(async () => undefined),
    forget: vi.fn<(id: string) => Promise<void>>(async () => undefined),
    saidEnded: vi.fn<(id: string) => boolean>(() => false),
    lostSince: vi.fn<(id: string) => Promise<number | null>>(async () => null),
    stopFollowing: vi.fn<(id: string) => Promise<boolean>>(async () => true),
  }
}

const settle = () => act(async () => void (await vi.advanceTimersByTimeAsync(0)))
const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))
async function open(now = () => NOW): Promise<void> {
  render(<App client={client as unknown as CaregiverClient} reminder={reminder} now={now} />)
  await settle()
}
const press = async (name: string): Promise<void> => {
  fireEvent.click(screen.getByRole('button', { name }))
  await settle()
}

/** The phone's own Back: whether the page took it, or the phone is to leave the app. */
const phoneBack = async (): Promise<boolean> => {
  let untaken = true
  await act(async () => void (untaken = window.dispatchEvent(new Event(BACK, { cancelable: true }))))
  await settle()
  return !untaken
}

beforeEach(() => {
  vi.useFakeTimers()
  shares = [MUM]
  client = stand()
  reminder = reminding()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('sharing the relay says has ended, unsigned (KV-317)', () => {
  beforeEach(() => {
    client.receive.mockResolvedValue({ kind: 'ended-unconfirmed' })
    client.saidEnded.mockReturnValue(true)
  })

  it('keeps the cards, says so, and goes on asking', async () => {
    await open()
    expect(screen.getByText('Looks normal')).toBeTruthy()
    expect(screen.getByRole('status').textContent).toContain('it has deleted nothing')
    expect(screen.queryByText(/sharing with this phone has ended\.$/)).toBeNull()
    await pass(ASK_EVERY_MS)
    expect(client.receive).toHaveBeenCalledTimes(2)
    // Signed after all: gone, as any ending is, and the offer with it.
    client.receive.mockResolvedValue({ kind: 'ended' })
    client.read.mockResolvedValue({ ended: true })
    await pass(ASK_EVERY_MS)
    expect(screen.getByText('Mum: sharing with this phone has ended.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Stop following' })).toBeNull()
  })

  it('does not say the check-in computer will send some, when it holds none', async () => {
    client.read.mockResolvedValue(holding())
    await open()
    expect(document.body.textContent).not.toContain('sends them when it is')
    // Nor points at any (review of #324).
    expect(document.body.textContent).not.toContain('below')
  })

  it('goes on being said and offered, the panel left open, when the relay then does not answer (review of #324)', async () => {
    await open()
    await press('Stop following')
    client.receive.mockResolvedValue({ kind: 'unreachable' })
    await press('Ask for new check-ins')
    const said = screen.getByRole('status').textContent
    expect(said).toContain('The relay says that sharing')
    expect(said).toContain('could not be reached')
    expect(screen.getByRole('button', { name: 'Delete them and stop following' })).toBeTruthy()
    // Taken back by the relay handing over a mailbox: neither said nor offered.
    client.saidEnded.mockReturnValue(false)
    client.receive.mockResolvedValue(RECEIVED)
    await press('Ask for new check-ins')
    expect(document.body.textContent).not.toContain('The relay says that sharing')
    expect(screen.queryByRole('button', { name: 'Stop following' })).toBeNull()
  })

  it('is offered when what this phone keeps will not open, with that said too (review of #324)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    client.read.mockRejectedValue(new Error('busy'))
    await open()
    expect(screen.getByRole('alert').textContent).toContain('could not be read')
    await press('Stop following')
    await press('Delete them and stop following')
    expect(client.stopFollowing).toHaveBeenCalledOnce()
  })

  it('deletes them only when the caregiver says so twice, and says what that does', async () => {
    await open()
    expect(screen.queryByRole('button', { name: 'Delete them and stop following' })).toBeNull()
    await press('Stop following')
    expect(screen.getByText(/they cannot be fetched again/)).toBeTruthy()
    expect(client.stopFollowing).not.toHaveBeenCalled()
    client.stopFollowing.mockImplementation(async () => {
      shares = []
      return true
    })
    await press('Delete them and stop following')
    expect(client.stopFollowing).toHaveBeenCalledExactlyOnceWith(MUM.id)
    expect(screen.queryByText('Looks normal')).toBeNull()
  })

  it('says when that did not work, and can be asked again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    client.stopFollowing.mockRejectedValueOnce(new Error('busy'))
    await open()
    await press('Stop following')
    await press('Delete them and stop following')
    expect(screen.getByRole('alert').textContent).toContain('did not work')
    await press('Delete them and stop following')
    expect(client.stopFollowing).toHaveBeenCalledTimes(2)
  })

  it('is not offered while the share is as it should be, or the relay is only away', async () => {
    client.receive.mockResolvedValue({ kind: 'unreachable' })
    client.saidEnded.mockReturnValue(false)
    await open()
    expect(screen.queryByRole('button', { name: 'Stop following' })).toBeNull()
  })
})

describe('a relay that has been no use for a week (KV-364)', () => {
  const SINCE = Date.parse('2026-09-12T09:00:00Z')
  beforeEach(() => {
    client.receive.mockResolvedValue({ kind: 'unreachable' })
    client.lostSince.mockResolvedValue(SINCE)
  })

  it('says since when, keeps the cards, and offers to stop, before the relay is heard from', async () => {
    client.receive.mockReturnValue(new Promise(() => undefined))
    await open()
    expect(screen.getByText('Looks normal')).toBeTruthy()
    const day = new Date(SINCE).toLocaleDateString(undefined, { day: 'numeric', month: 'long' })
    expect(document.body.textContent).toContain(`nothing from the relay since ${day}`)
    expect(screen.getByRole('button', { name: 'Stop following' })).toBeTruthy()
  })

  it('says that nobody is told and sharing goes on, and deletes only when asked twice', async () => {
    await open()
    await press('Stop following')
    const said = document.body.textContent
    expect(said).toContain('Nobody is told, and it does not end sharing')
    expect(said).toContain('until someone removes it there')
    // It may be gone, with all it had.
    expect(said).not.toContain('keeps its own')
    expect(client.stopFollowing).not.toHaveBeenCalled()
    await press('Delete them and stop following')
    expect(client.stopFollowing).toHaveBeenCalledExactlyOnceWith(MUM.id)
  })

  it.each<[string, () => void]>([
    ['on the screen', () => client.read.mockResolvedValue({ ended: true, left: true })],
    ['after the app was closed', () => void (shares = [{ ...MUM, ended: true, left: true }])],
  ])('never says that sharing ended when leaving was cut short %s (review of #366)', async (_when, cut) => {
    cut()
    await open()
    expect(document.body.textContent).toContain('Mum: you stopped following them on this phone.')
    expect(document.body.textContent).not.toMatch(/sharing .*has ended/i)
    expect(screen.getByRole('button', { name: 'Take this off the list' })).toBeTruthy()
  })

  it('says that the relay answered, and not to try again, when leaving was refused for that (review of #366)', async () => {
    await open()
    await press('Stop following')
    client.stopFollowing.mockImplementation(async () => {
      client.lostSince.mockResolvedValue(null)
      return false
    })
    await press('Delete them and stop following')
    expect(screen.getByText(/The relay has answered this phone again.*Nothing was deleted/).getAttribute('role')).toBe('alert')
    expect(document.body.textContent).not.toContain('Try again')
    expect(screen.queryByRole('button', { name: 'Stop following' })).toBeNull()
    expect(screen.getByText('Looks normal')).toBeTruthy()
  })

  it('goes by what the relay last answered (review of #366)', async () => {
    await open()
    expect(document.body.textContent).toContain('check first that its internet connection works')
    client.receive.mockResolvedValue({ kind: 'not-known' })
    await press('Ask for new check-ins')
    expect(document.body.textContent).not.toContain('check first that its internet')
    expect(document.body.textContent).toContain('it is not that this phone is offline')
  })

  it('takes the offer back once the relay answers', async () => {
    await open()
    client.receive.mockResolvedValue(RECEIVED)
    client.lostSince.mockResolvedValue(null)
    await press('Ask for new check-ins')
    expect(screen.queryByRole('button', { name: 'Stop following' })).toBeNull()
    expect(document.body.textContent).not.toContain('nothing from the relay since')
  })

  it('goes by the relay’s own word that sharing ended, where there is that too', async () => {
    client.receive.mockResolvedValue({ kind: 'ended-unconfirmed' })
    client.saidEnded.mockReturnValue(true)
    await open()
    await press('Stop following')
    expect(document.body.textContent).not.toContain('nothing from the relay since')
    expect(document.body.textContent).toContain('keeps its own')
    expect(screen.getAllByRole('button', { name: 'Stop following' })).toHaveLength(1)
  })

  it('shows the check-ins all the same when it cannot be read', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    client.lostSince.mockRejectedValue(new Error('busy'))
    await open()
    expect(screen.getByText('Looks normal')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Stop following' })).toBeNull()
  })
})

describe('longer than usual since a check-in (KV-346)', () => {
  const DAY = 24 * 60 * 60 * 1000
  /** One a day, the last of them `ago` days before now. */
  const daily = (ago: number): SharedRecord[] =>
    Array.from({ length: 8 }, (_, i) =>
      checkIn(`d-${String(i)}`, new Date(NOW - (ago + 7 - i) * DAY).toISOString()),
    )
  const notes = (): string => screen.getByRole('status').textContent
  const LONG = 'longer than usual'

  it('is said with the numbers, and with what this phone cannot tell', async () => {
    client.read.mockResolvedValue(holding(...daily(3)))
    await open()
    expect(notes()).toMatch(/^No check-in has reached this phone since .*17.*, 3 days ago\. That is longer than usual for them\./)
    expect(notes()).toContain('Usually the next one comes the next day, as it did all of the last 7 times.')
    expect(notes()).toContain('is off or offline: this phone cannot tell which')
    // In place of the line it says more than, not beside it.
    expect(notes()).not.toContain('no check-in from today')
    expect(screen.getByText('Looks normal')).toBeTruthy()
  })

  it('is not said of yesterday, when only that there is none from today is', async () => {
    client.read.mockResolvedValue(holding(...daily(1)))
    await open()
    expect(notes()).toContain('no check-in from today')
    expect(notes()).not.toContain(LONG)
  })

  it('waits for the relay’s answer, and is not said when it does not give one', async () => {
    client.read.mockResolvedValue(holding(...daily(3)))
    client.receive.mockResolvedValue({ kind: 'unreachable' })
    await open()
    expect(notes()).toContain('could not be reached')
    expect(notes()).toContain('no check-in from today')
    expect(notes()).not.toContain(LONG)
    client.receive.mockResolvedValue(RECEIVED)
    await press('Ask for new check-ins')
    expect(notes()).toContain(LONG)
  })

  it('counts to today when the app is come back to, before the relay has answered again', async () => {
    client.read.mockResolvedValue(holding(...daily(3)))
    let now = NOW
    await open(() => now)
    expect(notes()).toContain('3 days ago')
    client.receive.mockReturnValue(new Promise(() => undefined))
    now += 2 * DAY
    await press('Ask for new check-ins')
    expect(notes()).toMatch(/since .*17.*, 5 days ago/)
  })

  it('is on their line, where several are followed', async () => {
    shares = [MUM, { ...MUM, id: 'b', name: 'Dad' }]
    client.read.mockImplementation(async (id) => holding(...daily(id === 'a' ? 3 : 1)))
    await open()
    const lines = within(screen.getByRole('navigation')).getAllByRole('button').map((b) => b.textContent)
    expect(lines[0]).toMatch(/^MumLast check-in .*17.*, longer ago than usual\. None since has reached this phone$/)
    expect(lines[1]).toMatch(/^DadLast check-in .*19[^,]*$/)
  })
})

describe('a recovery card in use (KV-344)', () => {
  const DAY = 24 * 60 * 60 * 1000
  const inUse = { kind: 'in-use', endsAt: NOW + 2 * DAY } as const
  /** The card's own notice, or nothing. */
  const status = (): string => screen.queryByRole('group', { name: 'Recovery card' })?.textContent ?? ''
  const CLOSE = 'Close this message'

  it('is said first, above the check-ins, which stay, with nothing to press', async () => {
    client.receive.mockResolvedValue({ kind: 'unreachable' })
    client.card.mockResolvedValue(inUse)
    await open()
    expect(status()).toMatch(/^Sharing with this phone is set to end on/)
    // Before the other notes, and apart from them, so neither is read out again for the other.
    const notes = screen.getByRole('status')
    expect(notes.textContent).toMatch(/^The relay could not be reached/)
    const notice = screen.getByRole('group', { name: 'Recovery card' })
    expect(notice.compareDocumentPosition(notes)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    expect(screen.getByText('Looks normal')).toBeTruthy()
    expect(screen.queryByRole('button', { name: CLOSE })).toBeNull()
  })

  it('is said before the relay has answered, and where the history is', async () => {
    client.receive.mockReturnValue(new Promise(() => undefined))
    client.card.mockResolvedValue(inUse)
    await open()
    expect(status()).toContain('is set to end on')
    await press('History and trends')
    expect(status()).toContain('is set to end on')
  })

  it('is said by the next ask, and read out, when the card is used while the app is open', async () => {
    await open()
    expect(status()).toBe('')
    // There before it has anything in it, or nothing would be read out as it comes.
    const live = document.querySelector('[aria-live="polite"]')
    expect(live?.textContent).toBe('')
    client.card.mockResolvedValue(inUse)
    await pass(ASK_EVERY_MS)
    expect(live?.textContent).toContain('is set to end on')
    expect(status()).toContain('is set to end on')
  })

  it('is said when what this phone keeps of the check-ins will not open', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    client.receive.mockRejectedValue(new Error('shut'))
    client.read.mockRejectedValue(new Error('shut'))
    client.card.mockResolvedValue(inUse)
    await open()
    expect(status()).toContain('is set to end on')
    expect(screen.getByRole('alert').textContent).toContain('could not be read')
  })

  it('finds nothing wrong on being opened after the end, before the relay has answered (review of #345)', async () => {
    client.card.mockResolvedValue({ kind: 'in-use', endsAt: NOW - DAY })
    client.receive.mockReturnValueOnce(new Promise(() => undefined))
    await open()
    expect(status()).toContain('was set to end on')
    expect(status()).not.toContain('could not check')
    cleanup()
    // Answered since, and not ended: now it is worth telling someone.
    await open()
    expect(status()).toContain('could not check that it ended')
  })

  it('asks as it runs out, and once more when the relay’s clock must say so too (review of #345)', async () => {
    const start = performance.now()
    const endsAt = NOW + 60_000
    client.card.mockResolvedValue({ kind: 'in-use', endsAt })
    await open(() => NOW + performance.now() - start)
    expect(client.receive).toHaveBeenCalledTimes(1)
    await pass(59_999)
    expect(status()).toContain('is set to end on')
    await pass(1)
    expect(client.receive).toHaveBeenCalledTimes(2)
    // It answered as ever, which a clock a little behind would: nothing is wrong yet.
    expect(status()).toContain('was set to end on')
    expect(status()).not.toContain('could not check')
    await pass(REQUEST_WINDOW_MS - 1)
    expect(status()).not.toContain('could not check')
    await pass(1)
    expect(status()).toContain('could not check that it ended')
  })

  it('asks nothing as it runs out while the app is hidden', async () => {
    const start = performance.now()
    client.card.mockResolvedValue({ kind: 'in-use', endsAt: NOW + 60_000 })
    await open(() => NOW + performance.now() - start)
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    await pass(60_000)
    expect(client.receive).toHaveBeenCalledTimes(1)
  })

  it('that ended sharing leaves only that it ended (KV-31)', async () => {
    client.card.mockResolvedValue(inUse)
    await open()
    client.receive.mockResolvedValue({ kind: 'ended' })
    client.read.mockResolvedValue({ ended: true })
    client.card.mockResolvedValue(null)
    await press('Ask for new check-ins')
    expect(status()).toBe('')
    expect(screen.getByText('Mum: sharing with this phone has ended.').getAttribute('role')).toBe('status')
    expect(document.body.textContent).not.toContain('card')
  })

  it('that was called off is said until the caregiver closes it, and the focus stays with them', async () => {
    client.card.mockResolvedValue({ kind: 'called-off' })
    await open()
    await pass(ASK_EVERY_MS)
    expect(status()).toContain('no longer set to end')
    expect(client.toldCalledOff).not.toHaveBeenCalled()
    // What is read out has no button in it (review of #345).
    expect(screen.getByRole('button', { name: CLOSE }).closest('[aria-live], [role=status]')).toBeNull()
    client.toldCalledOff.mockImplementation(async () => void client.card.mockResolvedValue(null))
    await press(CLOSE)
    expect(client.toldCalledOff).toHaveBeenCalledExactlyOnceWith(MUM.id)
    expect(status()).not.toContain('set to end')
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Mum' }))
  })

  it('stays when closing it could not be kept, and says so', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    client.card.mockResolvedValue({ kind: 'called-off' })
    client.toldCalledOff.mockRejectedValueOnce(new Error('disk full'))
    await open()
    await press(CLOSE)
    expect(status()).toContain('no longer set to end')
    expect(status()).toContain('That did not work just now')
    await press(CLOSE)
    expect(client.toldCalledOff).toHaveBeenCalledTimes(2)
  })

  it('is closed once that was kept, though it then cannot be read again (review of #345)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    client.card.mockResolvedValue({ kind: 'called-off' })
    await open()
    client.card.mockRejectedValueOnce(new Error('busy'))
    await press(CLOSE)
    expect(status()).toBe('')
    expect(document.body.textContent).not.toContain('That did not work')
  })

  it('does not bring an old failure to close back with a later one (review of #345)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    client.card.mockResolvedValue({ kind: 'called-off' })
    client.toldCalledOff.mockRejectedValueOnce(new Error('disk full'))
    await open()
    await press(CLOSE)
    expect(status()).toContain('That did not work')
    client.card.mockResolvedValue(inUse)
    await press('Ask for new check-ins')
    client.card.mockResolvedValue({ kind: 'called-off' })
    await press('Ask for new check-ins')
    expect(status()).toContain('no longer set to end')
    expect(status()).not.toContain('That did not work')
  })

  it('does not hide why receiving failed behind its own failure (review of #345)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    client.receive.mockRejectedValue(new NewerKeptError('It', 9))
    client.card.mockRejectedValue(new Error('busy'))
    client.read.mockRejectedValue(new Error('busy'))
    await open()
    expect(screen.getByRole('alert').textContent).toContain('Update the app')
  })

  it('does not come back when an ask that began before it was closed ends after', async () => {
    client.card.mockResolvedValue({ kind: 'called-off' })
    await open()
    let read: (held: ShareShown) => void = () => undefined
    client.read.mockReturnValueOnce(new Promise((resolve) => (read = resolve)))
    await press('Ask for new check-ins')
    client.card.mockResolvedValue(null)
    await press(CLOSE)
    await act(async () => read(holding(TODAY)))
    expect(status()).not.toContain('set to end')
  })

  it('is on the line of the one it is about, where several are followed', async () => {
    shares = [MUM, { ...MUM, id: 'b', name: 'Dad' }]
    client.card.mockImplementation(async (id) => (id === 'b' ? inUse : null))
    await open()
    const [mum, dad] = within(screen.getByRole('navigation')).getAllByRole('button')
    expect(mum?.textContent).not.toContain('Sharing')
    expect(dad?.textContent).toMatch(/Looks normal\. Sharing is set to end on/)
  })
})

describe('the daily reminder (KV-43)', () => {
  const section = () => within(screen.getByRole('region', { name: 'Daily reminder' }))
  const said = (): string => screen.getByRole('region', { name: 'Daily reminder' }).textContent ?? ''
  const back = () => act(async () => void document.dispatchEvent(new Event('visibilitychange')))
  const SIX = new Date(2000, 0, 1, 18).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })

  it('is off until the caregiver turns it on, at the time they choose', async () => {
    await open()
    expect(said()).toContain('Off.')
    expect(reminder.set).not.toHaveBeenCalled()
    fireEvent.change(section().getByLabelText('What time?'), { target: { value: '07:30' } })
    await press('Remind me every day')
    expect(reminder.set).toHaveBeenCalledExactlyOnceWith('07:30')
    expect(said()).toMatch(/On, every day at about 0?7:30/)
    expect(document.activeElement?.textContent).toBe('Daily reminder')
    expect(section().queryByLabelText('What time?')).toBeNull()
  })

  it('can be moved or turned off, starting from the time it has', async () => {
    // Not the time the form begins at.
    reminder.read.mockResolvedValue({ at: '09:20', allowed: true })
    await open()
    expect(said()).toMatch(/On, every day at about 0?9:20/)
    await press('Change the time')
    expect(section().getByLabelText<HTMLInputElement>('What time?').value).toBe('09:20')
    expect(document.activeElement).toBe(section().getByLabelText('What time?'))
    await press('Keep it as it was')
    expect(document.activeElement?.textContent).toBe('Daily reminder')
    expect(reminder.set).not.toHaveBeenCalled()
    await press('Change the time')
    fireEvent.change(section().getByLabelText('What time?'), { target: { value: '19:15' } })
    await press('Save the time')
    expect(reminder.set).toHaveBeenCalledExactlyOnceWith('19:15')
    await press('Turn it off')
    expect(reminder.off).toHaveBeenCalledOnce()
    expect(said()).toContain('Off.')
  })

  it('says it will not appear while the phone does not let it, and not once it does', async () => {
    reminder.set.mockResolvedValue({ at: '18:00', allowed: false })
    await open()
    await press('Remind me every day')
    expect(said()).toContain('it will not appear')
    expect(said()).not.toContain('On, every day')
    reminder.read.mockResolvedValue({ at: '18:00', allowed: true })
    await back()
    expect(said()).toContain(`On, every day at about ${SIX}.`)
  })

  it('says that no reminder is a sign of anything, and that it may be late', async () => {
    await open()
    expect(said()).toContain('no sign of how anyone is')
    expect(said()).toMatch(/up to an hour late/)
    // One it was off for is made up for, and only so long after (review of #350).
    expect(said()).toContain('within four hours')
    expect(said()).not.toMatch(/alert|urgent|emergency/i)
  })

  it('says when it could not be read or changed, and can be set all the same', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    reminder.read.mockRejectedValue(new Error('disk'))
    reminder.set.mockRejectedValueOnce(new Error('disk'))
    await open()
    expect(section().getByRole('alert').textContent).toContain('could not be read')
    await press('Remind me every day')
    expect(section().getByRole('alert').textContent).toContain('could not be saved')
    await press('Remind me every day')
    expect(section().queryByRole('alert')).toBeNull()
    expect(said()).toContain('On, every day')
  })

  const OFF = /reminder has been turned off, since this phone follows nobody now/

  it('goes with the last person followed, and says so', async () => {
    reminder.read.mockResolvedValue({ at: '18:00', allowed: true })
    await open()
    expect(screen.queryByText(OFF)).toBeNull()
    client.receive.mockResolvedValue({ kind: 'ended' })
    client.read.mockResolvedValue({ ended: true })
    shares = [{ ...MUM, ended: true }]
    await pass(ASK_EVERY_MS)
    expect(screen.queryByRole('region', { name: 'Daily reminder' })).toBeNull()
    expect(reminder.off).toHaveBeenCalledOnce()
    expect(screen.getByText(OFF).getAttribute('role')).toBe('status')
  })

  it('says when it could not be turned off, and tries again as the app is next opened (review of #350)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    reminder.read.mockResolvedValue({ at: '18:00', allowed: true })
    reminder.off.mockRejectedValueOnce(new Error('disk'))
    // Taken off the list since, with nothing else on the screen to say it is still on.
    shares = []
    await open()
    expect(screen.getByText(/could not be turned off just now/)).toBeTruthy()
    cleanup()
    await open()
    expect(reminder.off).toHaveBeenCalledTimes(2)
    expect(screen.getByText(OFF)).toBeTruthy()
  })

  it('is not turned off, nor said to be, where it was never on (review of #350)', async () => {
    shares = []
    await open()
    expect(reminder.off).not.toHaveBeenCalled()
    expect(document.body.textContent).not.toContain('reminder')
  })

  it('is not offered with nobody to look at, and is left on while one of them is followed', async () => {
    reminder.read.mockResolvedValue({ at: '18:00', allowed: true })
    shares = [{ ...MUM, ended: true }, { ...MUM, id: 'b', name: 'Dad' }]
    await open()
    expect(screen.getByRole('region', { name: 'Daily reminder' })).toBeTruthy()
    expect(reminder.off).not.toHaveBeenCalled()
  })

  it('is left alone while who is followed cannot be read', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    client.shares.mockRejectedValue(new Error('disk'))
    await open()
    expect(reminder.off).not.toHaveBeenCalled()
  })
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
    expect(screen.getByText(/This phone has no check-in from today/)).toBeTruthy()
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

  it('says one was deleted while it is the latest that is missing, not when or which (KV-325)', async () => {
    client.read.mockResolvedValue({ ...HELD, deleted: { count: 1, latest: true } })
    await open()
    expect(screen.getByText(/^1 check-in sent to this phone was deleted on their check-in computer/)).toBeTruthy()
    cleanup()
    // A later one has come since: the history still says it, and this screen need not.
    client.read.mockResolvedValue({ ...HELD, deleted: { count: 2, latest: false } })
    await open()
    expect(document.body.textContent).not.toContain('deleted on their')
    await press('History and trends')
    expect(screen.getByText(/^2 check-ins sent to this phone were deleted/)).toBeTruthy()
  })

  it('never says none has come when all that came were deleted', async () => {
    client.read.mockResolvedValue({ ...HELD, checkIns: [], deleted: { count: 3, latest: true } })
    await open()
    expect(document.body.textContent).toContain('3 check-ins sent to this phone were deleted')
    expect(document.body.textContent).not.toContain('has reached this phone yet')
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

  it('goes back by the phone’s own Back only where the screen has a way back (KV-329)', async () => {
    shares = []
    await open()
    await press('Follow someone')
    expect(await phoneBack()).toBe(true)
    expect(screen.getByRole('heading', { name: 'Latest check-ins' })).toBeTruthy()
    cleanup()

    // One under way is stopped by its own button or not at all: leaving the app keeps it.
    await begin()
    expect(await phoneBack()).toBe(false)
    expect(client.pairing.cancel).not.toHaveBeenCalled()
    expect(screen.getByRole('heading', { name: 'Pairing' })).toBeTruthy()
    client.pairing.poll.mockResolvedValue({ step: 'closed', reason: 'ended', words: 'It ran out.' })
    await pass(JOIN_POLL_MS)
    expect(await phoneBack()).toBe(true)
    expect(screen.getByRole('heading', { name: 'Latest check-ins' })).toBeTruthy()
  })

  it('does not go back while a pairing is starting, which would go on behind the list (KV-329)', async () => {
    shares = []
    await open()
    await press('Follow someone')
    client.pairing.start.mockReturnValue(new Promise(() => undefined))
    await press('Start pairing')
    expect(await phoneBack()).toBe(false)
    expect(screen.getByRole('heading', { name: 'Follow someone' })).toBeTruthy()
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
    expect(screen.getAllByText(/earliest check-in shown here .*14.*may hold earlier ones/)).toHaveLength(1)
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
    expect(screen.getAllByText(/earliest check-in shown here/)).toHaveLength(2)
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

  /** The chart, 300 wide, and a finger on it. */
  const plot = () => {
    const svg = screen.getByRole('img', { name: /^Pulse/ })
    vi.spyOn(svg, 'getBoundingClientRect').mockReturnValue({ left: 0, width: 300 } as DOMRect)
    const area = svg.querySelector('[data-pointer-area]')!
    const at = (clientX: number) => ({ clientX, pointerType: 'touch' })
    return {
      svg,
      area,
      tap: (x: number) => {
        fireEvent.pointerDown(area, at(x))
        fireEvent.pointerUp(area, at(x))
        fireEvent.pointerLeave(area, at(x))
      },
      scroll: (x: number) => {
        fireEvent.pointerDown(area, at(x))
        fireEvent.pointerMove(area, at(x))
        fireEvent.pointerCancel(area, at(x))
        fireEvent.pointerLeave(area, at(x))
      },
    }
  }

  it('is drawn for a phone, and shows a day tapped until it is tapped again', async () => {
    client.read.mockResolvedValue(holding(...daily(6)))
    await openHistory()
    const { svg, tap, area } = plot()
    // Near a phone's own width, or the text is drawn at half its size.
    expect(svg.getAttribute('viewBox')).toBe('0 0 300 200')
    tap(226)
    expect(screen.getByRole('tooltip').textContent).toContain('latest')
    tap(32)
    expect(screen.getByRole('tooltip').textContent).toContain('15')
    tap(32)
    expect(screen.queryByRole('tooltip')).toBeNull()
    fireEvent.pointerMove(area, { clientX: 32, pointerType: 'mouse' })
    expect(screen.getByRole('tooltip')).toBeTruthy()
    fireEvent.pointerLeave(area, { pointerType: 'mouse' })
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('picks no day for a finger that came down on the chart to scroll (review of #322)', async () => {
    client.read.mockResolvedValue(holding(...daily(6)))
    await openHistory()
    const { scroll, tap, area } = plot()
    scroll(100)
    expect(screen.queryByRole('tooltip')).toBeNull()
    // Nor for one that slides and lifts without being cancelled, as Chromium can send it.
    fireEvent.pointerDown(area, { clientX: 100, clientY: 20, pointerType: 'touch' })
    fireEvent.pointerUp(area, { clientX: 100, clientY: 80, pointerType: 'touch' })
    expect(screen.queryByRole('tooltip')).toBeNull()
    tap(32)
    scroll(226)
    expect(screen.getByRole('tooltip').textContent).toContain('15')
  })

  it('keeps to the day tapped when a new check-in moves every day along (review of #322)', async () => {
    // Fifteen on the chart. The day before the first goes as the next arrives.
    const all = daily(16)
    client.read.mockResolvedValue(holding(...all.slice(0, 15)))
    await openHistory()
    const { tap } = plot()
    tap(32 + (194 * 5) / 14)
    const before = screen.getByRole('tooltip').textContent
    expect(before).toContain('10')
    client.read.mockResolvedValue(holding(...all))
    await press('Ask for new check-ins')
    expect(screen.getByRole('tooltip').textContent).toBe(before)
    // And it goes with its day, never to another.
    client.read.mockResolvedValue(holding(...all.slice(-3)))
    await press('Ask for new check-ins')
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
    expect(document.body.textContent).not.toMatch(/September|earliest check-in/)
    client.forget.mockImplementation(async () => void (shares = []))
    await press('Take this off the list')
    expect(screen.getByRole('heading', { name: 'Latest check-ins' })).toBeTruthy()
  })

  it('stays, with what is held, when the relay says it ended and nobody signed that (KV-317)', async () => {
    await openHistory()
    client.receive.mockResolvedValue({ kind: 'ended-unconfirmed' })
    await press('Ask for new check-ins')
    expect(screen.getByRole('status').textContent).toContain('The relay says that sharing')
    expect(document.querySelector('article')).not.toBeNull()
  })

  it('has a way back even when it cannot be drawn', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await openHistory()
    client.read.mockResolvedValue({ ...HELD, aside: null as never })
    await press('Ask for new check-ins')
    expect(screen.getByText(/This history could not be shown/)).toBeTruthy()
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
    expect(lines()).toEqual(['MumLooks normal', 'DadLooks different (pulse above usual, and 2 more)'])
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
    expect(lines()[0]).toBe('MumLooks different (pulse above usual, and 2 more); then Looks normal')
    // An old verdict is not news of today.
    expect(lines()[1]).toMatch(/^DadLast check-in .*18/)
    expect(lines()[1]).not.toContain('normal')
  })

  it('says what was noted under a verdict that looks normal too, and never how much it counts (KV-43)', async () => {
    shares = [MUM, DAD]
    const pain = { answers: { painReported: true } } as const
    held(
      holding(checkIn('p', '2026-09-20T09:00:00.000Z', pain)),
      holding(checkIn('q', '2026-09-20T09:00:00.000Z', { ...pain, vitals: NOTHING })),
    )
    await open()
    // With no reading to score nothing is noted, on the card either: the answers are there.
    expect(lines()).toEqual(['MumLooks normal (pain reported)', 'DadNot enough to say'])
  })

  it.each([
    ['HRV unlike their usual', 'HRV unlike their usual'],
    ['SpO2 below usual', 'SpO2 below usual'],
    ['HbA1c reported', 'HbA1c reported'],
    ['A meal skipped', 'a meal skipped'],
    ['Tired', 'tired'],
  ])('leaves an abbreviation a newer rule may begin with as it is: %s (KV-43)', async (title, said) => {
    shares = [MUM, DAD]
    const record = checkIn('n', '2026-09-20T09:00:00.000Z')
    const rule = { id: 'new', title, explanation: 'It was.', severity: 0.1 }
    held(holding({ ...record, assessment: { ...record.assessment!, rulesVersion: 99, firedRules: [rule] } }), holding())
    await open()
    expect(lines()[0]).toBe(`MumLooks normal (${said})`)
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

  it('does not say of one whose check-ins were all deleted that none has come', async () => {
    shares = [MUM, DAD]
    held({ ...HELD, checkIns: [], deleted: { count: 1, latest: true } }, holding())
    await open()
    expect(lines()).toEqual(['MumNo check-in to show', 'DadNo check-in yet'])
  })

  it('goes from one person’s history to another’s, leaving nothing of the first', async () => {
    shares = [MUM, DAD]
    held(holding(...daily(DAYS_AT_ONCE + 2)), holding(...daily(DAYS_AT_ONCE + 1, LOOKS_DIFFERENT)))
    await open()
    fireEvent.click(screen.getAllByRole('button', { name: 'History and trends' })[0]!)
    await settle()
    await press('Show earlier check-ins')
    expect(document.querySelectorAll('article')).toHaveLength(DAYS_AT_ONCE + 2)
    await press('Go to Dad')
    expect(document.activeElement?.textContent).toBe('Dad')
    // From his latest fortnight, however far back the last one was read.
    expect(document.querySelectorAll('article')).toHaveLength(DAYS_AT_ONCE)
    expect(screen.getAllByText('Looks different')).toHaveLength(DAYS_AT_ONCE)
    expect(screen.queryByText('Looks normal')).toBeNull()
  })

  it('comes back to the person whose history was open, with nothing to wait for (review of #322)', async () => {
    shares = [MUM, DAD]
    held(HELD, holding(checkIn('w', '2026-09-20T09:00:00.000Z', LOOKS_DIFFERENT)))
    await open()
    const asked = client.receive.mock.calls.length
    fireEvent.click(screen.getAllByRole('button', { name: 'History and trends' })[1]!)
    // Drawn from what the list had, before anything is read or asked.
    expect(document.querySelectorAll('article')).toHaveLength(1)
    await settle()
    fireEvent.click(screen.getByRole('button', { name: 'Back to the latest check-ins' }))
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Dad' }))
    expect(lines()).toEqual(['MumLooks normal', 'DadLooks different (pulse above usual, and 2 more)'])
    expect(screen.queryByText('Asking…')).toBeNull()
    await settle()
    expect(client.receive).toHaveBeenCalledTimes(asked)
    // And each is asked after when it would have been, not that long after coming back.
    await pass(ASK_EVERY_MS)
    expect(client.receive).toHaveBeenCalledTimes(asked + 2)
  })

  it('comes back the same way by the phone’s own Back, which then leaves the app (KV-329)', async () => {
    shares = [MUM, DAD]
    held(HELD, holding(checkIn('w', '2026-09-20T09:00:00.000Z', LOOKS_DIFFERENT)))
    await open()
    expect(await phoneBack()).toBe(false)
    fireEvent.click(screen.getAllByRole('button', { name: 'History and trends' })[1]!)
    await settle()
    expect(await phoneBack()).toBe(true)
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Dad' }))
    expect(lines()).toEqual(['MumLooks normal', 'DadLooks different (pulse above usual, and 2 more)'])
    expect(await phoneBack()).toBe(false)
  })

  it('is due when it was, however the screens were gone between (review of #322)', async () => {
    await open()
    await pass(ASK_EVERY_MS - 1000)
    await press('History and trends')
    expect(client.receive).toHaveBeenCalledTimes(1)
    await pass(1000)
    expect(client.receive).toHaveBeenCalledTimes(2)
  })

  it.each<[string, unknown]>([
    ['nor its line worked out', null],
    ['though its line could be', { some: () => false }],
  ])('goes to the box that says so when a section cannot be drawn, %s (review of #322)', async (_, aside) => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    shares = [MUM, DAD]
    held(HELD, { ...HELD, aside: aside as never })
    await open()
    expect(lines()).toEqual(['MumLooks normal', 'DadCould not be shown'])
    fireEvent.click(within(screen.getByRole('navigation')).getByRole('button', { name: /Dad/ }))
    expect(document.activeElement?.textContent).toMatch(/^Dad: these check-ins could not be shown/)
  })

  it('tells two unnamed people paired on one day apart, wherever one is named (review of #322)', async () => {
    shares = [
      { ...MUM, name: null, pairedAt: '2026-09-18T12:00:00.000Z' },
      { ...DAD, name: null, pairedAt: '2026-09-18T12:07:00.000Z' },
    ]
    held(HELD, HELD)
    await open()
    expect(new Set(lines()).size).toBe(2)
    fireEvent.click(screen.getAllByRole('button', { name: 'History and trends' })[0]!)
    await settle()
    const title = screen.getByRole('heading', { level: 1 }).textContent
    expect(screen.getByRole('button', { name: /^Go to/ }).textContent).not.toBe(`Go to ${title}`)
  })
})
