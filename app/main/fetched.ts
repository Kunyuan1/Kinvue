import {
  DELIVERY_RETENTION_MS,
  isKey,
  isObject,
  MAX_DELIVERIES_KEPT_PER_VIEWER,
  REQUEST_WINDOW_MS,
} from '@kinvue/core/sync/protocol'
import type { RelayAnswer } from './relay-client'

/**
 * When each viewer's phone fetched check-ins, from the relay's answer to
 * GET /v1/deliveries (KV-311): the record #31 has the person shown, and the defence #36's
 * T1 rests on. It is the relay's, not the phone's: a viewer who never acknowledges still
 * has each fetch recorded, so this is read from `fetchedAt` and never from `ackedThrough`.
 *
 * **Whole or not at all**, as `viewersAtRelay` reads the same answer: a viewer whose times
 * cannot be read must not come out as one who fetched nothing. Null says it cannot be told.
 *
 * - A time that is not one, or more of them than the relay keeps, is not the relay's answer.
 * - A time still to come is refused too, past the difference between the two clocks that a
 *   signed request already allows (`REQUEST_WINDOW_MS`).
 * - Times older than the window are left out, so "in the last 30 days" is true of the rest.
 * - They are put in order here: the relay appends as its clock reads, which can step back.
 */
export function fetchedIn(answer: RelayAnswer | null, now: number): Map<string, number[]> | null {
  if (answer === null || answer.status !== 200 || !isObject(answer.body)) return null
  const { viewers } = answer.body
  if (!Array.isArray(viewers)) return null
  const fetched = new Map<string, number[]>()
  for (const v of viewers) {
    if (!isObject(v) || !isKey(v.viewer) || fetched.has(v.viewer)) return null
    const times: unknown = v.fetchedAt
    if (!Array.isArray(times) || times.length > MAX_DELIVERIES_KEPT_PER_VIEWER) return null
    if (!times.every((t): t is number => Number.isSafeInteger(t) && t >= 0)) return null
    if (times.some((t) => t > now + REQUEST_WINDOW_MS)) return null
    fetched.set(
      v.viewer,
      times.filter((t) => now - t < DELIVERY_RETENTION_MS).sort((a, b) => a - b),
    )
  }
  return fetched
}

/**
 * Whether the relay may have dropped older times to keep its newest: a list this long may
 * have been cut, and nothing in the answer says so (`MAX_DELIVERIES_KEPT_PER_VIEWER`).
 */
export const mayBeCut = (times: readonly number[]): boolean =>
  times.length >= MAX_DELIVERIES_KEPT_PER_VIEWER
