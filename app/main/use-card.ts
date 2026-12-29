import { addressProblem } from './relay-client'
import { type CardAnswer, type CardClient, cardKeyOf, createCardClient } from './recovery-card'
import {
  type CardProblem,
  type CardTyped,
  USE_CLOSE_URL,
  USE_END_URL,
  USE_FIND_URL,
  type UseCardShown,
  useCardPage,
} from './use-card-page'

/**
 * Using a recovery card, on any computer the app is on (KV-342): from what is typed, to who has
 * access, to every share ending. It needs nothing set up here, and leaves nothing: no file, no
 * key, no relay kept.
 *
 * - **Two presses, never one.** Finding the card changes nothing; it is used only from the page
 *   that says how many phones it ends sharing with, and when.
 * - **A mistyped code is caught here** by its check characters, before any relay is asked.
 * - **No answer is said as that.** The relay may have used the card, so it is never said to have
 *   failed; asked again, a card used already answers with that use (`createCardClient`). Nor is it
 *   said to be unused by any answer after that but its use (review of #343).
 * - **Nothing that goes wrong leaves it asking for ever** (review of #343): that page has no
 *   buttons, so a step that fails ends on one that has, saying no more than is known.
 * - **The card is let go of** once the relay has it as used, or the window closes. Until then it
 *   is in this process's memory, as text (review of #333).
 *
 * No Electron import, so the plain suite runs it. `use-card-window.ts` draws it.
 */

const WHERE = 'Check it against the card.'

const NO_CARD =
  `The relay does not know this card. ${WHERE} If the address is right, this card was replaced by ` +
  'a newer one or cancelled, and no longer works.'

const CLOCK =
  "This computer's clock and the relay's differ too much, so the relay refused. Set this " +
  "computer's date and time, and try again."

const NOT_USED = 'The card was not used, and nothing has changed.'

/** Of finding alone: an earlier try, gone unanswered, may have used it. */
const FAILED = 'Something went wrong on this computer. Looking for a card does not use it. Try again.'

/** Why the relay's answer is no standing, for someone who has changed nothing. */
function notFound(answer: Exclude<CardAnswer, { outcome: 'standing' }>): CardProblem {
  switch (answer.outcome) {
    case 'not-known':
      return { field: null, words: NO_CARD }
    case 'clock':
      return { field: null, words: CLOCK }
    case 'unreachable':
      return {
        field: 'address',
        words: `The relay did not answer. ${WHERE} If it is right, the relay may be off, or this computer offline.`,
      }
    case 'refused':
      return {
        field: 'address',
        words: `What answered at that address was not the relay, or refused (status ${String(answer.status)}). ${WHERE}`,
      }
  }
}

export interface CardUse {
  /** The page as it stands. */
  page(): string
  /**
   * What the button leading to `url` does. Draws each step as it comes to it, and resolves once
   * nothing more is on its way; `close` when the window is to go. A press while the relay is
   * being asked does nothing.
   */
  pressed(url: string): Promise<'close' | 'stays'>
  /** The window has gone: whatever is on its way is dropped, and the card with it. */
  closed(): void
}

