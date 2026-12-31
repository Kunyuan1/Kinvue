import { isObject } from '@kinvue/core/sync/protocol'

/**
 * How long a share's relay has been no use to this phone (KV-364): it did not answer, does not
 * know this phone, or is something else by now. After about a week of it the caregiver may let
 * the share go, which nothing else would ever offer: a relay that is gone cannot say that
 * sharing ended.
 *
 * Not at once, since a relay started again after a break-in knows no phone until Kinvue is opened
 * at the check-in computer, which then puts each one back (KV-351).
 *
 * **Counted by the times this phone asked**, not by the calendar alone: two asks a fortnight
 * apart, both with no signal, are not a fortnight's silence. Whoever opens the app once a week is
 * still offered it, on the third week.
 */
export interface Lost {
  /** The first ask of these that came to nothing, by this phone's clock. */
  since: number
  /** The last one counted. */
  last: number
  /** How many, each at least `APART_MS` after the one before. */
  times: number
}

/** The least from the first to the last. */
export const LOST_FOR_MS = 7 * 24 * 60 * 60 * 1000
/** How many it takes. */
export const LOST_TIMES = 3
/** A day, less what somebody who looks every day may be early by. */
export const APART_MS = 20 * 60 * 60 * 1000

/** What is known once another ask, at `now`, has come to nothing. The same object if it adds nothing. */
export function lostAgain(before: Lost | null, now: number): Lost {
  // Counted by a clock that was ahead, and has been put right: it says nothing of how long.
  // One put forward is not told from somebody who opens the app once a month, so it does shorten
  // the week. It takes three asks still, and where a relay does answer it says the clock is out.
  if (before === null || before.last - now > APART_MS) return { since: now, last: now, times: 1 }
  if (now - before.last < APART_MS) return before
  return { ...before, last: now, times: before.times + 1 }
}

/** Since when, once it has gone on for long enough to offer to stop following. */
export const lostSince = (lost: Lost | null): number | null =>
  lost !== null && lost.times >= LOST_TIMES && lost.last - lost.since >= LOST_FOR_MS ? lost.since : null

/** As kept. Anything else is nothing known: it is counted again, and must not cost the list. */
export function lostOf(value: unknown): Lost | null {
  if (!isObject(value)) return null
  const { since, last, times } = value as Record<keyof Lost, number>
  if (![since, last, times].every(Number.isSafeInteger)) return null
  return since >= 0 && last >= since && times >= 1 ? { since, last, times } : null
}
