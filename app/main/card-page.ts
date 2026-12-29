import { CARD_WAIT_MS } from '@kinvue/core/sync/card'

/**
 * The recovery card as it is shown and printed (KV-340): one page of plain HTML, made in the
 * main process and drawn in a window of its own (`card-window.ts`).
 *
 * **The dashboard's page never has the code.** Code in that page could otherwise read the one
 * thing that ends every share (#36's T8). So this page has no script, and its window no bridge
 * to the app: its two buttons are links the window watches for, and goes to neither.
 *
 * Worded to the person whose check-ins are shared: the card is theirs, as approving is.
 *
 * No Electron import, so the plain suite reads it.
 */

/** The card's own scheme, answered only in its window's session, and only from memory. */
export const CARD_SCHEME = 'kinvue-card'
/** Each window's page is at this and a number of its own (`card-place.ts`). */
export const CARD_URL = `${CARD_SCHEME}://card/`
/** What the page's two buttons lead to: read by the window, and never loaded. */
export const CARD_PRINT_URL = `${CARD_SCHEME}://print/`
export const CARD_CLOSE_URL = `${CARD_SCHEME}://close/`

/** What goes on a card: its code as shown, the relay it is for, and the day it was made. */
export interface CardShown {
  code: string
  address: string
  madeOn: string
}

/** The page while there is no card yet, in a window nobody sees. */
export const CARD_WAITING = '<!doctype html><title>Kinvue recovery card</title>'

/** What printing came to, said on the page. */
export type CardNote = 'printed' | 'not-printed'

const NOTE: Record<CardNote, string> = {
  printed: 'Sent to the printer. Check that the paper has the whole code before closing this.',
  'not-printed': 'Nothing was printed. Try again, or copy the code and the address by hand.',
}

/** How long a used card waits, as the pages say it. */
export const cardHours = String(CARD_WAIT_MS / (60 * 60 * 1000))

/** Nothing but the page's own style: no script, no picture, no request, and no form but to `forms`. */
const csp = (forms: string): string =>
  `default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action ${forms}`

export const escaped = (text: string): string =>
  text.replace(/[&<>"']/g, (c) => `&#${String(c.charCodeAt(0))};`)

/** The look of the card's page, and of the ones it is used on (`use-card-page.ts`). */
export const CARD_STYLE = `
:root { color-scheme: light; }
body { margin: 0; padding: 2rem; background: #fff; color: #111; font: 1.125rem/1.5 system-ui, sans-serif; }
main { max-width: 38rem; margin: 0 auto; }
h1 { margin: 0 0 0.75rem; font-size: 1.75rem; }
h2 { margin: 1.25rem 0 0.25rem; font-size: 1.125rem; }
p, ol { margin: 0 0 0.5rem; }
.code { font: 700 1.625rem/1.6 ui-monospace, Consolas, monospace; }
.code span { white-space: nowrap; }
.address { font-family: ui-monospace, Consolas, monospace; overflow-wrap: anywhere; }
.screen { margin-bottom: 1.5rem; padding-bottom: 1.5rem; border-bottom: 1px solid #767676; }
.note { margin-top: 1rem; }
.buttons { display: flex; flex-wrap: wrap; gap: 0.75rem; margin-top: 1rem; }
.buttons a { padding: 0.75rem 1.25rem; border: 1px solid #111; border-radius: 0.5rem; color: #111; text-decoration: none; }
.buttons a:hover { background: #eee; }
.buttons a:focus-visible { outline: 3px solid #0b57d0; outline-offset: 2px; }
@media print { .screen { display: none; } body { padding: 0; } }
`

/** The page for `card`, with what printing it came to once it has been tried. */
export function cardPage({ code, address, madeOn }: CardShown, note: CardNote | null): string {
  // Broken only between groups, so none is split over two lines.
  const groups = code
    .split('-')
    .map((group, i, all) => `<span>${escaped(group)}${i < all.length - 1 ? '-' : ''}</span>`)
    .join('<wbr>')
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Kinvue recovery card</title>
<style>${CARD_STYLE}</style>
</head>
<body>
<main>
<div class="screen">
<p>Print this card, or copy the code and the address onto paper by hand. <strong>Once this window is closed, nobody can show it again.</strong></p>
<p>Keep it on paper only. Saved as a file or a photograph, it could be used by anyone who can open that.</p>
<div class="buttons"><a href="${CARD_PRINT_URL}">Print the card…</a><a href="${CARD_CLOSE_URL}">I have it on paper: close</a></div>
${note === null ? '' : `<p class="note" role="status"><strong>${NOTE[note]}</strong></p>`}
</div>
<h1>Kinvue recovery card</h1>
<p>For the day the computer that takes your check-ins is lost, stolen or broken. With this card you can still stop everyone seeing them. It cannot let anyone new see them.</p>
<h2>Recovery code</h2>
<p class="code">${groups}</p>
<h2>Relay</h2>
<p class="address">${escaped(address)}</p>
<h2>To use it</h2>
<ol>
<li>Open Kinvue on any computer, and choose to use a recovery card.</li>
<li>Type the code and the relay’s address, as they are above.</li>
</ol>
<h2>What happens then</h2>
<p>Everyone who can see your check-ins is told that the card was used, and when sharing ends. ${cardHours} hours later it ends for all of them, and their phones delete what they have when they next connect. Until then, the computer that takes your check-ins can cancel it.</p>
<h2>Keeping it</h2>
<p>Keep it somewhere safe, away from that computer. Anyone who has it can use it. Making a new card stops this one working.</p>
<p>Made on ${escaped(madeOn)}.</p>
</main>
</body>
</html>
`
}

/**
 * The answer to a request in the card's window: the page at the address asked for, or nothing.
 * `forms` is where a form on it may lead: nowhere, on the card itself.
 */
export function cardAnswer(page: string | null, forms = "'none'"): Response {
  if (page === null) return new Response('Not found', { status: 404 })
  return new Response(page, {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': csp(forms),
      'cache-control': 'no-store',
    },
  })
}
