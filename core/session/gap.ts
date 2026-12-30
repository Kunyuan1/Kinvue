import { localDateOf } from './time'
import type { SessionRecord } from './types'

/**
 * Whether it has been longer than usual since a person's last check-in (KV-346, for #44).
 *
 * From the same room a day without one is obvious; from three hours away it is silence. What
 * is usual is this person's own, as everything here is: somebody who checks in twice a week
 * has not missed the days between.
 *
 * **A fact about the days, never about the person.** It is no verdict, has no severity, and
 * nothing in `core/scoring` or `core/baseline` reads it: absence is reported, not scored. The
 * words name no cause, since none is known, and call nothing missed, which would make a
 * skipped day a failure of theirs.
 */

/**
 * How many of their most recent gaps between check-in days say what is usual. A fortnight of
 * them for somebody who checks in daily; further back for somebody who does not, as the
 * baseline's window is.
 */
export const USUAL_GAPS = 14

/**
 * Below this many, nothing is said: a week of check-in days. Not a measured number, but fewer
 * would call the first few days of trying the app out a habit.
 */
export const MIN_USUAL_GAPS = 6

/**
 * One gap in this many may be longer than what is called usual, so one holiday or one stay in
 * hospital does not hide the next fortnight's. With fewer gaps than this there is no such
 * allowance, and usual is the longest there has been.
 */
export const ONE_UNUSUAL_IN = 10

/** Which check-ins, and where each was taken: all this reads of one. */
type Taken = Pick<SessionRecord, 'capturedAt' | 'timeZone' | 'seeded'>

export interface LongGap<T> {
  /** The last check-in. */
  last: T
  /** Days since it, by the calendar where it was taken: at least 2, so a whole day without. */
  days: number
  /** The next check-in usually comes within this many days, */
  usual: number
  /** as it did this many times, */
  within: number
  /** of this many. */
  of: number
}

/** Whole days from one `YYYY-MM-DD` to another. */
const daysApart = (from: string, to: string): number =>
  Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000)

/**
 * Whole days since a check-in, by the calendar where it was taken; or null where which day it
 * was, or is, is not known. Below zero by a clock set back.
 */
export function daysSince(checkIn: Taken, now: number): number | null {
  const day = localDateOf(checkIn)
  const today = localDateOf({ capturedAt: isoOf(now), timeZone: checkIn.timeZone })
  return day === null || today === null ? null : daysApart(day, today)
}

/**
 * The gap since the last of `checkIns`, when it is longer than usual for them, or null: too few
 * to know, a date not known, or nothing out of the ordinary. `checkIns` are one person's, in
 * any order. One the camera could not use counts as any other does: they sat down for it.
 *
 * Counted in days and never in hours. Today is not over, so a check-in due today is not late;
 * the first that can be said is the day after one went by, which is also as soon as something
 * that is not an alert should say it.
 */
export function longerThanUsual<T extends Taken>(
  checkIns: readonly T[],
  now: number,
): LongGap<T> | null {
  // A seeded day is invented, and so is what is usual among them.
  const taken = checkIns
    .filter((c) => c.seeded !== true)
    .sort((a, b) => a.capturedAt.localeCompare(b.capturedAt))
  const last = taken.at(-1)
  if (last === undefined) return null
  const days = daysSince(last, now)
  let later = localDateOf(last)
  if (days === null || later === null) return null

  const gaps: number[] = []
  for (const c of taken.reverse()) {
    if (gaps.length === USUAL_GAPS) break
    const day = localDateOf(c)
    // Which day is not known, so neither is how long before or after it anything was.
    if (day === null) break
    // The same day again, or an earlier date reached by travelling west: no gap.
    if (day >= later) continue
    gaps.push(daysApart(day, later))
    later = day
  }
  if (gaps.length < MIN_USUAL_GAPS) return null

  gaps.sort((a, b) => a - b)
  const usual = gaps[gaps.length - 1 - Math.floor(gaps.length / ONE_UNUSUAL_IN)]
  if (usual === undefined || days <= usual) return null
  return { last, days, usual, within: gaps.filter((g) => g <= usual).length, of: gaps.length }
}

/** An instant as records write it, or a date that is none for a clock that is not a time. */
const isoOf = (now: number): string =>
  Number.isFinite(now) && Math.abs(now) <= 8.64e15 ? new Date(now).toISOString() : ''

/**
 * What the gap is longer than, in the numbers it rests on: "Usually the next one comes within 2
 * days, as it did 13 of the last 14 times."
 */
export const usualGapWords = ({ usual, within, of }: LongGap<unknown>): string =>
  `Usually the next one comes ${usual === 1 ? 'the next day' : `within ${String(usual)} days`}, ` +
  `as it did ${within === of ? `all of the last ${String(of)} times` : `${String(within)} of the last ${String(of)} times`}.`
