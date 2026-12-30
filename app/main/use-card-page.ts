import { CARD_CHARS, type CardViewer } from '@kinvue/core/sync/card'
import { dayOf, FETCHED_WINDOW_DAYS, momentOf } from '../shared/sharing'
import { CARD_SCHEME, CARD_STYLE, cardAnswer, cardHours, escaped } from './card-page'

/**
 * The pages a recovery card is used on (KV-342): plain HTML made in the main process, as the
 * card's own is (`card-page.ts`), for the window `use-card-window.ts` draws.
 *
 * **The dashboard's page never has the code**, typed no more than printed (#36's T8). So these
 * pages have no script, and their window no bridge to the app. A form's button makes an address
 * of what was typed, which the window reads as it is pressed and refuses to go to: nothing is
 * ever asked for at it, so what was typed goes no further than this process.
 *
 * Worded to nobody in particular (review of #343): the card is its owner's, and says “your
 * check-ins”, but whoever types it in, on another computer, may be a relative doing it for them.
 *
 * No Electron import, so the plain suite reads it.
 */

/** Where the window's page is. */
export const USE_CARD_URL = `${CARD_SCHEME}://use/`
/** What the pages' buttons lead to: read by the window, and never loaded. */
export const USE_FIND_URL = `${CARD_SCHEME}://find/`
export const USE_END_URL = `${CARD_SCHEME}://end/`
export const USE_CLOSE_URL = `${CARD_SCHEME}://close/`

/** What was typed, as it was typed. */
export interface CardTyped {
  code: string
  address: string
}

/** Why the card was not found, and the field to put right, if it is one of them. */
export interface CardProblem {
  field: keyof CardTyped | null
  words: string
}

/** What the window shows. */
export type UseCardShown =
  | { step: 'form'; typed: CardTyped; problem: CardProblem | null }
  /** The relay is being asked: to find the card, or to use it. */
  | { step: 'asking'; using: boolean }
  /** The relay knows the card, and it has not been used. `problem`: why using it did not. */
  | { step: 'found'; address: string; viewers: CardViewer[]; problem: string | null }
  /** The relay did not say whether it was used. */
  | { step: 'unsure'; address: string }
  | { step: 'used'; address: string; at: number; endsAt: number; over: boolean }

const STYLE = `${CARD_STYLE}
form { margin: 0; }
label { display: block; margin-top: 1.25rem; font-weight: 600; }
input { box-sizing: border-box; width: 100%; min-height: 3rem; padding: 0.625rem 0.75rem; border: 2px solid #595959; border-radius: 0.5rem; font: 1.125rem/1.4 ui-monospace, Consolas, monospace; color: #111; background: #fff; }
input[aria-invalid] { border: 3px solid #8a4b00; }
button { padding: 0.75rem 1.25rem; border: 1px solid #111; border-radius: 0.5rem; background: #fff; color: #111; font: inherit; cursor: pointer; }
button:hover { background: #eee; }
button:focus-visible, input:focus-visible { outline: 3px solid #0b57d0; outline-offset: 2px; }
h1:focus { outline: none; }
.hint { color: #595959; }
.problem { padding: 0.75rem 1rem; border: 1px solid #8a4b00; border-radius: 0.5rem; color: #6b3a00; }
li { margin-bottom: 0.25rem; }
`

/** Focused as it opens, with no script to do it, so a screen reader starts at what changed. */
const heading = (text: string): string => `<h1 tabindex="-1" autofocus>${text}</h1>`

const button = (url: string, label: string): string =>
  `<form action="${url}"><button>${label}</button></form>`

const buttons = (...all: string[]): string => `<div class="buttons">${all.join('')}</div>`

const problemLine = (words: string): string =>
  `<p class="problem" id="problem" role="alert">${escaped(words)}</p>`

function form({ code, address }: CardTyped, problem: CardProblem | null): string {
  const field = (name: keyof CardTyped, label: string, hint: string, value: string): string => {
    const wrong = problem?.field === name
    const first = problem === null ? false : problem.field === null ? name === 'code' : wrong
    return `<label for="${name}">${label}</label>
<p class="hint" id="${name}-hint">${hint}</p>
<input id="${name}" name="${name}" value="${escaped(value)}" maxlength="300" autocomplete="off" autocapitalize="off" spellcheck="false" aria-describedby="${wrong ? 'problem ' : ''}${name}-hint"${wrong ? ' aria-invalid="true"' : ''}${first ? ' autofocus' : ''}>`
  }
  return `${problem === null ? heading('Use a recovery card') : '<h1>Use a recovery card</h1>'}
<p>For when the computer that takes the check-ins is lost, stolen or broken. The card can stop everyone seeing them. It cannot let anyone new see them, and cannot show the check-ins.</p>
<p>Nothing ends yet: first you are shown how many phones can see the check-ins.</p>
${problem === null ? '' : problemLine(problem.words)}
<form action="${USE_FIND_URL}">
${field('code', 'Recovery code', `The ${String(CARD_CHARS)} letters and numbers on the card. Dashes and capitals do not matter.`, code)}
${field('address', 'Relay', 'The address on the card. It starts with https://.', address)}
<div class="buttons"><button>Find who can see them</button></div>
</form>
${buttons(button(USE_CLOSE_URL, 'Close, and change nothing'))}`
}

