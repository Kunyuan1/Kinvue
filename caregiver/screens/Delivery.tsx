import CardNotice from './CardNotice'
import { BUTTON, NOTE } from './sizes'
import type { OnScreen } from './useShare'
import { answerWords, asideWords, troubleWords } from './words'

/**
 * What went wrong with getting check-ins here, said above them on every screen that shows
 * any: nothing that goes wrong takes the cards away, and nothing is left unsaid (T13). First,
 * that sharing is set to end, which is the one with a day to it (KV-344).
 */
export function WhatIsWrong({
  on,
  now,
  about,
  children,
}: {
  on: OnScreen
  now: () => number
  /** The heading that names whose. */
  about: string
  /** More to say in the same place, about what is held. */
  children?: React.ReactNode
}): React.JSX.Element {
  const { held, answer, saidEnded, failed } = on
  const relay = answer === null ? null : answerWords(answer.was)
  // Said until the relay takes it back, beside whatever it has come to since (KV-317).
  const over =
    saidEnded && answer?.was.kind !== 'ended-unconfirmed'
      ? answerWords({ kind: 'ended-unconfirmed' })
      : null
  const notes =
    held === null || held.ended
      ? []
      : [...(held.trouble === null ? [] : [troubleWords(held.trouble)]), ...asideWords(held.aside)]
  return (
    <>
      {/* The phone's own storage failing, as the list says it: at once, not in its turn. */}
      {failed !== null && (
        <p role="alert" className={`mt-3 ${NOTE}`}>
          {failed}
        </p>
      )}
      {/* Always there, so what arrives in it is spoken. */}
      <div role="status" className="mt-3 space-y-3">
        <CardNotice on={on} now={now} about={about} />
        {[over, relay, ...notes].map(
          (words) =>
            words !== null && (
              <p key={words} className={NOTE}>
                {words}
              </p>
            ),
        )}
        {children}
      </div>
    </>
  )
}

export function AskButton({
  on: { asking, ask },
  about,
}: {
  on: OnScreen
  /** The heading that names whose, for a list of buttons read without the page round them. */
  about: string
}): React.JSX.Element {
  return (
    <button
      type="button"
      disabled={asking}
      onClick={() => void ask()}
      aria-describedby={about}
      className={BUTTON}
    >
      {asking ? 'Asking…' : 'Ask for new check-ins'}
    </button>
  )
}

/** When the relay last answered; nothing until it has, or when it did not. */
export function LastAnswered({ on: { answer } }: { on: OnScreen }): React.JSX.Element | null {
  if (answer?.was.kind !== 'received') return null
  return (
    <p className="mt-3 text-sm text-(--color-muted)">
      The relay last answered at{' '}
      {new Date(answer.at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}.
    </p>
  )
}
