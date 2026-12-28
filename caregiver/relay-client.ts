import { endingBytes } from '@kinvue/core/sync/ending'
import {
  type Ack,
  ANSWER_WAIT_MS,
  ENDED,
  HEADERS,
  isObject,
  isPairingId,
  isSignature,
  type Join,
  MAX_SEALED_CHARS,
  MAX_WAITING_PER_VIEWER,
  REFUSED,
  type Reveal,
  ROUTES,
  STANDING,
} from '@kinvue/core/sync/protocol'
import { freshNonce, publicKeys, type Secrets, sha256Hex, signatureHolds, signRequest } from './crypto'

/**
 * The phone's client for the household's relay (KV-315): a viewer's routes, each
 * request signed with the keys of the one share it is for. It keeps the rules the check-in
 * device's client does (`app/main/relay-client.ts`, KV-282), for its reasons:
 *
 * - **Never in the clear, never redirected.** HTTPS, refused before a byte is sent;
 *   plain HTTP only to this very machine by number, which is how the tests reach a relay.
 * - **Signs the path it sends**, as the URL has it.
 * - **The relay is not trusted with the phone's memory or time** (T3): an answer is read up
 *   to what an honest one can weigh, and waited for `ANSWER_WAIT_MS`. Its words tell its
 *   refusals apart (`REFUSED`) and are never shown.
 *
 * **`fetch` is handed in by the shell** (#179). A webview's own `fetch` is held to the
 * browser's cross-origin rules, and the relay grants no origin anything, so the shell has to
 * send these natively; what it hands in must keep `redirect: 'error'` and the time limit.
 */

/** The relay's answer: its status, and its body as JSON, or null when empty or not JSON. */
export interface RelayAnswer {
  status: number
  body: unknown
}

/** What the relay takes this phone for. `unknown`: no answer, or one that does not say. */
export type Standing = 'viewer' | 'ended' | 'not-enrolled' | 'unknown'

/** What a viewer asks of the relay. Null when no answer came, or one too long to read. */
export interface ViewerRelay {
  readonly address: string
  /** Joins a pairing, or asks again for the device's value: the same body each time. */
  join(pairing: string, body: Join): Promise<RelayAnswer | null>
  reveal(pairing: string, value: string): Promise<RelayAnswer | null>
  /** GET /v1/envelopes: what waits for this phone. */
  mailbox(): Promise<RelayAnswer | null>
  /** POST /v1/ack: this phone holds every stream up to `through`. */
  ack(through: number): Promise<RelayAnswer | null>
  /**
   * GET /v1/standing: what the relay takes this phone for (`standingOf`), asked without
   * fetching anything, so it leaves no time in the person's list of when each phone fetched
   * (KV-311).
   */
  standing(): Promise<RelayAnswer | null>
}

/** A mailbox at its fullest (`protocol.ts`), with room for each envelope's JSON. */
export const MAX_MAILBOX_BYTES = MAX_WAITING_PER_VIEWER * (MAX_SEALED_CHARS + 256) + 256

/** Every other answer is a few hundred bytes. */
export const MAX_SMALL_ANSWER_BYTES = 16 * 1024

/**
 * This machine, for trying a relay on it: the one address a debug build of the phone's app sends
 * to over http (`RelayRequest.java`), so no more is allowed here (review of #328). By number,
 * since a name is whatever a resolver says.
 */
const THIS_MACHINE = '127.0.0.1'

/**
 * The relay's address as typed, as an origin; or why it cannot be one, for the caregiver.
 * `thisMachine` is whether a relay on this very machine may be spoken to over http. A released app
 * says no, so nothing here takes silence for yes (review of #328).
 */
export function relayAddress(
  typed: string,
  thisMachine: boolean,
): { origin: string } | { problem: string } {
  const NOT_ONE = {
    problem: 'That is not a relay’s address. It starts with https://, then the name of the relay.',
  }
  let url: URL
  try {
    url = new URL(typed.trim())
  } catch {
    return NOT_ONE
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return NOT_ONE
  if (url.protocol === 'http:' && !(thisMachine && url.hostname === THIS_MACHINE)) {
    return {
      problem:
        'The relay has to be reached over https://. Over http:// anyone on the network ' +
        'between could watch when this phone speaks to it.',
    }
  }
  if (url.username !== '' || url.password !== '') {
    return {
      problem: 'The address has a name or a password in it. The relay needs neither: leave them out.',
    }
  }
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '') {
    return {
      problem: 'The relay answers at its name alone. Leave out anything after it, from the first /.',
    }
  }
  return { origin: url.origin }
}

/** The words of a refusal, or null: read to tell refusals apart, never shown. */
const wordsOf = (answer: RelayAnswer): string | null =>
  isObject(answer.body) && typeof answer.body.error === 'string' ? answer.body.error : null

/** Whether `answer` is the refusal `REFUSED` names, in its status and its words. */
export const isRefusal = (
  answer: RelayAnswer,
  status: number,
  which: keyof typeof REFUSED,
): boolean => answer.status === status && wordsOf(answer) === REFUSED[which]

