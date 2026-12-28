import { useId, useState } from 'react'
import type { CaregiverClient } from '../phone'
import { BUTTON, NOTE } from './sizes'

/**
 * The caregiver's own way out of a share the relay says has ended, without the check-in
 * computer having signed it (KV-317): this phone deletes nothing on the relay's word, so
 * without this it would hold them, and go on asking, for good. Asked twice, since what it
 * deletes cannot be fetched again.
 */
export default function StopFollowing({
  client,
  share,
  about,
  onStopped,
}: {
  client: CaregiverClient
  share: string
  /** The heading that names whose. */
  about: string
  onStopped: () => void
}): React.JSX.Element {
  const panel = useId()
  const [asking, setAsking] = useState(false)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  return (
    <div className="mt-4">
      <button
        type="button"
        aria-expanded={asking}
        aria-controls={panel}
        aria-describedby={about}
        disabled={busy}
        onClick={() => {
          setFailed(false)
          setAsking(!asking)
        }}
        className={BUTTON}
      >
        Stop following
      </button>
      <div id={panel} hidden={!asking} className={`mt-3 ${NOTE}`}>
        <p>
          This deletes their check-ins from this phone, and they cannot be fetched again. Their
          check-in computer keeps its own. To follow them again, this phone has to be paired
          again.
        </p>
        <button
          type="button"
          disabled={busy}
          aria-describedby={about}
          onClick={() => {
            setBusy(true)
            setFailed(false)
            client.stopFollowing(share).then(onStopped, (e: unknown) => {
              console.error('Could not stop following a share.', e)
              setBusy(false)
              setFailed(true)
            })
          }}
          className={`mt-4 text-(--color-ink) ${BUTTON}`}
        >
          Delete them and stop following
        </button>
      </div>
      {failed && (
        <p role="alert" className="mt-3">
          That did not work just now. Try again.
        </p>
      )}
    </div>
  )
}
