import { useEffect, useMemo, useState } from 'react'
import { longerThanUsual, usualGapWords } from '@kinvue/core/session/gap'
import { recordsOf } from '@kinvue/core/session/people'
import type { SessionRecord } from '@kinvue/core/session/types'
import { dayOf } from '../../shared/sharing'

/** How often the day is looked at again: this page can be left open for days. */
export const DAY_CHECK_MS = 60 * 60 * 1000

/**
 * That it has been longer than usual since their last check-in (KV-346), or nothing. A plain
 * sentence among the others about them, in no colour: it is not a verdict, and it is read at
 * the computer they check in at, so it asks nothing of them and calls nothing missed.
 *
 * Of the check-ins *here*: one they took and deleted is not among them.
 */
export default function SinceLast({
  sessions,
  personId,
  name,
}: {
  sessions: readonly SessionRecord[]
  personId: string
  name: string
}): React.JSX.Element | null {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const look = (): void => setNow(Date.now())
    const timer = setInterval(look, DAY_CHECK_MS)
    // A computer that slept through the night runs no timer in it.
    document.addEventListener('visibilitychange', look)
    window.addEventListener('focus', look)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', look)
      window.removeEventListener('focus', look)
    }
  }, [])
  const gap = useMemo(
    () => longerThanUsual(recordsOf(sessions, personId), now),
    [sessions, personId, now],
  )
  if (gap === null) return null
  return (
    <p className="mt-3 text-sm">
      The last check-in here was {gap.days} days ago, on {dayOf(gap.last)}. That is longer than
      usual for {name}. {usualGapWords(gap)}
    </p>
  )
}
