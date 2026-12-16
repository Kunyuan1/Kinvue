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
        { name: 'Ana', state: 'collected' },
        { name: 'Ben', state: 'sent' },
        { name: 'Cy', state: 'waiting' },
        { name: 'Di', state: 'not-sendable' },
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

  it('says since when the relay has not been reached, beside what waits', () => {
    const at = new Date(2026, 11, 16, 14, 5).getTime()
    const [line] = deliveryLines({ viewers: [{ name: 'Cy', state: 'waiting' }], unreachableSince: at })
    const time = new Date(at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
    expect(line).toBe(`Not sent to Cy yet. The relay has not been reached since ${time}; it is tried again on its own.`)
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
      { viewers: [{ name: 'Ana', state: 'waiting' }], unreachableSince: null },
      { viewers: [{ name: 'Ana', state: 'sent' }], unreachableSince: null },
      { viewers: [{ name: 'Ana', state: 'collected' }], unreachableSince: null },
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
