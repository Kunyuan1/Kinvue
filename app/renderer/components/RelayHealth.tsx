import { useEffect, useRef, useState } from 'react'
import { HEALTH_HEADING, healthLines } from '../../shared/relay-health'

/**
 * At the top of the dashboard, that the relay or its backups stopped (KV-361). Nothing to close:
 * it goes when what it says is put right. Read as the page opens, and again when main says so.
 */
export default function RelayHealth() {
  const [lines, setLines] = useState<string[]>([])
  const asks = useRef(0)
  useEffect(() => {
    const read = (): void => {
      const mine = ++asks.current
      window.kinvue.relayHealth().then(
        (now) => {
          if (mine === asks.current) setLines(healthLines(now))
        },
        (err: unknown) => {
          console.error('Whether the relay is well could not be read.', err)
        },
      )
    }
    read()
    const stop = window.kinvue.onRelayHealth(read)
    return () => {
      asks.current += 1
      stop()
    }
  }, [])

  // The region is always there, so what arrives in it is spoken.
  const [lead, ...rest] = lines
  return (
    <div
      aria-live="polite"
      className={lines.length > 0 ? 'mb-6 rounded-lg border border-(--color-line) p-4 text-lg' : 'sr-only'}
    >
      {lead !== undefined && (
        <>
          <h2 className="font-medium text-(--color-elevated)">{HEALTH_HEADING}</h2>
          <p className="mt-2">{lead}</p>
          {rest.map((line) => (
            <p key={line} className="mt-2">
              {line}
            </p>
          ))}
        </>
      )}
    </div>
  )
}
