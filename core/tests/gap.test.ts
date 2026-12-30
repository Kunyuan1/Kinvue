import { describe, expect, it } from 'vitest'
import { daysSince, longerThanUsual, MIN_USUAL_GAPS, usualGapWords, USUAL_GAPS } from '../session/gap'

const DAY = 86_400_000
/** Midday UTC on 1 March, a Sunday, and `n` days after it. */
const at = (n: number): number => Date.UTC(2026, 2, 1, 12) + n * DAY
const on = (n: number, timeZone: string | undefined = 'UTC'): { capturedAt: string; timeZone?: string } => ({
  capturedAt: new Date(at(n)).toISOString(),
  ...(timeZone === undefined ? {} : { timeZone }),
})
/** Check-ins a gap apart, the first on day 0; and the day of the last. */
function apart(...gaps: number[]): { checkIns: ReturnType<typeof on>[]; last: number } {
  let day = 0
  const checkIns = [on(0), ...gaps.map((g) => on((day += g)))]
  return { checkIns, last: day }
}
const daily = (n: number): number[] => Array.from({ length: n }, () => 1)

describe('whether it has been longer than usual since a check-in (KV-346)', () => {
  it('says so for somebody daily once a whole day has gone by without one', () => {
    const { checkIns, last } = apart(...daily(14))
    expect(longerThanUsual(checkIns, at(last))).toBeNull()
    // The day after: today's may still come.
    expect(longerThanUsual(checkIns, at(last + 1))).toBeNull()
    expect(longerThanUsual(checkIns, at(last + 2))).toEqual({
      last: checkIns.at(-1),
      days: 2,
      usual: 1,
      within: 14,
      of: 14,
    })
  })

  it('goes by their own pattern: twice a week has not missed the days between', () => {
    const { checkIns, last } = apart(3, 4, 3, 4, 3, 4, 3, 4)
    for (const days of [1, 2, 3, 4]) expect(longerThanUsual(checkIns, at(last + days))).toBeNull()
    expect(longerThanUsual(checkIns, at(last + 5))).toMatchObject({ days: 5, usual: 4, within: 8, of: 8 })
  })

  it('does not let one long gap hide the next', () => {
    const { checkIns, last } = apart(...daily(6), 21, ...daily(7))
    expect(longerThanUsual(checkIns, at(last + 2))).toMatchObject({ usual: 1, within: 13, of: 14 })
    // Two are no longer an exception.
    const twice = apart(...daily(6), 3, ...daily(3), 3, ...daily(3))
    expect(longerThanUsual(twice.checkIns, at(twice.last + 3))).toBeNull()
    expect(longerThanUsual(twice.checkIns, at(twice.last + 4))).toMatchObject({ usual: 3 })
  })

  it('makes no such allowance while there are few', () => {
    const { checkIns, last } = apart(1, 1, 3, 1, 1, 1)
    expect(longerThanUsual(checkIns, at(last + 3))).toBeNull()
    expect(longerThanUsual(checkIns, at(last + 4))).toMatchObject({ usual: 3, within: 6, of: 6 })
  })

  it('says nothing before there is a usual', () => {
    expect(longerThanUsual([], at(0))).toBeNull()
    const few = apart(...daily(MIN_USUAL_GAPS - 1))
    expect(longerThanUsual(few.checkIns, at(few.last + 30))).toBeNull()
    const enough = apart(...daily(MIN_USUAL_GAPS))
    expect(longerThanUsual(enough.checkIns, at(enough.last + 30))).not.toBeNull()
  })

  it('reads only the most recent gaps, so a habit that changed is followed', () => {
    const { checkIns, last } = apart(...Array.from({ length: 20 }, () => 7), ...daily(USUAL_GAPS))
    expect(longerThanUsual(checkIns, at(last + 2))).toMatchObject({ usual: 1, of: USUAL_GAPS })
  })

  it('counts a day once however many there were on it, and in any order', () => {
    const { checkIns, last } = apart(...daily(6))
    const twice = [...checkIns, ...checkIns].reverse()
    expect(longerThanUsual(twice, at(last + 2))).toMatchObject({ within: 6, of: 6 })
    expect(twice).toHaveLength(14)
  })

  it('counts the days where the person is, not where the reader is', () => {
    // 12:00 UTC is 21:00 in Tokyo, whose next day starts three hours later.
    const { checkIns } = apart(...daily(6))
    const tokyo = checkIns.map((c) => ({ ...c, timeZone: 'Asia/Tokyo' }))
    const soon = at(7) + 4 * 3_600_000
    expect(longerThanUsual(checkIns, soon)).toBeNull()
    expect(longerThanUsual(tokyo, soon)).toMatchObject({ days: 2 })
  })

  it('is not put out by a clock change, or by a date come to twice in travelling', () => {
    // New York's clocks went forward on 8 March 2026: noon UTC on days 0 to 14 spans it.
    const { checkIns, last } = apart(...daily(14))
    const newYork = checkIns.map((c) => ({ ...c, timeZone: 'America/New_York' }))
    expect(longerThanUsual(newYork, at(last + 2))).toMatchObject({ days: 2, usual: 1, within: 14 })
    // On the 16th in Auckland, then later, and on the 15th, in Honolulu.
    const west = [...checkIns, on(14.4, 'Pacific/Auckland'), on(14.9, 'Pacific/Honolulu')]
    expect(longerThanUsual(west, at(15))).toBeNull()
    expect(longerThanUsual(west, at(16))).toMatchObject({ days: 2, usual: 1, within: 14, of: 14 })
  })

  it('says nothing where a day is not known, and reads no gap across one', () => {
    const { checkIns, last } = apart(...daily(14))
    const undated = (i: number): ReturnType<typeof on>[] =>
      checkIns.map((c, j) => (i === j ? { capturedAt: c.capturedAt } : c))
    expect(longerThanUsual(undated(14), at(last + 9))).toBeNull()
    expect(longerThanUsual(undated(10), at(last + 9))).toBeNull()
    expect(longerThanUsual(undated(7), at(last + 9))).toMatchObject({ of: 6 })
    expect(longerThanUsual(checkIns.map((c) => ({ ...c, timeZone: 'Not/AZone' })), at(last + 9))).toBeNull()
    expect(longerThanUsual(checkIns, Number.NaN)).toBeNull()
  })

  it('says nothing by a clock set back to before the last', () => {
    const { checkIns } = apart(...daily(14))
    expect(longerThanUsual(checkIns, at(3))).toBeNull()
  })

  it('counts the days since one where it was taken, or not at all', () => {
    // 22:00 UTC on the 2nd is the 3rd in Tokyo.
    expect(daysSince(on(0), at(1) + 10 * 3_600_000)).toBe(1)
    expect(daysSince(on(0, 'Asia/Tokyo'), at(1) + 10 * 3_600_000)).toBe(2)
    expect(daysSince({ capturedAt: on(0).capturedAt }, at(1))).toBeNull()
    expect(daysSince(on(0), Number.NaN)).toBeNull()
  })

  it('never reads an invented day', () => {
    const { checkIns, last } = apart(...daily(14))
    const seeded = checkIns.map((c) => ({ ...c, seeded: true }))
    expect(longerThanUsual(seeded, at(last + 9))).toBeNull()
    // Nor one among real ones as a sign that they checked in.
    expect(longerThanUsual([...checkIns, { ...on(last + 5), seeded: true }], at(last + 5))).toMatchObject({ days: 5 })
  })

  it('gives the numbers it rests on', () => {
    const gap = { last: null, days: 9 }
    expect(usualGapWords({ ...gap, usual: 1, within: 13, of: 14 })).toBe(
      'Usually the next one comes the next day, as it did 13 of the last 14 times.',
    )
    expect(usualGapWords({ ...gap, usual: 4, within: 8, of: 8 })).toBe(
      'Usually the next one comes within 4 days, as it did all of the last 8 times.',
    )
  })
})
