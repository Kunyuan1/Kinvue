import { createHash, randomBytes } from 'node:crypto'
import { isIP } from 'node:net'
import {
  ANSWER_WAIT_MS,
  type DeviceValue,
  type Enrol,
  type Envelope,
  ENROL_TOKEN_TTL_MS,
  HEADERS,
  isObject,
  isKey,
  isPairingId,
  isToken,
  type Keys,
  MINUTE_MS,
  type PostEnvelopes,
  type PutBack,
  REFUSED,
  REQUEST_WINDOW_MS,
  ROUTES,
  type SignedRequest,
} from '@kinvue/core/sync/protocol'
import { type CardStanding, cardUseBytes, type SetCard } from '@kinvue/core/sync/card'
import { type DeviceSigner, signatureHolds } from './envelope-seal'

/**
 * The check-in device's client for the household's relay (KV-282): every request signed
 * with the device's own key (KV-280), as the relay requires (KV-39), and enrolment with the
 * household's one-time token. The bytes signed are core's (`core/sync/protocol.ts`), and
 * the signing the key store's (`DeviceKeyStore.signer`).
 *
 * - **Holds no secret.** It signs through the key store's signer, so the seed stays in
 *   the one place that keeps it sealed (review of #284).
 * - **Signs only what its calls name.** The transport signs whatever it is handed as the
 *   device, so it stays in the main process: nothing hands it, or a client, past IPC. A
 *   screen asks for one of the client's calls by name, and each route the device uses
 *   gets its own call as it is built (#40, #41; review of #284).
 * - **Never in the clear, never redirected.** HTTPS to anything but this computer, refused
 *   before a byte is sent: the relay refuses plain HTTP off loopback too, but a signed
 *   request sent in the clear for it to refuse has already told the network between when
 *   this device spoke and to whom. This computer is `127.x` or `[::1]`, by number: a name
 *   such as `localhost` is whatever the resolver and the hosts file say (review of #284).
 *   A redirect is not followed, so an answer cannot send a request somewhere it was not
 *   addressed.
 * - **Signs what is sent.** The URL is built before anything is signed, and the path
 *   signed is the URL's, as `fetch` sends it: a path the parser rewrites (dot segments,
 *   spaces) would otherwise be signed one way, sent another, and refused as a forgery
 *   (review of #284).
 * - **The relay is not trusted with this computer's memory or time.** It is T3's and T4's
 *   adversary: an answer is read up to `MAX_ANSWER_BYTES`, and waited for
 *   `ANSWER_WAIT_MS`, longer than the relay gives a request to arrive, so the device does
 *   not abandon a request the relay goes on to carry out (review of #284). What the relay
 *   says in words is read to tell its refusals apart (`REFUSED`), never shown.
 * - **Enrolment knows its own answer may be lost.** The relay answers the device's own
 *   keys again (review of #284). A relay that does not, or one closed to this address for
 *   now, would tell a device whose answer was lost that its token is not one, which is
 *   what T17 says a token used by someone else first is told. So before saying that,
 *   another device, or too many attempts, the client asks the relay whether it knows this
 *   device, at a route the lockout does not close.
 *
 * Where the relay's address is kept is `relay-address.ts`'s, and whether this device has
 * enrolled is asked of the relay each time (`sharing.ts`, KV-290).
 */

/**
 * The most of an answer read, in bytes. The device's answers are a pairing or each
 * viewer's deliveries, a few KB; a relay sending more is not answering, and is not read.
 */
export const MAX_ANSWER_BYTES = 1024 * 1024

/** The methods the relay's routes take. */
export type Method = 'GET' | 'POST' | 'DELETE'

/** The relay's answer: its status, and its body as JSON, or null when empty or not JSON. */
export interface RelayAnswer {
  status: number
  body: unknown
}

