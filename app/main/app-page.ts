import { APP_PAGE_URL } from './app-protocol'

/**
 * The page the window loads, worked out once (review of #295), and what Chromium
 * may resolve because of it (KV-294).
 *
 * Both are needed twice: by `boot.ts`, which sets the resolver rules before
 * `ready` and before the single-instance lock, and by `index.ts`, which loads the
 * page and checks against it. One value both import, rather than one computed in
 * each from the same inputs, which would have to stay alike with nothing holding
 * them so. The bundle evaluates this file once.
 *
 * It runs in a second copy that is about to be refused, so it imports nothing of
 * the app's beyond `app-protocol.ts`, as `tests/single-instance.test.ts` holds.
 * Which page is *ours*, and which frame is answered, stays `security.ts`'s.
 */

/** Where Kinvue's own page lives, and the exact URL the window loads for it. */
export type AppPage =
  /** Development: the electron-vite dev server, matched by origin. */
  | { kind: 'dev'; origin: string; url: string }
  /**
   * Built: `app://kinvue/index.html` (KV-19), matched by protocol, host and
   * path. Node's `URL` gives `app:` the origin "null", as it does `javascript:`
   * and `data:`, so an origin would match them all (review of #192).
   */
  | { kind: 'app'; protocol: string; host: string; pathname: string; url: string }
  /** A `file:` dev URL: `index.html` on disk, matched by path. A `file:` origin is "null" too. */
  | { kind: 'file'; pathname: string; url: string }

/** The page, and what was wrong with the dev server's address, if anything. */
export interface ResolvedPage {
  page: AppPage
  /** Said once the app is ready, as a `.env` that cannot be read is; null when all is well. */
  problem: string | null
}

const filePage = (fileUrl: string): AppPage => ({
  kind: 'file',
  pathname: new URL(fileUrl).pathname,
  url: new URL(fileUrl).href,
})

const appPage = (appUrl: string): AppPage => {
  const parsed = new URL(appUrl)
  return {
    kind: 'app',
    protocol: parsed.protocol,
    host: parsed.host,
    pathname: parsed.pathname,
    url: parsed.href,
  }
}

/**
 * The page the window loads: the dev server when electron-vite names one, the
 * built page at `builtUrl` — `app://kinvue/index.html` (KV-19) — otherwise.
 * `createWindow` loads `page.url` itself, so the URL the window is at and the
 * URL these checks compare against are one string, not two built different
 * ways that must agree (review of #169).
 *
 * Only an `http(s)` dev server is matched by origin. Anything else has no
 * origin to match — a `file:`, `data:` or `about:` URL's origin is the string
 * "null" — and matching on it made every URL without an origin "our page",
 * `javascript:` included. A `file:` dev URL is a file page like the built one;
 * anything else, or a value that is not a URL at all (`localhost:5173` parses
 * as the scheme `localhost:`), falls back to the built page and is reported,
 * rather than inverting the boundary or throwing before there is a window to
 * say why (review of #169).
 */
export function resolveAppPage(devUrl: string | undefined, builtUrl: string): ResolvedPage {
  const built = appPage(builtUrl)
  if (devUrl === undefined || devUrl === '') return { page: built, problem: null }
  let parsed: URL
  try {
    parsed = new URL(devUrl)
  } catch {
    return {
      page: built,
      problem: `ELECTRON_RENDERER_URL is not a URL ("${devUrl}"), so the built page was loaded instead.`,
    }
  }
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    return { page: { kind: 'dev', origin: parsed.origin, url: parsed.href }, problem: null }
  }
  if (parsed.protocol === 'file:' && parsed.host === '') return { page: filePage(parsed.href), problem: null }
  return {
    page: built,
    problem:
      `ELECTRON_RENDERER_URL must be an http(s) or local file URL, not "${devUrl}", ` +
      'so the built page was loaded instead.',
  }
}

/**
 * What Chromium may resolve in this app: no name at all (KV-294). Its own network
 * here carries the page's loads of its `app://` files and the main process's reads
 * of them, and neither resolves a name; the relay client uses Node's `fetch`, and
 * the SDK its runtime's own connection, each with a resolver of its own (measured
 * for Node in main: it still resolves a name).
 *
 * It closes every way over TCP that the page's CSP does not govern, each measured
 * from the built app's page (`scripts/page-network.ts`): a `<link rel="dns-prefetch">`
 * sent the name it carries to the network's DNS, and WebRTC reached a TURN server
 * over TCP and over TLS, and a peer at a remote ICE candidate over TCP, the page
 * naming each — resolved by Chromium even when it is an address, so an address is
 * closed too. WebRTC's UDP is closed apart, by the window's WebRTC policy (`index.ts`).
 *
 * **What it costs** is whatever Chromium would fetch for itself. The one known is
 * a spellchecker's dictionary: where Chromium's spellchecker is Hunspell, as on
 * Linux, it downloads one, and here cannot, so a text field (the pain note) is not
 * spellchecked there. Not measured on Linux. On Windows the spellchecker is the
 * system's: a misspelt word typed into the page fetched nothing, before or after
 * (review of #295). A download nobody makes sends nobody the household's language.
 * Anything moved later onto Electron's `net`, an updater say, would resolve nothing
 * either, and needs a resolver of its own, not these rules undone.
 *
 * The dev server is the one exception, and only while it is the page: in development
 * the window loads from it by name.
 */
export const RESOLVE_NOTHING = 'MAP * ~NOTFOUND'

export function resolverRules(page: AppPage): string {
  if (page.kind !== 'dev') return RESOLVE_NOTHING
  // A rule names a host without the brackets a URL puts round an IPv6 address:
  // `EXCLUDE [::1]` matched nothing, and the dev page at `http://[::1]:…` did not
  // load (review of #295).
  const host = new URL(page.url).hostname.replace(/^\[(.*)\]$/, '$1')
  return `${RESOLVE_NOTHING}, EXCLUDE ${host}`
}

/** The page this run loads, from electron-vite's dev address if it named one. */
export const resolvedPage: ResolvedPage = resolveAppPage(process.env.ELECTRON_RENDERER_URL, APP_PAGE_URL)