/**
 * Whether the relay said this viewer's sharing has ended (KV-31): the status **and** its
 * body, so a bare 410 — a proxy's page for a site that moved, say — is not taken for it.
 * Its word alone: nothing is deleted on it (`endedBy`).
 */
const saysEnded = (answer: RelayAnswer): boolean =>
  answer.status === 410 && isObject(answer.body) && answer.body.status === ENDED.status

/**
 * What `answer` says of whether sharing with `viewer` has ended, or null when it does not
 * say it has. `ended` only when the check-in device this phone paired with signed that it
 * did (KV-317, T13): on that the check-ins are deleted. Said without that signature it is
 * `ended-unconfirmed`, which whoever runs the relay can say of anyone.
 */
export async function endedBy(
  answer: RelayAnswer,
  { viewer, device }: { viewer: string; device: string },
): Promise<'ended' | 'ended-unconfirmed' | null> {
  if (!saysEnded(answer)) return null
  const { ending } = answer.body as { ending?: unknown }
  const signed = isSignature(ending) && (await signatureHolds(device, endingBytes(viewer), ending))
  return signed ? 'ended' : 'ended-unconfirmed'
}

/** GET /v1/standing's answer, read. `ended` is the relay's word, unchecked: see `endedBy`. */
export function standingOf(answer: RelayAnswer | null): Standing {
  if (answer === null) return 'unknown'
  const { status, body } = answer
  if (status === 200 && isObject(body) && body.status === STANDING.status) return 'viewer'
  if (isRefusal(answer, 401, 'notEnrolled')) return 'not-enrolled'
  return saysEnded(answer) ? 'ended' : 'unknown'
}

/** `text` as JSON, or null when it is not any. */
const jsonOf = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/** `res`'s body as text, or null when it is longer than `max` bytes or stops partway. */
async function readAtMost(res: Response, max: number): Promise<string | null> {
  if (res.body === null) return ''
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  let length = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return text + decoder.decode()
      length += value.length
      if (length > max) {
        await reader.cancel().catch(() => undefined)
        return null
      }
      text += decoder.decode(value, { stream: true })
    }
  } catch {
    return null
  }
}

export function createViewerRelay(options: {
  /** As `relayAddress` gave it. */
  address: string
  secrets: Secrets
  fetch?: typeof fetch
  now?: () => number
  timeoutMs?: number
  /** See `relayAddress`. Left out, https alone. */
  thisMachine?: boolean
}): ViewerRelay {
  const checked = relayAddress(options.address, options.thisMachine === true)
  if ('problem' in checked) throw new Error(checked.problem)
  const address = checked.origin
  const { secrets } = options
  // Called as a plain function: a browser's `fetch` refuses to run as an object's method.
  const send: typeof fetch = options.fetch ?? ((...args) => fetch(...args))
  const now = options.now ?? Date.now
  const timeoutMs = options.timeoutMs ?? ANSWER_WAIT_MS

  const request = async (
    method: 'GET' | 'POST',
    path: string,
    max: number,
    body?: unknown,
  ): Promise<RelayAnswer | null> => {
    const text = body === undefined ? '' : JSON.stringify(body)
    const bodyHash = await sha256Hex(text)
    const nonce = await freshNonce()
    const { key } = await publicKeys(secrets)
    const at = now()
    const signature = await signRequest(secrets, { method, path, at, nonce, bodyHash })
    let res: Response
    try {
      res = await send(address + path, {
        method,
        headers: {
          [HEADERS.key]: key,
          [HEADERS.at]: String(at),
          [HEADERS.nonce]: nonce,
          [HEADERS.signature]: signature,
          [HEADERS.bodyHash]: bodyHash,
          ...(text === '' ? {} : { 'content-type': 'application/json' }),
        },
        body: text === '' ? undefined : text,
        // No cookie, no cached answer, no referrer: the request is its signature alone.
        credentials: 'omit',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch {
      return null
    }
    const answer = await readAtMost(res, max)
    if (answer === null) return null
    return { status: res.status, body: jsonOf(answer) }
  }

  /** A pairing's path; throws unless `id` is one, so no other route is reached. */
  const pairingPath = (id: string, rest: string): string => {
    if (!isPairingId(id)) throw new Error(`not a pairing's id: ${id}`)
    return `${ROUTES.pairings}/${id}${rest}`
  }

  return {
    address,
    join: async (pairing, body) =>
      request('POST', pairingPath(pairing, '/viewer'), MAX_SMALL_ANSWER_BYTES, body),
    reveal: async (pairing, value) => {
      const body: Reveal = { value }
      return request('POST', pairingPath(pairing, '/reveal'), MAX_SMALL_ANSWER_BYTES, body)
    },
    mailbox: () => request('GET', ROUTES.envelopes, MAX_MAILBOX_BYTES),
    ack: (through) => {
      const body: Ack = { through }
      return request('POST', ROUTES.ack, MAX_SMALL_ANSWER_BYTES, body)
    },
    standing: () => request('GET', ROUTES.standing, MAX_SMALL_ANSWER_BYTES),
  }
}
