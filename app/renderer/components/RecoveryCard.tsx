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

const NOT_ASKED: CardNow = {
  step: 'unknown',
  words: 'Whether there is a recovery card could not be asked just now.',
}

/** Where the card stands, or null until it is first known; and asking again. */
export interface AskedCard {
  card: CardNow | null
  ask: () => void
}

/** Asked once for the whole dashboard: the line at its top and the sharing section agree. */
export function useRecoveryCard(): AskedCard {
  const [card, setCard] = useState<CardNow | null>(null)
  /** The last ask made: an earlier one answered after it is dropped. */
  const asks = useRef(0)
  const ask = useCallback((): void => {
    const mine = (asks.current += 1)
    const say = (next: CardNow): void => {
      if (asks.current !== mine) return
      // One known to be used goes on being said while the relay is silent: the 72 hours run
      // whether or not it answers.
      setCard((was) => (next.step === 'unknown' && was?.step === 'used' ? was : next))
    }
    window.kinvue.recoveryCard().then(say, (e: unknown) => {
      console.error('Could not ask about the recovery card.', e)
      say(NOT_ASKED)
    })
  }, [])
  useEffect(() => {
    ask()
    const timer = setInterval(ask, CARD_ASK_MS)
    return () => {
      clearInterval(timer)
      asks.current += 1
    }
  }, [ask])
  return { card, ask }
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

/**
 * At the top of the dashboard, whoever's check-ins are shown: that a card was used, when
 * sharing ends, and the way to cancel. Nothing otherwise. Amber, not red: worth a look.
 */
export function CardUsed({
  asked: { card, ask },
  onDone,
}: {
  asked: AskedCard
  /** What cancelling came to, for the dashboard to say: this goes once it is cancelled. */
  onDone: (result: CardResult) => void
}) {
  const [busy, setBusy] = useState(false)
  if (card?.step !== 'used') return null
  const cancel = async (): Promise<void> => {
    setBusy(true)
    const result = await resultOf(window.kinvue.cancelRecoveryCard())
    setBusy(false)
    ask()
    onDone(result)
  }
  return (
    <div className="mb-6 rounded-lg border border-(--color-line) p-4 text-sm">
      <p role="alert" className="text-(--color-elevated)">
        {cardUsedLine(card)}
      </p>
      <p className="mt-2 text-(--color-muted)">
        Everyone with access is told. If the card was not meant to be used, cancelling keeps
        everyone&rsquo;s access, and that card stops working.
      </p>
      <button
        type="button"
        disabled={busy}
        onClick={() => void cancel()}
        className={`mt-3 ${BUTTON}`}
      >
        Cancel, and go on sharing&hellip;
      </button>
    </div>
  )
}

/** Under Sharing: whether there is a card, and making one. */
export function RecoveryCard({ asked: { card, ask } }: { asked: AskedCard }) {
  const [busy, setBusy] = useState(false)
  const [said, setSaid] = useState<string | null>(null)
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
      case 'used':
        return (
          <p className="mt-2">{cardUsedLine(card)} Cancelling is at the top of this page.</p>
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
                  'kept on paper is the only way to stop sharing check-ins without it.'
                : 'A recovery card has been made. This computer keeps no copy and cannot show it ' +
                  'again. If it is not on paper somewhere safe, make a new one: the one before ' +
                  'then stops working.'}
            </p>
            {card.unfinished && (
              <p className="mt-2">
                The relay did not answer while a card was being made, so nobody has its code yet.
                Finish making it before closing Kinvue.
              </p>
            )}
            <button
              type="button"
              disabled={busy}
              onClick={() => void make()}
              className={`mt-3 ${BUTTON}`}
            >
              {card.unfinished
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
      <h3 className="font-semibold">Recovery card</h3>
      {body}
      <p aria-live="polite" className="mt-2 min-h-5">
        {said}
      </p>
    </div>
  )
}
