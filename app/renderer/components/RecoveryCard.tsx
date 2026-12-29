import { useCallback, useEffect, useRef, useState } from 'react'
import { type CardNow, type CardResult, cardUsedLine } from '../../shared/sharing'
import { UNREACHABLE } from './access'

/**
 * The household's recovery card on the dashboard (KV-340, #45): whether there is one, making
 * it, and, once one was used, saying so and cancelling it.
 *
 * The card itself is never here. Main makes it, asks the person first, and shows it in a
 * window of its own; this page is told only how that went, so code in it cannot read the one
 * thing that ends every share (#36's T8).
 */

const BUTTON =
  'rounded-lg border border-(--color-line) px-4 py-2' +
  ' enabled:hover:bg-(--color-raised) disabled:cursor-not-allowed disabled:opacity-50'

/**
 * How often the relay is asked again while the dashboard is open. A card used has 72 hours to
 * be noticed in, on a dashboard that may be left open for days.
 */
export const CARD_ASK_MS = 60 * 60 * 1000
/** And how soon when it was not known: a slow start, or a relay that did not answer. */
export const CARD_RETRY_MS = 5 * 60 * 1000

const NOT_ASKED: CardNow = {
  step: 'unknown',
  words: 'Whether there is a recovery card could not be asked just now.',
}

/** Where the card stands, or null until it is first known; asking again; and cancelling its use. */
export interface AskedCard {
  card: CardNow | null
  ask: () => void
  /** Cancels the use of one, and asks again. One call for both its buttons (review of #341). */
  cancel: () => Promise<CardResult>
  cancelling: boolean
}

/**
 * When to ask again. Also as sharing is due to end, and as main lets go of an unfinished card,
 * so that nothing here goes on saying what is no longer so.
 */
function askAgainIn(card: CardNow | null): number {
  if (card?.step === 'unknown') return CARD_RETRY_MS
  const over =
    card?.step === 'used'
      ? card.endsAt
      : card?.step === 'none' || card?.step === 'made'
        ? card.unfinished
        : null
  if (over === null) return CARD_ASK_MS
  const left = over - Date.now()
  return left > 0 ? Math.min(left, CARD_ASK_MS) : CARD_RETRY_MS
}

/**
 * Asked once for the whole dashboard: the line at its top and the sharing section agree. That
 * one was used is remembered by main while the relay is silent, not here (review of #341): here
 * only when main itself did not answer.
 */
export function useRecoveryCard(): AskedCard {
  const [card, setCard] = useState<CardNow | null>(null)
  /** The last ask made: an earlier one answered after it is dropped. */
  const asks = useRef(0)
  const ask = useCallback((): void => {
    const mine = (asks.current += 1)
    const say = (next: CardNow): void => {
      if (asks.current === mine) setCard(next)
    }
    window.kinvue.recoveryCard().then(say, (e: unknown) => {
      console.error('Could not ask about the recovery card.', e)
      if (asks.current === mine) setCard((was) => (was?.step === 'used' ? { ...was } : NOT_ASKED))
    })
  }, [])
  const [cancelling, setCancelling] = useState(false)
  const cancel = useCallback(async (): Promise<CardResult> => {
    setCancelling(true)
    const result = await resultOf(window.kinvue.cancelRecoveryCard())
    setCancelling(false)
    // Not said as used while it is asked about again.
    if (result.ok) setCard({ step: 'none', unfinished: null })
    ask()
    return result
  }, [ask])
  useEffect(() => {
    ask()
    return () => {
      asks.current += 1
    }
  }, [ask])
  // Set again by each answer, which is a new one even when it says the same.
  useEffect(() => {
    const timer = setTimeout(ask, askAgainIn(card))
    return () => clearTimeout(timer)
  }, [ask, card])
  return { card, ask, cancel, cancelling }
}

/** What a step with the card came to; a call that never reached main changed nothing. */
const resultOf = (call: Promise<CardResult>): Promise<CardResult> =>
  call.catch((e: unknown) => {
    console.error('Could not reach sharing about the recovery card.', e)
    return { ok: false, words: UNREACHABLE }
  })

const ENDED =
  'A recovery card ended sharing with everyone. Nothing more is sent from this computer. To ' +
  'share again, enrol it with a new token and pair each phone again.'

