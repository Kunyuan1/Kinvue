import { useId, useState } from 'react'
import type { CaregiverClient } from '../phone'
import type { Received } from '../receive'
import { BUTTON, NOTE } from './sizes'
import { leavingWords, lostWords } from './words'

/**
 * The caregiver's own way out of a share the relay says has ended, without the check-in
 * computer having signed it (KV-317): this phone deletes nothing on the relay's word, so
 * without this it would hold them, and go on asking, for good. Or out of one whose relay has
 * been no use for about a week (KV-364), which may never say anything again. Asked twice, since
 * what it deletes cannot be fetched again.
 */
export default function StopFollowing({
  client,
  share,
  about,
  offered,
  lostSince,
  answer,
  now,
  onStopped,
  onRefused,
}: {
  client: CaregiverClient
  share: string
  /** The heading that names whose. */
  about: string
  /** Whether it is. Drawn all the same, so that an offer taken back as it was taken up is said. */
  offered: boolean
  /** Since when the relay has been no use, or null when it says that sharing has ended. */
  lostSince: number | null
  /** What the relay last answered, or null before it has been asked. */
  answer: Received | null
  now: () => number
  onStopped: () => void
  /** The relay answered after all, and nothing was deleted: looks again at what to offer. */
  onRefused: () => Promise<void>
}): React.JSX.Element | null {
  const panel = useId()
  const [asking, setAsking] = useState(false)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const [refused, setRefused] = useState(false)
  if (!offered) {
    if (!refused) return null
    return (
      <p role="alert" className="mt-4">
        The relay has answered this phone again, so you are still following them. Nothing was
        deleted.
      </p>
    )
  }
  const stop = async (): Promise<void> => {
    setBusy(true)
    setFailed(false)
    try {
      if (await client.stopFollowing(share)) return onStopped()
      setRefused(true)
      setAsking(false)
      await onRefused()
    } catch (e) {
      console.error('Could not stop following a share.', e)
      setFailed(true)
    }
    setBusy(false)
  }
  return (
    <div className="mt-4">
      {lostSince !== null && (
        <div className="mb-3 space-y-3">
          {lostWords(lostSince, now(), answer).map((words) => (
            <p key={words}>{words}</p>
          ))}
        </div>
      )}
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
        <div className="space-y-3">
          {leavingWords(lostSince !== null).map((words) => (
            <p key={words}>{words}</p>
          ))}
        </div>
        <button
          type="button"
          disabled={busy}
          aria-describedby={about}
          onClick={() => void stop()}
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
