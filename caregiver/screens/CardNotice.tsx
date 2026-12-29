import { useState } from 'react'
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
  on: { card, toldCalledOff },
  now,
  about,
}: {
  on: OnScreen
  now: () => number
  /** The heading that names whose, where the focus goes once this is closed. */
  about: string
}): React.JSX.Element | null {
  const [failed, setFailed] = useState(false)
  if (card === null) return null
  if (card.kind === 'in-use') {
    return (
      <div className={NOTICE}>
        <Paragraphs all={inUseWords(card.endsAt, now())} />
      </div>
    )
  }
  return (
    <div className={NOTICE}>
      <Paragraphs all={calledOffWords} />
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
      {failed && <p className="mt-3">That did not work just now. Try again.</p>}
    </div>
  )
}

/** The first stands out: it is what there is to know, and the rest is about it. */
function Paragraphs({ all }: { all: readonly string[] }): React.JSX.Element {
  return (
    <div className="space-y-3">
      {all.map((words, i) => (
        <p key={words} className={i === 0 ? 'font-semibold' : undefined}>
          {words}
        </p>
      ))}
    </div>
  )
}