export function createCardUse({
  draw,
  connect = createCardClient,
  now = Date.now,
}: {
  /** Shows `page()` again. */
  draw: () => Promise<void>
  connect?: typeof createCardClient
  now?: () => number
}): CardUse {
  let shown: UseCardShown = { step: 'form', typed: { code: '', address: '' }, problem: null }
  /** The card found, until it is used. */
  let held: { address: string; client: CardClient } | null = null
  let busy = false
  let gone = false

  const show = async (next: UseCardShown): Promise<void> => {
    if (gone) return
    shown = next
    await draw()
  }

  /** What a standing comes to. Used, the card has nothing more to sign. */
  const standing = (
    address: string,
    { standing: { use, viewers } }: Extract<CardAnswer, { outcome: 'standing' }>,
  ): UseCardShown => {
    if (use === null) return { step: 'found', address, viewers, problem: null }
    held = null
    return { step: 'used', address, at: use.at, endsAt: use.endsAt, over: now() >= use.endsAt }
  }

  const find = async (typed: CardTyped): Promise<void> => {
    held = null
    const refuse = (problem: CardProblem): Promise<void> => show({ step: 'form', typed, problem })
    if (typed.code.trim() === '') return refuse({ field: 'code', words: 'Type the code on the card.' })
    const card = await cardKeyOf(typed.code)
    if (card === null) {
      const words = `That is not the code of a recovery card, so something in it is mistyped. ${WHERE}`
      return refuse({ field: 'code', words })
    }
    if (typed.address.trim() === '') {
      return refuse({ field: 'address', words: "Type the relay's address on the card." })
    }
    const wrong = addressProblem(typed.address)
    if (wrong !== null) return refuse({ field: 'address', words: wrong })
    const { origin } = new URL(typed.address.trim())
    await show({ step: 'asking', using: false })
    const client = connect({ address: origin, card })
    const answer = await client.standing()
    if (gone) return
    if (answer.outcome !== 'standing') return refuse(notFound(answer))
    held = { address: origin, client }
    await show(standing(origin, answer))
  }

  const end = async (): Promise<void> => {
    if (held === null) return
    const { address, client } = held
    // What to go back to when it was not used, for certain.
    const viewers = shown.step === 'found' ? shown.viewers : null
    await show({ step: 'asking', using: true })
    let answer: CardAnswer
    try {
      answer = await client.use()
    } catch (err) {
      console.error('The recovery card could not be used.', err)
      answer = { outcome: 'unreachable' }
    }
    if (answer.outcome === 'standing') return show(standing(address, answer))
    if (answer.outcome === 'not-known') {
      held = null
      // An earlier press that went unanswered may have used it, and that been cancelled since.
      const words = viewers === null ? NO_CARD : `${NO_CARD} ${NOT_USED}`
      return show({ step: 'form', typed: { code: '', address }, problem: { field: null, words } })
    }
    // A 5xx is as good as no answer: a proxy gives one for an answer lost behind it. Nor is it
    // known once an earlier press went unanswered.
    const unknown = answer.outcome === 'unreachable' || (answer.outcome === 'refused' && answer.status >= 500)
    if (unknown || viewers === null) return show({ step: 'unsure', address })
    const why = answer.outcome === 'clock' ? CLOCK : 'The relay refused. Try again.'
    await show({ step: 'found', address, viewers, problem: `${why} ${NOT_USED}` })
  }

  /** After a step that failed: off the page that only waits, and drawn again whatever it is. */
  const recover = async (typed: CardTyped): Promise<void> => {
    if (shown.step === 'asking') {
      shown =
        shown.using && held !== null
          ? { step: 'unsure', address: held.address }
          : { step: 'form', typed, problem: { field: null, words: FAILED } }
    }
    if (!gone) await draw()
  }

  return {
    page: () => useCardPage(shown),

    async pressed(url) {
      if (url.startsWith(USE_CLOSE_URL)) return 'close'
      if (busy || gone) return 'stays'
      busy = true
      let typed: CardTyped = { code: '', address: '' }
      try {
        if (url.startsWith(USE_FIND_URL)) {
          const asked = new URL(url).searchParams
          typed = { code: asked.get('code') ?? '', address: asked.get('address') ?? '' }
          await find(typed)
        } else if (url.startsWith(USE_END_URL)) await end()
      } catch (err) {
        // Never the address pressed, which has the code in it.
        console.error('A step of using a recovery card failed.', err)
        await recover(typed)
      } finally {
        busy = false
      }
      return 'stays'
    },

    closed() {
      gone = true
      held = null
      shown = { step: 'form', typed: { code: '', address: '' }, problem: null }
    },
  }
}
