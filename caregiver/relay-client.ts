import {
  cardBytes,
  cardEndingBytes,
  cardEndsAt,
  type CardProof,
  cardVoidBytes,
  isCardProof,
  isVoidCard,
  MAX_VOID_CARDS,
} from '@kinvue/core/sync/card'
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
  REQUEST_WINDOW_MS,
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
   * (KV-311). Told of recovery cards as a mailbox tells them (`endingSoon`, `newlyVoid`).
   */
  standing(): Promise<RelayAnswer | null>
}

/** A mailbox at its fullest (`protocol.ts`), with room for the JSON of each envelope and void card. */
export const MAX_MAILBOX_BYTES =
  MAX_WAITING_PER_VIEWER * (MAX_SEALED_CHARS + 256) + MAX_VOID_CARDS * 256 + 1024

/** A standing at its fullest: a card in use, and every void one a relay hands on (review of #339). */
export const MAX_STANDING_BYTES = MAX_VOID_CARDS * 256 + 1024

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
 * did (KV-317, T13), or a recovery card it vouched for did and its wait is over (KV-332): on
 * either the check-ins are deleted. Said with neither it is `ended-unconfirmed`, which
 * whoever runs the relay can say of anyone.
 *
 * `now` is this phone's clock. The relay ends a share by its own, and answers nobody whose
 * clock is further from it than `REQUEST_WINDOW_MS`, so a phone that much behind takes it.
 */
export async function endedBy(
  answer: RelayAnswer,
  whose: Whose,
  now: number,
): Promise<'ended' | 'ended-unconfirmed' | null> {
  if (!saysEnded(answer)) return null
  const { viewer, device } = whose
  const { ending, card } = answer.body as { ending?: unknown; card?: unknown }
  if (isSignature(ending) && (await signatureHolds(device, endingBytes(viewer), ending))) {
    return 'ended'
  }
  const used = await cardUse(card, whose)
  const over = used !== null && now >= used.endsAt - REQUEST_WINDOW_MS
  return over ? 'ended' : 'ended-unconfirmed'
}

/** A share, by this phone's key in it and the check-in device's, and what it knows of its cards. */
interface Whose {
  viewer: string
  device: string
  /** The cards that device has signed as void, by key (KV-336): nothing is taken from one. */
  voidCards: readonly string[]
}

/** A recovery card in use: whose key, and when every share ends by it. */
export interface CardInUse {
  card: string
  endsAt: number
}

/**
 * The recovery card used to end this share, or null when `proof` does not show that one was: it
 * is not vouched for by the check-in device this phone paired with, did not sign for this
 * phone, or is void. The relay cannot make either signature.
 */
async function cardUse(proof: unknown, whose: Whose): Promise<CardInUse | null> {
  if (!isCardProof(proof)) return null
  const { card, vouch, at, ending }: CardProof = proof
  if (whose.voidCards.includes(card)) return null
  if (!(await signatureHolds(whose.device, cardBytes(card), vouch))) return null
  const signed = await signatureHolds(card, cardEndingBytes(whose.viewer, at), ending)
  return signed ? { card, endsAt: cardEndsAt(at) } : null
}

/**
 * The recovery card in use that will end this share, as a mailbox or a standing says it, or null
 * when it does not, or cannot show it.
 */
export async function endingSoon(answer: RelayAnswer, whose: Whose): Promise<CardInUse | null> {
  if (answer.status !== 200 || !isObject(answer.body)) return null
  return cardUse(answer.body.card, whose)
}

/**
 * The cards a mailbox, or a standing, shows to be void that `whose` does not know of yet, by key
 * (KV-336). One the check-in device did not sign for is passed over, as an announcement that does not check
 * is: the relay could otherwise void the card in the person's hand.
 */
export async function newlyVoid(answer: RelayAnswer, whose: Whose): Promise<string[]> {
  if (answer.status !== 200 || !isObject(answer.body)) return []
  const { voidCards } = answer.body
  if (!Array.isArray(voidCards)) return []
  const found = new Set<string>()
  // The newest, which a relay lists last.
  for (const given of (voidCards as unknown[]).slice(-MAX_VOID_CARDS)) {
    if (!isVoidCard(given) || whose.voidCards.includes(given.card)) continue
    if (await signatureHolds(whose.device, cardVoidBytes(given.card), given.signature)) {
      found.add(given.card)
    }
  }
  return [...found]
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
    standing: () => request('GET', ROUTES.standing, MAX_STANDING_BYTES),
  }
}
