import { createHash, randomBytes } from 'node:crypto'
import { isIP } from 'node:net'
import {
  type Enrol,
  ENROL_TOKEN_TTL_MS,
  HEADERS,
  isToken,
  type Keys,
  REFUSED,
  REQUEST_TIMEOUT_MS,
  REQUEST_WINDOW_MS,
  ROUTES,
} from '@kinvue/core/sync/protocol'
import { type DeviceSecrets, publicKeys, signRequest } from './envelope-seal'

/**
 * The check-in device's client for the household's relay (KV-282): every request signed
 * with the device's own key (KV-280), as the relay requires (KV-39), and enrolment with the
 * household's one-time token. The bytes signed are core's (`core/sync/protocol.ts`), and
 * the signing `envelope-seal.ts`'s, which holds the library.
 *
 * - **Never in the clear, never redirected.** HTTPS to anything but this computer, refused
 *   before a byte is sent: the relay refuses plain HTTP off loopback too, but a signed
 *   request sent in the clear for it to refuse has already told the network between when
 *   this device spoke and to whom. A redirect is not followed, so an answer cannot send a
 *   request somewhere it was not addressed.
 * - **The relay is not trusted with this computer's memory or time.** It is T3's and T4's
 *   adversary: an answer is read up to `MAX_ANSWER_BYTES`, and a request waits for one
 *   `REQUEST_TIMEOUT_MS`, the minute the relay gives a request to arrive. What the relay
 *   says in words is read to tell its refusals apart (`REFUSED`), never shown.
 * - **Enrolment knows its own answer may be lost.** The relay enrols the device and then
 *   forgets the token, so a device whose answer never arrived and that asks again is told
 *   the token is not one — what T17 says a token used by someone else first is told. Before
 *   it says that, the client asks the relay whether it knows this device.
 *
 * Takes the device's secrets for as long as it lives, and never zeroes them: hand it a
 * copy (`DeviceKeyStore.secrets`). Where the relay's address is kept, and whether this
 * device has enrolled, are the screen's that asks for them (#40).
 */

/**
 * The most of an answer read, in bytes. The device's answers are a pairing or each
 * viewer's deliveries, a few KB; a relay sending more is not answering, and is not read.
 */
export const MAX_ANSWER_BYTES = 1024 * 1024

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

export interface RelayClient {
  /** The relay's address, as it was checked: an origin, with no path. */
  readonly address: string
  /**
   * One request, signed, to `path` (from `/`, query included). Null when no answer came:
   * nothing reached, no answer in time, or an answer too long to read.
   */
  request(method: string, path: string, body?: unknown): Promise<RelayAnswer | null>
  /** Whether the relay knows this device as its check-in device; null with no answer. */
  enrolled(): Promise<boolean | null>
  /** Enrols this device with the household's one-time token. Never throws for an answer. */
  enrol(token: string): Promise<Enrolment>
}

/** Whether `host`, as a URL gives it, is this computer only. */
function isLoopback(host: string): boolean {
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
  if (bare === 'localhost') return true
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
      'The relay has to be reached over https:// unless it runs on this computer. Over ' +
      'http:// anyone on the network between could watch when this computer speaks to it.'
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

/** The words of a refusal, or null when `body` is not one. */
const errorOf = (body: unknown): string | null =>
  typeof body === 'object' &&
  body !== null &&
  typeof (body as { error?: unknown }).error === 'string'
    ? (body as { error: string }).error
    : null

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

const MINUTES = (ms: number): number => ms / 60_000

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
        `${MINUTES(ENROL_TOKEN_TTL_MS)} minutes old, or someone else may have used it first. ` +
        'To tell which, start the relay again. If it gives a new token, use that one. If it ' +
        'says a check-in device is enrolled, someone else used this token: nothing has been ' +
        'shared with them, and stopping the relay, removing its data file and starting it ' +
        'again undoes it.'
      )
    case 'another-device':
      return (
        'The relay already has a check-in device, and it is not this computer: a relay takes ' +
        'one. If no other computer was set up to share, someone else enrolled with an earlier ' +
        'token. Nothing has been shared from this computer, and stopping the relay, removing ' +
        'its data file and starting it again undoes it.'
      )
    case 'clock':
      return (
        "This computer's clock and the relay's are more than " +
        `${MINUTES(REQUEST_WINDOW_MS)} minutes apart, so the relay cannot tell when this ` +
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
        `The relay refused to enrol this computer (${status === null ? 'no status' : status}). ` +
        'Nothing has been changed here.'
      )
  }
}

export function createRelayClient(options: {
  address: string
  secrets: DeviceSecrets
  fetch?: typeof fetch
  /** This computer's clock, in milliseconds. */
  now?: () => number
  timeoutMs?: number
}): RelayClient {
  const problem = addressProblem(options.address)
  if (problem !== null) throw new Error(problem)
  const address = new URL(options.address.trim()).origin
  const { secrets } = options
  const send = options.fetch ?? fetch
  const now = options.now ?? Date.now
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS
  let keys: Promise<Keys> | null = null
  const ownKeys = (): Promise<Keys> => (keys ??= publicKeys(secrets))

  const request = async (
    method: string,
    path: string,
    body?: unknown,
  ): Promise<RelayAnswer | null> => {
    if (!path.startsWith('/')) throw new Error(`a relay path starts with /, not ${path}`)
    const text = body === undefined ? '' : JSON.stringify(body)
    const bodyHash = sha256Hex(Buffer.from(text, 'utf8'))
    const at = now()
    const nonce = randomBytes(16).toString('base64url')
    const signature = await signRequest(secrets, { method, path, at, nonce, bodyHash })
    const { key } = await ownKeys()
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

  /** Whether an answer at a device's route says the relay knows this device; null if neither. */
  const knows = (answer: RelayAnswer): boolean | null => {
    if (answer.status === 200) return true
    if (answer.status === 401 && errorOf(answer.body) === REFUSED.notEnrolled) return false
    return null
  }

  const enrolled = async (): Promise<boolean | null> => {
    const answer = await request('GET', ROUTES.deliveries)
    return answer === null ? null : knows(answer)
  }

  const refused = (outcome: EnrolRefusal, status: number | null): Enrolment => ({
    outcome,
    status,
    words: enrolWords(outcome, address, status),
  })

  return {
    address,
    request,
    enrolled,

    async enrol(typed) {
      const token = typed.trim()
      if (!isToken(token)) return refused('not-a-token', null)
      const { receiveKey } = await ownKeys()
      const body: Enrol = { token, receiveKey }
      const answer = await request('POST', ROUTES.enrol, body)
      if (answer === null) return refused('unreachable', null)
      const { status } = answer
      if (status === 204) return { outcome: 'enrolled' }
      const error = errorOf(answer.body)
      if (status === 401 && error === REFUSED.clock) return refused('clock', status)
      if (status === 429) return refused('too-many', status)
      const gone = status === 401 && error === REFUSED.token
      const taken = status === 409 && error === REFUSED.deviceEnrolled
      if (!gone && !taken) return refused('refused', status)
      // This device, enrolled by an earlier ask whose answer was lost, is told the token is
      // gone, or that a device is enrolled: asked before either is said of someone else.
      const asked = await request('GET', ROUTES.deliveries)
      if (asked === null) return refused('unreachable', null)
      const known = knows(asked)
      if (known === true) return { outcome: 'enrolled' }
      if (known === null) return refused('refused', asked.status)
      return refused(gone ? 'token-refused' : 'another-device', status)
    },
  }
}