/** Why enrolment did not happen, each said in `enrolWords`. */
export type EnrolRefusal =
  /** Not the shape of a token: refused here, never sent. */
  | 'not-a-token'
  /** The relay knows no such token now, and does not know this device (T17). */
  | 'token-refused'
  /** The relay has a check-in device, and it is not this one. */
  | 'another-device'
  /** Refused, and the relay then did not say whether it knows this device. */
  | 'unconfirmed'
  /** This computer's clock and the relay's differ by more than `REQUEST_WINDOW_MS`. */
  | 'clock'
  /** The relay is refusing attempts from this address for now. */
  | 'too-many'
  /** No answer: the address, the relay, or the network between. */
  | 'unreachable'
  /** Any other answer. */
  | 'refused'

export type Enrolment =
  | { outcome: 'enrolled' }
  | { outcome: EnrolRefusal; status: number | null; words: string }

/** What sends signed requests to one relay, whoever's key signs them (`createSignedRequests`). */
export interface SignedRequests {
  /** The relay's address, as it was checked: an origin, with no path. */
  readonly address: string
  /**
   * One request, signed, to `path` (from `/`, query included). Null when no answer came:
   * nothing reached, no answer in time, or an answer too long to read.
   */
  request(method: Method, path: string, body?: unknown): Promise<RelayAnswer | null>
}

/**
 * Signed requests to the relay, as the device. Signs whatever it is handed, so it is the
 * main process's alone: never handed past IPC, and never given to a screen.
 */
export interface RelayTransport extends SignedRequests {
  /** The device's public keys, as the relay knows it. */
  keys(): Promise<Keys>
  /** That a viewer's sharing has ended, by their key, signed for their phone (KV-317). */
  signEnding(viewer: string): Promise<string>
  /** That a recovery card may end this device's shares, by its key, signed (KV-332). */
  signCard(card: string): Promise<string>
  /** That one no longer may, by its key, signed for the phones (KV-336). */
  signVoidCard(card: string): Promise<string>
}

/**
 * What the device asks of the relay, one call a route. The pairing calls give the relay's
 * answer as it came, null with none, for `device-pairing.ts` to read; a pairing's id is
 * checked before it is put in a path, so no call reaches a route it does not name.
 */
