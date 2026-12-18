import { useEffect, useState } from 'react'
import { type CheckInDelivery, deliveryLines } from '../../shared/sharing'

/** How often the line is read again while a viewer's phone has not collected the check-in. */
export const DELIVERY_REFRESH_MS = 30 * 1000

/**
 * Whether the latest check-in reached each viewer it is sent to (KV-304, #41), under its
 * card: read from main, which answers from what this computer keeps and never waits on the
 * relay. Nothing is drawn while it is sent to nobody, or while it cannot be read: the card
 * above it is what matters, and the person who took it never waits for this.
 */
export default function DeliveryLine({
  personId,
  checkInId,
}: {
  personId: string
  checkInId: string
}): React.JSX.Element | null {
  const [delivery, setDelivery] = useState<CheckInDelivery | null>(null)

  useEffect(() => {
    let live = true
    let timer: ReturnType<typeof setTimeout> | null = null
    const read = (): void => {
      window.kinvue.checkInDelivery(personId, checkInId).then(
        (now) => {
          if (!live) return
          setDelivery(now)
          // Read again only while a phone may yet collect it.
          if (now.viewers.some((v) => v.state === 'waiting' || v.state === 'sent')) {
            timer = setTimeout(read, DELIVERY_REFRESH_MS)
          }
        },
        (err: unknown) => {
          console.error('Whether the check-in was sent could not be read.', err)
        },
      )
    }
    read()
    return () => {
      live = false
      if (timer !== null) clearTimeout(timer)
    }
  }, [personId, checkInId])

  if (delivery === null || delivery.viewers.length === 0) return null
  return (
    <ul aria-label="Sent to" className="mt-2 space-y-1 text-sm text-(--color-muted)" aria-live="polite">
      {deliveryLines(delivery).map((line, i) => (
        <li key={delivery.viewers[i]?.shareId ?? i}>{line}</li>
      ))}
    </ul>
  )
}
