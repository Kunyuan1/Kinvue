import { useEffect, useState } from 'react'
import type { SessionRecord } from '@kinvue/core/session/types'
import { type DeletedThere, deletedLines } from '../../shared/sharing'
import { DELIVERY_REFRESH_MS } from './DeliveryLine'

/**
 * Whose phones have deleted the check-ins deleted here, and whose may still have them
 * (KV-325, #45), under the controls that delete them. Read from main, which answers from what
 * this computer keeps; read again after each change to the history, and while a phone may yet
 * delete one. Nothing is drawn while there is nothing to say. That it cannot be read is said:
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
  const [deleted, setDeleted] = useState<DeletedThere | null>(null)

  useEffect(() => {
    let live = true
    let timer: ReturnType<typeof setTimeout> | null = null
    const read = (): void => {
      window.kinvue.deletedThere(personId).then(
        (now) => {
          if (!live) return
          setDeleted(now)
          if ((!now.known && now.deletions > 0) || now.viewers.some((v) => v.waiting > 0)) {
            timer = setTimeout(read, DELIVERY_REFRESH_MS)
          }
        },
        (err: unknown) => {
          console.error('Whose phones have deleted the check-ins could not be read.', err)
          if (live) setDeleted({ known: false, deletions: 1, viewers: [] })
        },
      )
    }
    read()
    return () => {
      live = false
      if (timer !== null) clearTimeout(timer)
    }
  }, [personId, sessions])

  const lines = deleted === null ? [] : deletedLines(deleted)
  // Always there, so a line arriving in it is spoken (`HistoryPanel`'s own region).
  return (
    <div aria-live="polite" className="mt-3 space-y-1 text-(--color-muted)">
      {lines.map((line, i) => (
        <p key={deleted?.viewers[i]?.shareId ?? i}>{line}</p>
      ))}
    </div>
  )
}