export interface RelayClient {
  readonly address: string
  /** The device's public keys, as the relay knows it. */
  keys(): Promise<Keys>
  /** Whether the relay knows this device as its check-in device; null with no answer. */
  enrolled(): Promise<boolean | null>
  /** Enrols this device with the household's one-time token. Never throws for an answer. */
  enrol(token: string): Promise<Enrolment>
  /** GET /v1/deliveries: the viewers the relay holds for this device. */
  deliveries(): Promise<RelayAnswer | null>
  /** POST /v1/pairings: a pairing opens, closing any other (KV-276). */
  openPairing(): Promise<RelayAnswer | null>
  /** GET /v1/pairings/:id: who has joined it. */
  pairing(id: string): Promise<RelayAnswer | null>
  /** POST /v1/pairings/:id/device: this device's random value. */
  addPairingValue(id: string, value: string): Promise<RelayAnswer | null>
  /** POST /v1/pairings/:id/confirm: the viewer who joined is approved. */
  confirmPairing(id: string): Promise<RelayAnswer | null>
  /** DELETE /v1/pairings/:id: closed. */
  closePairing(id: string): Promise<RelayAnswer | null>
  /**
   * DELETE /v1/viewers/:key: the viewer's share ended, their mailbox and enrolment going
   * together (KV-300, #45). 204 ended, or already had; 404 the relay holds no such viewer.
   * Sent with this device's signature that it ended, which the relay hands to the viewer's
   * phone: without it the phone does not delete what it holds (KV-317).
   */
  endViewer(key: string): Promise<RelayAnswer | null>
  /**
   * POST /v1/viewers/:key: a viewer the person approved, held at the relay again with
   * everything up to `ackedThrough` acknowledged, after it was restored from an older backup
   * (KV-351). 204 held; 409 their share ended there, or nobody may be let in now.
   */
  putBack(viewer: Keys, ackedThrough: number): Promise<RelayAnswer | null>
  /**
   * POST /v1/envelopes: envelopes into viewers' mailboxes (KV-304), all taken or none. 200
   * with what was done (`Posted`); 422 a viewer the relay does not hold; 507 a mailbox full.
   */
  postEnvelopes(envelopes: readonly Envelope[]): Promise<RelayAnswer | null>
  /**
   * POST /v1/card: the recovery card with this public key, with this device's signature that
   * it may end its shares (KV-332), in the place of the one named, or of none. The one named goes
   * with its signature that it is void, for the phones (KV-336). 204 kept; 409 one is in use, or
   * another is there than the one named.
   */
  setCard(card: string, replaces: string | null): Promise<RelayAnswer | null>
  /** GET /v1/card: whether there is a card, and whether it is in use (`cardStandingOf`). */
  card(): Promise<RelayAnswer | null>
  /**
   * DELETE /v1/card/use: every share goes on, and the card in use in `standing`, as `card` gave
   * it, is good for nothing more, which this device signs for the phones (KV-336). **Only once
   * the card's own signature shows that it was used** (review of #339): the standing is the
   * relay's word, and on that alone it could have the card in the person's hand made void.
   * `asking` is waited for once it does, and before the relay is asked: the device writes there
   * that the card is void (KV-352). It is not to fail.
   */
  cancelCard(standing: CardStanding, asking?: () => Promise<void>): Promise<CancelledCard>
  /**
   * DELETE /v1/card: a card this device made void, gone from a relay restored from a backup that
   * still has it, in use or not (KV-352). **Only for one this device's own record says is void**,
   * never on the relay's word. 204 gone; 409 another is there.
   */
  dropCard(card: string): Promise<RelayAnswer | null>
}

/** What cancelling a card's use comes to. Only `cancelled` says that every share goes on. */
export type CancelledCard =
  | { outcome: 'cancelled' }
  /** None is in use, as when it was cancelled by an ask whose answer was lost: `card` says. */
  | { outcome: 'not-used' }
  /** Another is in use than the one the person was shown. */
  | { outcome: 'changed' }
  /** The relay says it is in use and cannot show that it is. Nothing was signed, or sent. */
  | { outcome: 'unproven' }
  | { outcome: 'unreachable' }
  | { outcome: 'refused'; status: number }

/** Whether `host`, as a URL gives it, is this computer, by number. */
function isLoopback(host: string): boolean {
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
  if (isIP(bare) === 4) return bare.startsWith('127.')
  return isIP(bare) === 6 && bare === '::1'
}

/**
 * Why `typed` cannot be the relay's address, in words for whoever is setting up sharing,
 * or null when it can. Checked before anything is sent to it.
 */
export function addressProblem(typed: string): string | null {
  let url: URL
  try {
    url = new URL(typed.trim())
  } catch {
    return 'That is not a web address. It starts with https://, then the name of the relay.'
  }
  if (url.protocol === 'http:' && !isLoopback(url.hostname)) {
    return (
      'The relay has to be reached over https://, unless it runs on this computer and is ' +
      'named by number, as http://127.0.0.1 is. Over http:// anyone on the network between ' +
      'could watch when this computer speaks to it.'
    )
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return 'That is not a web address. It starts with https://, then the name of the relay.'
  }
  if (url.username !== '' || url.password !== '') {
    return 'The address has a name or a password in it. The relay needs neither: leave them out.'
  }
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '') {
    return 'The relay answers at its name alone. Leave out anything after it, from the first /.'
  }
  return null
}

const sha256Hex = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')

/** The words of a refusal, or null when `body` is not one: read to tell refusals apart. */
export const errorOf = (body: unknown): string | null =>
  isObject(body) && typeof body.error === 'string' ? body.error : null

