import { useEffect, useState } from 'react'
import type { SessionRecord } from '@kinvue/core/session/types'
import { type DeletedThere, deletedLines } from '../../shared/sharing'
import { DELIVERY_REFRESH_MS } from './DeliveryLine'

/**
 * The longest wait before the lines are read again: as often as main asks the relay while
 * anything waits (`ASK_AGAIN_MS`), since nothing they say can change between.
 */
export const DELETED_REFRESH_MOST_MS = 5 * 60 * 1000

/** Said when the read itself fails: nothing is known then, not even that anything was deleted. */
const FAILED =
  'This computer cannot tell just now whether a phone still has a check-in deleted here. It ' +
  'tries again by itself.'

/**
 * Whose phones have deleted the check-ins deleted here, and whose may still have them
 * (KV-325, #45), under the controls that delete them. Read from main, which answers from what
 * this computer keeps; read again after each change to the history, and while a phone may yet
 * delete one: soon, then less and less often, since a phone may never collect (review of
 * #326). Nothing is drawn while there is nothing to say. That it cannot be read is said:
 * nothing at all would look like every phone having deleted them.
 */
export default function DeletedThereLines({
  personId,
  sessions,
}: {
  personId: string
  /** The history shown: a change to it may be a deletion. */
  sessions: readonly SessionRecord[]
}): React.JSX.Element {
  const [deleted, setDeleted] = useState<DeletedThere | 'failed' | null>(null)

  useEffect(() => {
    let live = true
    let timer: ReturnType<typeof setTimeout> | null = null
    let wait = DELIVERY_REFRESH_MS
    const again = (): void => {
      timer = setTimeout(read, wait)
      wait = Math.min(wait * 2, DELETED_REFRESH_MOST_MS)
    }
    const read = (): void => {
      window.kinvue.deletedThere(personId).then(
        (now) => {
          if (!live) return
          setDeleted(now)
          if ((!now.known && now.deletions > 0) || now.viewers.some((v) => v.waiting > 0)) again()
        },
        (err: unknown) => {
          console.error('Whose phones have deleted the check-ins could not be read.', err)
          if (!live) return
          setDeleted('failed')
          again()
        },
      )
    }
    read()
    return () => {
      live = false
      if (timer !== null) clearTimeout(timer)
    }
  }, [personId, sessions])

  const lines =
    deleted === null ? [] : deleted === 'failed' ? [{ shareId: null, line: FAILED }] : deletedLines(deleted)
  // Always there, so a line arriving in it is spoken (`HistoryPanel`'s own region).
  return (
    <div aria-live="polite" className="mt-3 space-y-1 text-(--color-muted)">
      {lines.map(({ shareId, line }) => (
        <p key={shareId}>{line}</p>
      ))}
    </div>
  )
}
