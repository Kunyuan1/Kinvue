import {
  classifyDashboardError,
  failureDetail,
  type DashboardFailure,
} from '@kinvue/core/capture/failure'

/**
 * What to say for a store failure that somehow arrives without its sentence.
 *
 * Keyed by every dashboard failure that has words of its own, so adding one to
 * `DashboardFailure` does not compile until it has a floor here — the same
 * guarantee the capture and submit screens get from their copy tables. The
 * store always writes a sentence, so these are floors, not the expected path.
 */
const FLOOR: Record<Exclude<DashboardFailure, 'unknown'>, string> = {
  'store-unreadable':
    'The saved check-in history could not be read. Nothing in it has been changed.',
  'store-unreachable':
    'The saved check-in history could not be opened. Another program may be using it, ' +
    'or its permissions may need checking. Nothing has been changed.',
  'store-newer':
    'The saved check-in history was written by a newer version of Kinvue. Nothing has been ' +
    'changed. The newer version can read it.',
  'store-record-unknown':
    'One entry in the saved check-in history could not be read. Nothing has been changed, ' +
    'and the rest of the history is intact. The file needs someone to look at it.',
  'store-locked':
    "The saved check-in history is encrypted, and this computer's key store is not available " +
    'just now. It may be locked. Nothing has been changed. Once it is unlocked, close Kinvue ' +
    'and open it again.',
  'store-undecryptable':
    "The saved check-in history could not be opened with this account's key. Nothing has " +
    'been changed.',
}

/**
 * Why the list could not be reloaded, for each failure, said after a write that
 * landed (KV-235). The store's own sentence for each ends "Nothing has been
 * changed", which is true of the read that failed and false of the check-in
 * just saved or deleted before it. These keep what that sentence is for — the
 * cause, and what to do about it — without the clause. An unreadable history
 * most of all: *Start a new history* is offered under it, and must not appear
 * under a sentence that never said the history could not be read.
 */
const RELOAD_CAUSE: Record<Exclude<DashboardFailure, 'unknown'>, string> = {
  'store-unreadable': 'The saved check-in history could not be read.',
  'store-unreachable':
    'The saved check-in history could not be opened: another program may be using it, or ' +
    'its permissions may need checking.',
  'store-newer':
    'The saved check-in history was written by a newer version of Kinvue, which can read it.',
  'store-record-unknown':
    'One entry in the saved check-in history could not be read, and the file needs someone ' +
    'to look at it.',
  'store-locked':
    "The saved check-in history is encrypted, and this computer's key store is not available " +
    'just now. It may be locked. Once it is unlocked, close Kinvue and open it again.',
  'store-undecryptable':
    "The saved check-in history could not be opened with this account's key.",
}

/**
 * What the error box says when a write landed and the reload after it did not
 * (KV-235): what landed, that the list is out of date, and why when the store
 * said why. The one place "The list could not be reloaded." is written.
 */
export function staleText(error: unknown, landed: string): string {
  const failure = classifyDashboardError(error)
  const said = `${landed} The list could not be reloaded.`
  return failure === 'unknown' ? said : `${said} ${RELOAD_CAUSE[failure]}`
}

/**
 * What the dashboard's error box says when the check-in list cannot be shown
 * or the demo cannot be seeded (KV-95).
 *
 * It used to show `String(error)`, which for an unreadable history read
 * "Error: Error invoking remote method 'sessions:list': UnreadableStoreError:
 * kinvue/store-unreadable: The check-in history at …" — the one sentence
 * written for the caregiver, behind three layers of transport. A store failure
 * now shows its own sentence alone. Anything the dashboard has no words for
 * gets `fallback`, a plain sentence from the call site, and the caller logs the
 * original.
 *
 * `classifyDashboardError` picks the *earliest* tag in the text and
 * `failureDetail` reads the sentence after *this* tag. They agree whenever one
 * error carries one tag, which is every store error; were a message ever to
 * quote a second, the earliest — written by the code that threw — decides both.
 *
 * Kept out of `App.tsx` and free of React so the suite can reach it without a
 * DOM.
 */
export function dashboardErrorText(error: unknown, fallback: string): string {
  const failure = classifyDashboardError(error)
  if (failure === 'unknown') return fallback
  return failureDetail(error, failure) ?? FLOOR[failure]
}