/** The way to cancel a card that was used, and what that means. */
function CancelUse({
  asked: { cancel, cancelling },
  onDone,
}: {
  asked: AskedCard
  onDone: (result: CardResult) => void
}) {
  return (
    <>
      <p className="mt-2 text-(--color-muted)">
        Everyone with access is told. If the card was not meant to be used, cancelling keeps
        everyone&rsquo;s access, and that card stops working.
      </p>
      <button
        type="button"
        disabled={cancelling}
        onClick={() => void cancel().then(onDone)}
        className={`mt-3 ${BUTTON}`}
      >
        Cancel, and go on sharing&hellip;
      </button>
    </>
  )
}

/**
 * At the top of the dashboard, whoever's check-ins are shown: that a card was used, when
 * sharing ends, and the way to cancel. Nothing otherwise. Amber, not red, and spoken politely,
 * not as an alert: worth a look (review of #341).
 */
export function CardUsed({
  asked,
  onDone,
}: {
  asked: AskedCard
  /** What cancelling came to, for the dashboard to say: this goes once it is cancelled. */
  onDone: (result: CardResult) => void
}) {
  const used = asked.card?.step === 'used' ? asked.card : null
  // The line's own region is always there, unseen while empty: one drawn already holding its
  // text often is not spoken.
  return (
    <section
      aria-label={used === null ? undefined : 'A recovery card was used'}
      className={
        used === null ? undefined : 'mb-6 rounded-lg border border-(--color-line) p-4 text-sm'
      }
    >
      <p aria-live="polite" className="text-(--color-elevated)">
        {used !== null && cardUsedLine(used)}
      </p>
      {used !== null && <CancelUse asked={asked} onDone={onDone} />}
    </section>
  )
}

/** Under Sharing: whether there is a card, and making one. */
export function RecoveryCard({ asked }: { asked: AskedCard }) {
  const { card, ask } = asked
  const [busy, setBusy] = useState(false)
  const [said, setSaid] = useState<string | null>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  if (card === null || card.step === 'not-set-up') return null

  const make = async (): Promise<void> => {
    setBusy(true)
    setSaid(null)
    const { words } = await resultOf(window.kinvue.makeRecoveryCard())
    setSaid(words)
    setBusy(false)
    ask()
  }

  const body = ((): React.ReactNode => {
    switch (card.step) {
      case 'unknown':
        return (
          <>
            <p className="mt-2 text-(--color-muted)">{card.words}</p>
            <button
              type="button"
              onClick={ask}
              aria-label="Ask again about the recovery card"
              className={`mt-3 ${BUTTON}`}
            >
              Ask again
            </button>
          </>
        )
      case 'cannot-ask':
        return <p className="mt-2 text-(--color-muted)">{card.words}</p>
      case 'used':
        return (
          // Here as well as at the top, which says to look here if it cannot be shown.
          <>
            <p className="mt-2">{cardUsedLine(card)}</p>
            <CancelUse
              asked={asked}
              onDone={({ ok, words }) => {
                setSaid(words)
                // The button pressed goes with what it cancelled.
                if (ok) heading.current?.focus()
              }}
            />
          </>
        )
      case 'ended':
        return <p className="mt-2">{ENDED}</p>
      case 'none':
      case 'made':
        return (
          <>
            <p className="mt-2 text-(--color-muted)">
              {card.step === 'none'
                ? 'There is no recovery card. If this computer is lost, stolen or broken, a card ' +
                  'kept on paper is the only way to stop sharing check-ins without it. It is for ' +
                  'the person whose check-ins these are to make, and to keep.'
                : 'A recovery card has been made. This computer keeps no copy and cannot show it ' +
                  'again. If it is not on paper somewhere safe, make a new one: the one before ' +
                  'then stops working.'}
            </p>
            {card.unfinished !== null && (
              <p className="mt-2">
                The relay did not answer while a card was being made, so nobody has its code yet.
                Finish making it soon, and before closing Kinvue.
              </p>
            )}
            <button
              type="button"
              disabled={busy}
              onClick={() => void make()}
              className={`mt-3 ${BUTTON}`}
            >
              {card.unfinished !== null
                ? 'Finish making the card'
                : card.step === 'none'
                  ? 'Make a recovery card…'
                  : 'Make a new card…'}
            </button>
          </>
        )
    }
  })()

  return (
    <div className="mt-6">
      <h3 ref={heading} tabIndex={-1} className="font-semibold">
        Recovery card
      </h3>
      {body}
      <p aria-live="polite" className="mt-2 min-h-5">
        {said}
      </p>
    </div>
  )
}
