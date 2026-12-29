import { useState } from 'react'
import { cardStage } from './card-stage'
import { BUTTON, NOTICE } from './sizes'
import type { OnScreen } from './useShare'
import { calledOffWords, inUseWords } from './words'

/**
 * That a recovery card was used, so sharing is set to end, or that this was called off (KV-344).
 * No button for the first: only the check-in computer can call it off (KV-332), and it says so,
 * so that nobody looks for one. The second stays until the caregiver closes it, since they may
 * have made plans on the first.
 */
export default function CardNotice({
  on: { card, answer, toldCalledOff },
  now,
  about,
}: {
  on: OnScreen
  now: () => number
  /** The heading that names whose, where the focus goes once this is closed. */
  about: string
}): React.JSX.Element {
  const words =
    card === null
      ? []
      : card.kind === 'called-off'
        ? calledOffWords
        : inUseWords(card.endsAt, cardStage(card.endsAt, { answer }, now()))
  return (
    <div
      {...(card === null ? {} : { role: 'group', 'aria-label': 'Recovery card' })}
      className={card === null ? undefined : `mt-3 ${NOTICE}`}
    >
      {/* Always there, so what arrives in it is spoken. Apart from the other notes, which would
          have it all read out again with each of theirs, and with no button in it (review of #345). */}
      <div aria-live="polite" aria-atomic="true" className="space-y-3">
        {/* The first stands out: it is what there is to know, and the rest is about it. */}
        {words.map((said, i) => (
          <p key={said} className={i === 0 ? 'font-semibold' : undefined}>
            {said}
          </p>
        ))}
      </div>
      {card?.kind === 'called-off' && <Close toldCalledOff={toldCalledOff} about={about} />}
    </div>
  )
}

/** By itself, so that a failure goes with the message it was about (review of #345). */
function Close({
  toldCalledOff,
  about,
}: {
  toldCalledOff: () => Promise<void>
  about: string
}): React.JSX.Element {
  const [failed, setFailed] = useState(false)
  return (
    <>
      <button
        type="button"
        aria-describedby={about}
        onClick={() => {
          setFailed(false)
          toldCalledOff().then(
            () => document.getElementById(about)?.focus(),
            (e: unknown) => {
              console.error('Could not keep that the caregiver was told.', e)
              setFailed(true)
            },
          )
        }}
        className={`mt-4 ${BUTTON}`}
      >
        Close this message
      </button>
      {failed && (
        <p role="alert" className="mt-3">
          That did not work just now. Try again.
        </p>
      )}
    </>
  )
}
