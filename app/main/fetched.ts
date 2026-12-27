import {
  DELIVERY_RETENTION_MS,
  isKey,
  isObject,
  MAX_DELIVERIES_KEPT_PER_VIEWER,
  REQUEST_WINDOW_MS,
} from '@kinvue/core/sync/protocol'
import type { RelayAnswer } from './relay-client'

/** One viewer's times, as the relay recorded them. */
export interface Fetched {
  /** Oldest first, inside the window. */
  times: number[]
  /**
   * Whether the relay may have dropped older times to keep its newest: a list this long may
   * have been cut, and nothing in the answer says so (`MAX_DELIVERIES_KEPT_PER_VIEWER`).
   * Of the list as it came, before any time outside this computer's window is left out
   * (review of #312).
   */
  mayBeCut: boolean
}

/** One viewer's times, or null when they are not what a relay records. */
function timesIn(raw: unknown, now: number): Fetched | null {
  if (!Array.isArray(raw) || raw.length > MAX_DELIVERIES_KEPT_PER_VIEWER) return null
  if (!raw.every((t): t is number => Number.isSafeInteger(t) && t >= 0)) return null
  if (raw.some((t) => t > now + REQUEST_WINDOW_MS)) return null
  return {
    times: raw.filter((t) => now - t < DELIVERY_RETENTION_MS).sort((a, b) => a - b),
    mayBeCut: raw.length === MAX_DELIVERIES_KEPT_PER_VIEWER,
  }
}

/**
 * When each viewer's phone fetched check-ins, from the relay's answer to
 * GET /v1/deliveries (KV-311): the record #31 has the person shown, and the defence #36's
 * T1 rests on. It is the relay's, not the phone's: a viewer who never acknowledges still
 * has each fetch recorded, so this is read from `fetchedAt` and never from `ackedThrough`.
 *
 * **Each viewer apart** (review of #312). `viewersAtRelay` reads the same answer whole or
 * not at all, because it decides who is confirmed; this only shows, and one bad value must
 * not hide everyone else's record. A viewer whose times cannot be read is null, not known,
 * and never one who fetched nothing. The whole answer is null when it is not one at all.
 *
 * - A time that is not one, or more of them than the relay keeps, is not a record.
 * - Nor is a time still to come, past the difference between the two clocks that a signed
 *   request already allows (`REQUEST_WINDOW_MS`).
 * - A viewer listed twice is not known: either could be the record.
 * - Times older than the window are left out, so "in the last 30 days" is true of the rest.
 * - They are put in order here: the relay appends as its clock reads, which can step back.
 */
export function fetchedIn(answer: RelayAnswer | null, now: number): Map<string, Fetched | null> | null {
  if (answer === null || answer.status !== 200 || !isObject(answer.body)) return null
  const { viewers } = answer.body
  if (!Array.isArray(viewers)) return null
  const fetched = new Map<string, Fetched | null>()
  for (const v of viewers) {
    // One whose key cannot be read is nobody here's record: whoever it was is not listed.
    if (!isObject(v) || !isKey(v.viewer)) continue
    fetched.set(v.viewer, fetched.has(v.viewer) ? null : timesIn(v.fetchedAt, now))
  }
  return fetched
}