/** `res`'s body as text, or null when it is longer than `max` bytes or stops partway. */
async function readAtMost(res: Response, max: number): Promise<string | null> {
  const declared = Number(res.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > max) {
    await res.body?.cancel().catch(() => undefined)
    return null
  }
  if (res.body === null) return ''
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      length += value.length
      if (length > max) {
        await reader.cancel().catch(() => undefined)
        return null
      }
      chunks.push(value)
    }
  } catch {
    return null
  }
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * What each refusal says, to whoever is setting up sharing at this computer. T17's is the
 * one that matters: a refused token is said to be possibly someone else's doing, with how
 * to tell and how to undo it, never reported as a failure to connect (ARCHITECTURE.md).
 */
export function enrolWords(refusal: EnrolRefusal, address: string, status: number | null): string {
  switch (refusal) {
    case 'not-a-token':
      return (
        'That is not a token from the relay. A token is the 22 letters, digits, - and _ ' +
        'the relay gives when it starts.'
      )
    case 'token-refused':
      return (
        'The relay refused that token. It may have been typed wrong, or be more than ' +
        `${ENROL_TOKEN_TTL_MS / MINUTE_MS} minutes old, or someone else may have used it first. ` +
        'To tell which, start the relay again. If it gives a new token, use that one. If it ' +
        'says a check-in device is enrolled, someone else used this token: nothing has been ' +
        'shared with them, and stopping the relay, removing its data file and starting it ' +
        'again undoes it.'
      )
    case 'another-device':
      return (
        'The relay already has a check-in device, and it is not this computer: a relay takes ' +
        'one. Nothing has been shared from this computer. If no other computer here was set ' +
        'up to share, stopping the relay, removing its data file and starting it again ' +
        'leaves it with none.'
      )
    case 'unconfirmed':
      return (
        `The relay refused to enrol this computer (${status ?? 'no status'}), and did not ` +
        'answer when asked whether it already has. Nothing has been changed here: try again ' +
        'in a few minutes.'
      )
    case 'clock':
      return (
        "This computer's clock and the relay's are more than " +
        `${REQUEST_WINDOW_MS / MINUTE_MS} minutes apart, so the relay cannot tell when this ` +
        'computer asked. Set both clocks right and try again.'
      )
    case 'too-many':
      return (
        'The relay has refused too many attempts from this network, and is taking no more ' +
        'for now. Wait a few minutes and try again.'
      )
    case 'unreachable':
      return (
        `The relay at ${address} did not answer. Check the address, that the relay is ` +
        'running, and that this computer can reach it.'
      )
    case 'refused':
      return (
        `The relay refused to enrol this computer (${status ?? 'no status'}). ` +
        'Nothing has been changed here.'
      )
  }
}

