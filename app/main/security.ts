import type { AppPage } from './app-page'

/**
 * The window's trust boundary: which page is Kinvue's own (KV-29).
 *
 * The window may be at one page only — the dev server in development, the
 * built `index.html` at `app://kinvue/` otherwise (KV-19), as `app-page.ts`
 * works out once — and it is the only frame the main process answers over IPC. Everything past that line, the camera, the API key and the
 * check-in history, is reached through those answers, so "is this our page"
 * is decided once, here, rather than in every handler.
 *
 * Imports nothing from Electron, so the decisions are tested in the plain
 * suite; `app/main/index.ts` adapts navigations and IPC events to them.
 */

/**
 * Whether `url` is Kinvue's own page: the one place the window may navigate
 * to, and the only frame IPC is answered for. A query or a fragment does not
 * make it another page; another origin, another file or another scheme does.
 * Anything that is not a URL is not ours.
 */
export function isAppUrl(url: string, page: AppPage): boolean {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  if (page.kind === 'dev') return parsed.origin === page.origin
  if (page.kind === 'app') {
    return (
      parsed.protocol === page.protocol &&
      parsed.host === page.host &&
      parsed.pathname === page.pathname
    )
  }
  // A `file:` URL can name a host — `file://attacker.example/C:/…/index.html`
  // has our path on someone else's machine — so the host must be empty too
  // (review of #169). `file://localhost/…` normalises to an empty host, and is
  // ours.
  return parsed.protocol === 'file:' && parsed.host === '' && parsed.pathname === page.pathname
}

/** The frame an IPC message came from, as much as the check needs. */
export interface SenderFrame {
  url: string
  /** A subframe is never trusted, even one showing our own page. */
  isMainFrame: boolean
}

/**
 * Whether an IPC message may be answered: it came from the main frame of
 * Kinvue's own page. Null — a frame already gone, or navigated away before
 * the message was handled — is not trusted.
 */
export function isTrustedSender(frame: SenderFrame | null, page: AppPage): boolean {
  return frame !== null && frame.isMainFrame && isAppUrl(frame.url, page)
}

/** A navigation about to happen, and the way to refuse it. */
interface Navigation {
  url: string
  preventDefault(): void
}

/** What `keepToPage` listens on: any window's contents. */
export interface Navigates {
  on(event: 'will-navigate', listener: (details: Navigation) => void): unknown
  on(event: 'will-frame-navigate', listener: (details: Navigation) => void): unknown
  on(event: 'will-redirect', listener: (details: Navigation) => void): unknown
}

/**
 * Refuses `contents` every navigation to anything but Kinvue's own page. A redirect is a
 * navigation too, and so is a subframe's: `will-navigate` is the main frame's alone, and a
 * subframe is the cheapest way to reach another page without disturbing it (review of #169).
 *
 * Nothing here goes anywhere on purpose. Two windows are pressed to on purpose, and read their
 * buttons at `will-frame-navigate`, refusing each there as well: the recovery card's, whose
 * buttons are links (`card-window.ts`, KV-340), and the one it is used in, whose are forms
 * (`use-card-window.ts`, KV-342). Any other refusal is something going wrong.
 */
export function keepToPage(contents: Navigates, page: AppPage): void {
  const refuse = (details: Navigation): void => {
    if (!isAppUrl(details.url, page)) details.preventDefault()
  }
  contents.on('will-navigate', refuse)
  contents.on('will-frame-navigate', refuse)
  contents.on('will-redirect', refuse)
}
