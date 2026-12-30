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
 * Of the check-ins *here*. One they took and deleted is not among them, and when it was taken is
 * not kept, so nothing is said once any was deleted since the last one here was taken (review of
 * #348): it could be the one that ended the gap, and deleting it is their own (KV-31). Nor until
 * that is known of the very list being drawn, which a deletion has just made shorter.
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
  const [deletion, setDeletion] = useState<{
    of: readonly SessionRecord[]
    personId: string
    at: string | null
  } | null>(null)
  useEffect(() => {
    let live = true
    window.kinvue.lastDeletedAt(personId).then(
      (at) => {
        if (live) setDeletion({ of: sessions, personId, at })
      },
      (err: unknown) => {
        console.error('Whether a check-in was deleted since the last could not be read.', err)
      },
    )
    return () => {
      live = false
    }
  }, [sessions, personId])
  const gap = useMemo(
    () => longerThanUsual(recordsOf(sessions, personId), now),
    [sessions, personId, now],
  )
  if (gap === null || deletion?.of !== sessions || deletion.personId !== personId) return null
  if (deletion.at !== null && !(Date.parse(deletion.at) < Date.parse(gap.last.capturedAt))) return null
  return (
    <p className="mt-3 text-sm">
      The last check-in here was {gap.days} days ago, on {dayOf(gap.last)}. That is longer than
      usual for {name}. {usualGapWords(gap)}
    </p>
  )
}
