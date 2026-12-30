// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import DeliveryLine, { DELIVERY_REFRESH_MS } from '../renderer/components/DeliveryLine'
import { type CheckInDelivery, deliveryLines } from '../shared/sharing'

/** The line under the latest check-in (KV-304): what it says, and when it asks again. */

let answers: CheckInDelivery[]
let asked: Array<[string, string]>
beforeEach(() => {
  vi.useFakeTimers()
  answers = []
  asked = []
  Object.defineProperty(window, 'kinvue', {
    configurable: true,
    value: {
      checkInDelivery: (personId: string, id: string) => {
        asked.push([personId, id])
        const next = answers.length > 1 ? answers.shift()! : answers[0]!
        return Promise.resolve(next)
      },
    },
  })
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

const settle = async (): Promise<void> => {
  await act(async () => {
    await Promise.resolve()
  })
}

describe('deliveryLines', () => {
  it('says each state in words for the caregiver, naming the viewer', () => {
    const lines = deliveryLines({
      viewers: [
        { shareId: 'share-ana', name: 'Ana', state: 'collected' },
        { shareId: 'share-ben', name: 'Ben', state: 'sent' },
        { shareId: 'share-cy', name: 'Cy', state: 'waiting' },
        { shareId: 'share-di', name: 'Di', state: 'not-sendable' },
      ],
      unreachableSince: null,
    })
    expect(lines).toEqual([
      "Ana's phone has this check-in.",
      'Sent for Ben. Their phone has not collected it yet.',
      'Not sent to Cy yet.',
      'This check-in is too long to send, so Di is not sent it.',
    ])
  })

  it('says since when the relay has not been reached, beside what waits, with the day when not today', () => {
    const at = new Date(2026, 11, 16, 14, 5).getTime()
    const waiting = { viewers: [{ shareId: 'share-cy', name: 'Cy', state: 'waiting' as const }], unreachableSince: at }
    const time = new Date(at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
    expect(deliveryLines(waiting, new Date(2026, 11, 16, 18, 0).getTime())).toEqual([
      `Not sent to Cy yet. The relay has not been reached since ${time}; it is tried again on its own.`,
    ])
    // Three days on, the day is said too (review of #305).
    const day = new Date(at).toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })
    expect(deliveryLines(waiting, new Date(2026, 11, 19, 9, 0).getTime())).toEqual([
      `Not sent to Cy yet. The relay has not been reached since ${time} on ${day}; it is tried again on its own.`,
    ])
  })

  it('says why a viewer is not sent to when the relay would not take them, for each reason (review of #305)', () => {
    const lines = deliveryLines({
      viewers: (['not-held', 'behind', 'ahead', 'full', 'refused'] as const).map((why, i) => ({
        shareId: `share-${String(i)}`,
        name: 'Ana',
        state: 'stuck' as const,
        why,
      })),
      unreachableSince: null,
    })
    expect(lines).toEqual([
      'Not sent to Ana: the relay does not know their phone, and did not take it back. If the relay was restored from a backup, it needs its newest one. If that does not help, remove Ana and pair their phone again.',
      'Not sent to Ana: the relay says their phone has less than it said before, as a relay restored from an older backup would. It needs its newest one.',
      'Not sent to Ana: the relay says their phone has more than this computer ever sent it, so nothing more is sent there.',
      'Not sent to Ana: their mailbox at the relay is full. It empties as their phone collects, and this computer tries again on its own.',
      'Not sent to Ana: the relay refused it. This computer tries again on its own.',
    ])
  })
})

describe('DeliveryLine', () => {
  it('draws nothing for a check-in sent to nobody', async () => {
    answers = [{ viewers: [], unreachableSince: null }]
    const { container } = render(<DeliveryLine personId="p" checkInId="a" />)
    await settle()
    expect(container.innerHTML).toBe('')
    expect(asked).toEqual([['p', 'a']])
  })

  it('asks again while a phone may yet collect it, and stops once it has', async () => {
    answers = [
      { viewers: [{ shareId: 'share-ana', name: 'Ana', state: 'waiting' }], unreachableSince: null },
      { viewers: [{ shareId: 'share-ana', name: 'Ana', state: 'sent' }], unreachableSince: null },
      { viewers: [{ shareId: 'share-ana', name: 'Ana', state: 'collected' }], unreachableSince: null },
    ]
    render(<DeliveryLine personId="p" checkInId="a" />)
    await settle()
    expect(screen.getByText('Not sent to Ana yet.')).toBeTruthy()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DELIVERY_REFRESH_MS)
    })
    expect(screen.getByText('Sent for Ana. Their phone has not collected it yet.')).toBeTruthy()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DELIVERY_REFRESH_MS)
    })
    expect(screen.getByText("Ana's phone has this check-in.")).toBeTruthy()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DELIVERY_REFRESH_MS * 3)
    })
    expect(asked).toHaveLength(3)
  })

  it('draws a line for each of two viewers with one name (review of #305)', async () => {
    const said = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    answers = [
      {
        viewers: [
          { shareId: 'share-1', name: 'Ana', state: 'collected' },
          { shareId: 'share-2', name: 'Ana', state: 'collected' },
        ],
        unreachableSince: null,
      },
    ]
    render(<DeliveryLine personId="p" checkInId="a" />)
    await settle()
    expect(screen.getAllByText("Ana's phone has this check-in.")).toHaveLength(2)
    // React says so when two rows share a key.
    expect(said.mock.calls.some((c) => String(c[0]).includes('same key'))).toBe(false)
    said.mockRestore()
  })

  it('draws nothing, and does not throw, when it cannot be read', async () => {
    const said = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    Object.defineProperty(window, 'kinvue', {
      configurable: true,
      value: { checkInDelivery: () => Promise.reject(new Error('gone')) },
    })
    const { container } = render(<DeliveryLine personId="p" checkInId="a" />)
    await settle()
    expect(container.innerHTML).toBe('')
    expect(said).toHaveBeenCalled()
    said.mockRestore()
  })
})
