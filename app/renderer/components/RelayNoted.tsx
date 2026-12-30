import { useEffect, useRef, useState } from 'react'
import { DISAGREED_POINTER } from '../../shared/sharing'
import { readAccess } from './access'

/**
 * At the top of the dashboard, that the relay had forgotten something and was told again (KV-352):
 * the note itself is far down the page, under Sharing, where nobody would look for it. It goes
 * when that is closed. Not once sharing is over, which has more to say than the note.
 */
export default function RelayNoted({
  changes,
}: {
  /** Counted up when who has access, or the note, may have changed. */
  changes: number
}) {
  const [noted, setNoted] = useState(false)
  const asks = useRef(0)
  useEffect(() => {
    const mine = ++asks.current
    void readAccess().then((now) => {
      // One that could not be asked leaves what is said as it is.
      if (mine === asks.current && now.known) setNoted(now.disagreed !== undefined && !now.over)
    })
  }, [changes])

  // The region is always there, so what arrives in it is spoken.
  return (
    <p
      aria-live="polite"
      className={noted ? 'mb-6 rounded-lg border border-(--color-line) p-4 text-sm' : 'sr-only'}
    >
      {noted && DISAGREED_POINTER}
    </p>
  )
}