const phones = (n: number): string => (n === 1 ? '1 phone' : `${String(n)} phones`)

function viewerLine({ enrolledAt, fetchedAt }: CardViewer): string {
  const since = dayOf({ capturedAt: new Date(enrolledAt).toISOString() })
  const last =
    fetchedAt === null
      ? `The relay has no record of it fetching check-ins in the last ${String(FETCHED_WINDOW_DAYS)} days.`
      : `Last fetched check-ins: ${momentOf(fetchedAt)}`
  return `<li>Since ${escaped(since)}. ${escaped(last)}</li>`
}

function found(address: string, viewers: CardViewer[], problem: string | null): string {
  const n = viewers.length
  const who =
    n === 0
      ? '<p>No phone can see check-ins through this relay now. Using the card still stops anyone new being let in.</p>'
      : `<p>What the relay records of ${n === 1 ? 'it' : 'each'}:</p>
<ul>${viewers.map(viewerLine).join('')}</ul>
<p class="hint">The relay knows no names, so this cannot say whose ${n === 1 ? 'it is' : 'they are'}.</p>`
  return `${heading(n === 0 ? 'Nobody can see the check-ins now' : `${phones(n)} can see the check-ins`)}
${problem === null ? '' : problemLine(problem)}
${who}
<h2>If you use the card</h2>
<p>${n === 0 ? 'Sharing' : 'Everyone is told that the card was used, and when sharing ends. It'} ends ${cardHours} hours from now, for everyone. ${n === 0 ? '' : 'Their phones then delete the check-ins they have, when they next connect.'}</p>
<p>Until then, only the computer that takes the check-ins can cancel it. Nothing here can.</p>
<p class="address">Relay: ${escaped(address)}</p>
${buttons(button(USE_END_URL, 'Use the card: end sharing for everyone'), button(USE_CLOSE_URL, 'Close, and change nothing'))}`
}

function used({ address, at, endsAt, over }: Extract<UseCardShown, { step: 'used' }>): string {
  const body = over
    ? `<p>The card was used on ${escaped(momentOf(at))}, and on ${escaped(momentOf(endsAt))} sharing ended for everyone. Each phone deletes the check-ins it has when it next connects. One that never connects again keeps them.</p>
<p>The card has done all it can. To share again, the computer that takes the check-ins is enrolled with the relay once more, and each phone paired again.</p>`
    : `<p><strong>On ${escaped(momentOf(endsAt))} sharing ends for everyone.</strong> The card was used on ${escaped(momentOf(at))}, and the ${cardHours} hours are counted from then.</p>
<p>Everyone who can see the check-ins is told as their phones connect. The relay ends sharing by itself: this computer can be turned off, and the card is not needed again.</p>
<p>If the computer that takes the check-ins still works, it can cancel this until then. If someone else has it, they could cancel it too. Typing the card in again shows whether it still stands.</p>`
  return `${heading(over ? 'Sharing has ended' : 'The card has been used')}
${body}
<p class="address">Relay: ${escaped(address)}</p>
${buttons(button(USE_CLOSE_URL, 'Close'))}`
}

function body(shown: UseCardShown): string {
  switch (shown.step) {
    case 'form':
      return form(shown.typed, shown.problem)
    case 'asking':
      return heading(shown.using ? 'Using the card…' : 'Asking the relay…')
    case 'found':
      return found(shown.address, shown.viewers, shown.problem)
    case 'unsure':
      return `${heading('Not known whether the card was used')}
<p>The relay did not say. It may have used the card all the same, and sharing may be going to end. Asking again is safe: a card is used only once, and the ${cardHours} hours are counted from then.</p>
<p class="address">Relay: ${escaped(shown.address)}</p>
${buttons(button(USE_END_URL, 'Ask again, and use it if it was not'), button(USE_CLOSE_URL, 'Close'))}`
    case 'used':
      return used(shown)
  }
}

/** The page for `shown`. */
export const useCardPage = (shown: UseCardShown): string => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Use a recovery card</title>
<style>${STYLE}</style>
</head>
<body>
<main>
${body(shown)}
</main>
</body>
</html>
`

/** As the card's own page is answered, but that its forms may be pressed, to this scheme only. */
export const useCardAnswer = (page: string | null): Response => cardAnswer(page, `${CARD_SCHEME}:`)