/** Requests to the relay at `address`, each signed by `sign` as `key`: a device's, or a card's. */
export function createSignedRequests(options: {
  address: string
  /** The public key the relay knows whoever is asking by. */
  key: () => Promise<string>
  sign: (request: SignedRequest) => Promise<string>
  fetch?: typeof fetch
  /** This computer's clock, in milliseconds. */
  now?: () => number
  timeoutMs?: number
  /** Waited on before each request is signed and sent: how often it may ask (`ask-limit.ts`). */
  turn?: () => Promise<void>
}): SignedRequests {
  const problem = addressProblem(options.address)
  if (problem !== null) throw new Error(problem)
  const address = new URL(options.address.trim()).origin
  const send = options.fetch ?? fetch
  const now = options.now ?? Date.now
  const timeoutMs = options.timeoutMs ?? ANSWER_WAIT_MS
  const request = async (
    method: Method,
    path: string,
    body?: unknown,
  ): Promise<RelayAnswer | null> => {
    const url = new URL(path, address)
    if (!path.startsWith('/') || url.origin !== address || url.hash !== '') {
      throw new Error(`not a path at the relay, from /: ${path}`)
    }
    // As the URL has it, and so as it is sent and as the relay checks it.
    const target = url.pathname + url.search
    const text = body === undefined ? '' : JSON.stringify(body)
    const bodyHash = sha256Hex(Buffer.from(text, 'utf8'))
    // Before the time is taken, so a request that waited is not signed with an old one.
    await options.turn?.()
    const at = now()
    const nonce = randomBytes(16).toString('base64url')
    const signature = await options.sign({ method, path: target, at, nonce, bodyHash })
    const key = await options.key()
    let res: Response
    try {
      res = await send(address + target, {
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
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch {
      return null
    }
    const answer = await readAtMost(res, MAX_ANSWER_BYTES)
    if (answer === null) return null
    let parsed: unknown = null
    if (answer !== '') {
      try {
        parsed = JSON.parse(answer)
      } catch {
        parsed = null
      }
    }
    return { status: res.status, body: parsed }
  }

  return { address, request }
}

/** The check-in device's requests, signed through the key store's `signer`. */
export function createRelayTransport(
  options: { signer: DeviceSigner } & Omit<
    Parameters<typeof createSignedRequests>[0],
    'key' | 'sign'
  >,
): RelayTransport {
  const { signer } = options
  let ownKeys: Promise<Keys> | null = null
  const keys = (): Promise<Keys> => (ownKeys ??= signer.keys())
  const { address, request } = createSignedRequests({
    ...options,
    key: async () => (await keys()).key,
    sign: (asked) => signer.sign(asked),
  })
  return {
    address,
    keys,
    request,
    signEnding: (viewer) => signer.signEnding(viewer),
    signCard: (card) => signer.signCard(card),
    signVoidCard: (card) => signer.signVoidCard(card),
  }
}

/** A viewer's path; throws unless `key` is a public key, so no other route is reached. */
function viewerPath(key: string): string {
  if (!isKey(key)) throw new Error(`not a viewer's key: ${key}`)
  return `${ROUTES.viewers}${key}`
}

/** A pairing's path, with `rest` after it; throws unless `id` is a pairing's id. */
function pairingPath(id: string, rest = ''): string {
  if (!isPairingId(id)) throw new Error(`not a pairing's id: ${id}`)
  return `${ROUTES.pairings}/${id}${rest}`
}

/**
 * Whether the relay knows this device, from its answer to GET /v1/deliveries: the viewers
 * for a device it knows, "not enrolled" for one it does not, or that a recovery card retired
 * (KV-332), and null for any other answer or none. One reading, so a caller that also wants
 * the viewers asks once (review of #291).
 */
export function enrolledBy(answer: RelayAnswer | null): boolean | null {
  if (answer === null) return null
  if (answer.status === 200) return true
  if (answer.status === 401 && errorOf(answer.body) === REFUSED.notEnrolled) return false
  if (endedByCard(answer)) return false
  return null
}

/** Whether the relay says a recovery card ended every share, and this device's place with them. */
export const endedByCard = (answer: RelayAnswer | null): boolean =>
  answer?.status === 410 && errorOf(answer.body) === REFUSED.retired

export function createRelayClient(transport: RelayTransport): RelayClient {
  const { address } = transport

  const enrolled = async (): Promise<boolean | null> =>
    enrolledBy(await transport.request('GET', ROUTES.deliveries))

  /** A request to a pairing's route; refused, as a rejection, unless `id` is a pairing's id. */
  const atPairing = async (
    method: Method,
    id: string,
    rest = '',
    body?: unknown,
  ): Promise<RelayAnswer | null> => {
    const path = pairingPath(id, rest)
    return await transport.request(method, path, body)
  }

  const refused = (outcome: EnrolRefusal, status: number | null): Enrolment => ({
    outcome,
    status,
    words: enrolWords(outcome, address, status),
  })

  return {
    address,
    keys: () => transport.keys(),
    enrolled,
    deliveries: () => transport.request('GET', ROUTES.deliveries),
    openPairing: () => transport.request('POST', ROUTES.pairings),
    pairing: (id) => atPairing('GET', id),
    addPairingValue: (id, value) => {
      const body: DeviceValue = { value }
      return atPairing('POST', id, '/device', body)
    },
    confirmPairing: (id) => atPairing('POST', id, '/confirm'),
    closePairing: (id) => atPairing('DELETE', id),
    endViewer: async (key) => {
      const path = viewerPath(key)
      return await transport.request('DELETE', `${path}?ending=${await transport.signEnding(key)}`)
    },
    putBack: async ({ key, receiveKey }, ackedThrough) => {
      const body: PutBack = { receiveKey, ackedThrough }
      return await transport.request('POST', viewerPath(key), body)
    },
    postEnvelopes: (envelopes) => {
      const body: PostEnvelopes = { envelopes: [...envelopes] }
      return transport.request('POST', ROUTES.envelopes, body)
    },
    setCard: async (card, replaces) => {
      const body: SetCard = {
        card,
        vouch: await transport.signCard(card),
        replaces:
          replaces === null
            ? null
            : { card: replaces, signature: await transport.signVoidCard(replaces) },
      }
      return await transport.request('POST', ROUTES.card, body)
    },
    card: () => transport.request('GET', ROUTES.card),
    cancelCard: async ({ card, use }, asking) => {
      if (card === null || use === null) return { outcome: 'not-used' }
      const used =
        use.signature !== null && (await signatureHolds(card, cardUseBytes(use.at), use.signature))
      if (!used) return { outcome: 'unproven' }
      await asking?.()
      const signature = await transport.signVoidCard(card)
      const path = `${ROUTES.cardUse}?card=${card}&signature=${signature}`
      const answer = await transport.request('DELETE', path)
      if (answer === null || answer.status >= 500) return { outcome: 'unreachable' }
      if (answer.status === 204) return { outcome: 'cancelled' }
      const said = answer.status === 409 ? errorOf(answer.body) : null
      if (said === REFUSED.cardNotUsed) return { outcome: 'not-used' }
      if (said === REFUSED.cardOther) return { outcome: 'changed' }
      return { outcome: 'refused', status: answer.status }
    },
    dropCard: async (card) => {
      const signature = await transport.signVoidCard(card)
      return await transport.request('DELETE', `${ROUTES.card}?card=${card}&signature=${signature}`)
    },

    async enrol(typed) {
      const token = typed.trim()
      if (!isToken(token)) return refused('not-a-token', null)
      const { receiveKey } = await transport.keys()
      const body: Enrol = { token, receiveKey }
      const answer = await transport.request('POST', ROUTES.enrol, body)
      if (answer === null) return refused('unreachable', null)
      const { status } = answer
      if (status === 204) return { outcome: 'enrolled' }
      const error = errorOf(answer.body)
      if (status === 401 && error === REFUSED.clock) return refused('clock', status)
      const outcome: EnrolRefusal | null =
        status === 429
          ? 'too-many'
          : status === 401 && error === REFUSED.token
            ? 'token-refused'
            : status === 409 && error === REFUSED.deviceEnrolled
              ? 'another-device'
              : null
      if (outcome === null) return refused('refused', status)
      // This device, enrolled by an earlier ask whose answer was lost, may be told any of
      // these by a relay that does not answer it again or is closed to this address: asked,
      // at a route the lockout leaves open, before any is said of someone else.
      const known = await enrolled()
      if (known === true) return { outcome: 'enrolled' }
      // Too many attempts is so whoever this device is; the other two are said only of a
      // device the relay has said it does not know.
      if (known === false || outcome === 'too-many') return refused(outcome, status)
      return refused('unconfirmed', status)
    },
  }
}
