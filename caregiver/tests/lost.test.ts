import { describe, expect, it } from 'vitest'
import { APART_MS, type Lost, lostAgain, lostOf, lostSince } from '../lost'

/** When a relay has been no use for long enough to offer to stop following (KV-364). */

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
const T0 = Date.parse('2026-09-01T09:00:00Z')

/** Asks that came to nothing, each at so many days after the first. */
const askedOn = (...days: number[]): Lost | null =>
  days.reduce<Lost | null>((lost, day) => lostAgain(lost, T0 + day * DAY), null)

describe('a relay that is no use', () => {
  it('is long enough after a week of asking every day, and says since when', () => {
    expect(lostSince(askedOn(0, 1, 2, 3, 4, 5, 6))).toBeNull()
    expect(lostSince(askedOn(0, 1, 2, 3, 4, 5, 6, 7))).toBe(T0)
    expect(lostSince(null)).toBeNull()
  })

  it('is not by two asks far apart, and is by a third', () => {
    expect(lostSince(askedOn(0, 14))).toBeNull()
    expect(lostSince(askedOn(0, 14, 28))).toBe(T0)
  })

  it('is not by many asks in a few days', () => {
    expect(lostSince(askedOn(0, 1, 2, 3))).toBeNull()
    const often = Array.from({ length: 200 }, (_, i) => i * (5 / 60 / 24))
    expect(askedOn(...often)).toMatchObject({ times: 1 })
  })

  it('counts somebody who looks a little earlier each day', () => {
    expect(askedOn(0, 0.9, 1.8)).toMatchObject({ times: 3 })
    const one = askedOn(0)!
    expect(lostAgain(one, T0 + APART_MS - 1)).toBe(one)
  })

  it('starts again from a clock that had been ahead, and not from one put back a little', () => {
    expect(lostSince(askedOn(0, 1, 400))).toBe(T0)
    expect(askedOn(0, 1, 400, 2)).toEqual({ since: T0 + 2 * DAY, last: T0 + 2 * DAY, times: 1 })
    const before = askedOn(0, 1, 2)!
    expect(lostAgain(before, T0 + 2 * DAY - HOUR)).toBe(before)
  })

  it('is nothing known, when what was kept is not one', () => {
    const lost = askedOn(0, 1)
    expect(lostOf(JSON.parse(JSON.stringify(lost)))).toEqual(lost)
    for (const not of [undefined, null, 3, {}, { since: 1, last: 2 }, { since: '1', last: 2, times: 3 },
      // Whole numbers, and none that this app would have written (review of #366).
      { since: 1, last: 2, times: 0 }, { since: 3, last: 2, times: 3 }, { since: -1, last: 2, times: 3 },
    ]) {
      expect(lostOf(not)).toBeNull()
    }
  })
})
