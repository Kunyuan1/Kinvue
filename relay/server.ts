import {
  createServer,
  STATUS_CODES,
  type IncomingMessage,
  type RequestListener,
  type Server,
  type ServerOptions,
  type ServerResponse,
} from 'node:http'
import { createServer as createTlsServer } from 'node:https'
import { BlockList, isIP, type Socket } from 'node:net'
import {
  cardBytes,
  cardEndingBytes,
  cardUseBytes,
  cardVoidBytes,
  checkSetCard,
  checkUseCard,
  isVoidCard,
  MAX_CARD_BODY_BYTES,
  type SetCard,
  type UseCard,
  type VoidCard,
} from '@kinvue/core/sync/card'
import { endingBytes } from '@kinvue/core/sync/ending'
import {
  checkAck,
  checkEnrol,
  checkJoin,
  checkPairingValue,
  checkPostEnvelopes,
  checkPutBack,
  type Deliveries,
  ENDED,
  HEADERS,
  isBodyHash,
  isKey,
  isNonce,
  isPairingId,
  isSignature,
  MAX_BODY_BYTES,
  MAX_SMALL_BODY_BYTES,
  requestBytes,
  REQUEST_TIMEOUT_MS,
  REFUSED,
  REQUEST_WINDOW_MS,
  type RelayTrouble,
  ROUTES,
  STANDING,
  type StandingSent,
  type Ack,
  type DeviceValue,
  type Ended,
  type Enrol,
  type Join,
  type Joined,
  type Mailbox,
  type PostEnvelopes,
  type PutBack,
  type Reveal,
  type Posted,
} from '@kinvue/core/sync/protocol'
import { hashOf, signedBy } from './keys'
import { CardInUseError, RelayFullError, type RelayStore, type Role } from './store'
import { troublesFrom } from './troubles'

/**
 * The household's relay, as HTTP (KV-39). Its routes, each for one role but one:
 *
 * - the check-in device posts envelopes, reads when each viewer fetched, ends a viewer's
 *   sharing, lets one in, makes a recovery card, cancels one in use, and takes away one it made
 *   void that a restored relay has again (KV-352);
 * - a viewer fetches its own mailbox and acknowledges what it holds;
 * - a recovery card is used, and with the device reads who has access (KV-332).
 *
 * **Every request is signed** by the key it names (`HEADERS`), over `requestBytes`: its
 * method, path, time, a nonce and its body's hash. A request outside `REQUEST_WINDOW_MS`
 * of this clock, or with a nonce already seen inside it, is refused, so a captured request
 * cannot be sent again. Nonces are kept in memory only: a restart forgets them, so a
 * request captured in the five minutes before one could be replayed once after it. Every
 * write it could make is idempotent — an envelope already held, an ack already taken, a
 * viewer already ended, a fetch of what was already handed over, which the file keeps
 * (KV-224) — except a fetch that finds envelopes posted since it was captured. Those are
 * handed, sealed, to whoever replayed it, and recorded as a delivery at the replay's time;
 * the viewer's own fetch of them later may then go unrecorded (KV-233). Small, but it
 * lands in the access history a person reads to judge who is looking (review of #216), so
 * #40's wording for that history should not present it as exact.
 *
 * **A viewer reaches only its own mailbox.** It is named by the key that signed, never by
 * anything in the request, so there is no way to ask for another's (KV-31: viewers cannot
 * see each other).
 *
 * **A viewer whose sharing ended is told so, and only so** (KV-31), on any route, once its
 * signature checks out. That answer is what makes their app delete its copy. The exception is
 * a recovery card, which is announced (KV-33): what it signed says when it was used.
 *
 * **Three routes take a key nobody enrolled yet**: the check-in device redeeming the
 * household's token, and a viewer joining a pairing and revealing its value (KV-39,
 * KV-276; the protocol says why each is safe to open). Each is signed by that key, and each
 * is one-shot, so none spends a nonce. They are the ones a stranger can reach, so failures
 * there are counted per address, and an address that fails `MAX_FAILED_ATTEMPTS` times
 * inside `ATTEMPT_WINDOW_MS` is refused until the window passes. Behind a reverse proxy
 * every request has the proxy's address, and the limit is then one for everyone:
 * fail-closed, which is the right way round for the routes that let someone in. Unless the
 * relay is told the proxy's address (`trustedProxy`, KV-268): then a request from it is
 * counted by the address it forwards, and a request from anywhere else by its own,
 * whatever it says it forwards.
 *
 * **What it logs** (`log`): each request's method, its route with any id or key left out,
 * its status, and how long it took. Never a body, a key, a header or an address — a log is
 * where health data leaks from first (#46), and these hold nothing that needs one.
 *
 * **What it tells** (`tell`, KV-225): its own failures, for whoever runs it — a request
 * it could not carry out, a retention run that failed, and once, a trusted proxy that
 * forwards no address it can read (KV-268). Under the log's rule, and never
 * for anything a caller did: a request refused, or one cut off before it was whole, is
 * the caller's and tells nothing.
 *
 * Errors say what was wrong with the request in a few words, and never repeat its body.
 *
 * **A bad signature costs it no body at all** (KV-226, review of #256). The signature is
 * over the body's hash, and the hash travels in a header beside it, so the signature is
 * checked before a byte of the body is read; the body, once read, has to hash to what was
 * signed. A forgery is refused on its headers, whoever's key it claims — the device's
 * included, which every viewer is given. Then, for a key that signed: `MAX_BODY_BYTES`,
 * about 4 MB, for the check-in device posting envelopes, `MAX_CARD_BODY_BYTES`, 64 KiB, for a
 * recovery card being used, and `MAX_SMALL_BODY_BYTES`, 4 KiB, for everything else.
 *
 * Bad signatures are counted against an address only at the open routes, where a
 * stranger is guessing at a way in. Counted everywhere, a stranger behind the same reverse
 * proxy as the household — every request has the proxy's address — could lock the
 * household's own devices out of carrying check-ins, which is not the fail-closed choice
 * the open routes make: refusing someone in is safe, refusing everyone's check-ins is not.
 */

/** Failed attempts at the open routes one address may make inside the window. */
export const MAX_FAILED_ATTEMPTS = 10

/** How long a failed attempt at an open route is counted against its address. */
export const ATTEMPT_WINDOW_MS = 10 * 60 * 1000

/**
 * How often the attempt ledger forgets addresses whose failures have aged out. Its own, so
 * how often nonces are swept never changes it (second review of #218).
 */
export const ATTEMPT_SWEEP_MS = 30 * 1000

/**
 * The most addresses the attempt ledger keeps apart (review of #271). Past it, an address
 * it does not hold already is counted with every other such address, as one: as everyone
 * behind a proxy was before KV-268. So a stranger with more addresses than this fills it
 * and is back to sharing one limit, fail-closed, rather than growing the relay's memory
 * for as long as they keep sending.
 */
export const MAX_ADDRESSES_COUNTED = 10_000

/**
 * How long a request may take to send its headers. The whole request's limit is the
 * protocol's `REQUEST_TIMEOUT_MS`, stated against the largest body it allows.
 */
export const HEADERS_TIMEOUT_MS = 10 * 1000

/** One line of the relay's log: nothing in it about who, or what was sent. */
export interface LogEntry {
  method: string
  /** The route as written in `ROUTES`, with ids and keys as `:pairing` and `:viewer`. */
  route: string
  status: number
  ms: number
}

export interface RelayOptions {
  store: RelayStore
  /** The relay's clock, in milliseconds. */
  now?: () => number
  /** Where each request's `LogEntry` goes. Nowhere, unless given. */
  log?: (entry: LogEntry) => void
  /**
   * Where a failure of the relay's own is said, in words for whoever runs it (KV-225):
   * standard error, in `main`. Nowhere, unless given. See `wordsOf` and `safely`.
   */
  tell?: (line: string) => void
  /**
   * When this relay's file was last backed up, or null for never (KV-361): from `relay/main.ts`,
   * which knows where the file is. Not given, nothing is said of backups.
   */
  backedUpAt?: () => Promise<number | null>
  /** How long a request may take to send its headers: `HEADERS_TIMEOUT_MS`, unless given. */
  headersTimeoutMs?: number
  /**
   * The relay's certificate and its key, PEM. Given, it serves HTTPS; not, plain HTTP —
   * which `relay/main.ts` allows on loopback only, where a reverse proxy in front of it
   * terminates TLS (#46).
   */
  tls?: { cert: string | Buffer; key: string | Buffer }
  /**
   * The reverse proxy's address, as the relay sees its connections arrive (KV-268). Given,
   * a request from it at an open route is counted by the address it forwards
   * (`countedAddress`). Not, every request is counted by its connection's address.
   */
  trustedProxy?: string
}

/** The longest a failure's own words are quoted at, in characters: an error, not a transcript. */
export const FAILURE_WORDS = 300

/** Where a quoted message ends: the first line break of any kind. */
const LINE_BREAK = /[\r\n\u2028\u2029]/
/** What is left of a line once it is cut: nothing that can move a terminal's cursor. */
const CONTROL = /\p{Cc}/gu
/**
 * Anything shaped like a key, a signature, a nonce's worth of random or sealed bytes: a
 * run of 40 or more of the characters those are written in. A key is 43 of them.
 */
const KEY_LIKE = /[A-Za-z0-9_-]{40,}/g

/**
 * What an error says, for a line told to whoever runs the relay (KV-225): its name where
 * that says something, and its message, on one line and no longer than `FAILURE_WORDS`.
 *
 * **The log's rule holds here too, and here is where it is kept: no key, no body, no
 * address** (review of #253). These are the relay's own failures — a full disk, a rename
 * refused, a file it cannot read — and what they quote is the relay's file and the
 * operating system's reason. But a message is whatever its thrower wrote, and the store
 * has one that names a key (a file holding an ended viewer's key twice). So this does not
 * trust the message: anything in it shaped like a key or sealed bytes is left out,
 * whoever wrote it. A path of the relay's own is short of that shape and stays, which is
 * what a reader needs from a failed rename.
 *
 * Cut at the first line break so an error that carries more — a stack, a cause — cannot
 * bring it along, and cleared of control characters so nothing in it can redraw the line
 * it is printed on. The name is kept when it is not plain `Error`: `TypeError: …` is a
 * bug in the relay, and `ENOSPC: …` is a disk, and whoever reads this should be able to
 * tell which (review of #253).
 *
 * Never throws, whatever it is handed: a thrown value is by definition unexpected, and
 * this runs where the relay is already failing.
 */
export function wordsOf(err: unknown): string {
  let said: string
  try {
    const message: unknown = err instanceof Error ? err.message : err
    const text = typeof message === 'string' ? message : String(message)
    const name: unknown = err instanceof Error ? err.name : undefined
    said = typeof name === 'string' && name !== '' && name !== 'Error' ? `${name}: ${text}` : text
  } catch {
    return 'no reason given'
  }
  const line = (said.split(LINE_BREAK, 1)[0] ?? '')
    .replace(CONTROL, '')
    .replace(KEY_LIKE, '[left out]')
    .trim()
  if (line === '') return 'no reason given'
  // By character, not by code unit: half of a pair is not a character.
  const characters = Array.from(line)
  return characters.length > FAILURE_WORDS
    ? `${characters.slice(0, FAILURE_WORDS).join('')}…`
    : line
}

/**
 * `tell`, made safe to call where a throw would be an unhandled rejection or an uncaught
 * exception (KV-225, review of #253): the line is built and told inside one guard, so
 * neither a `tell` that throws nor a line that cannot be made is one more thing to fail.
 * A line that cannot be told is the one thing lost, as a log line is.
 *
 * A stream that fails later, with an `'error'` event and no throw — a closed pipe — is
 * not something this can see; `relay/main.ts` listens for that on the streams it writes.
 */
export function safely(tell: (line: string) => void): (line: () => string) => void {
  return (line) => {
    try {
      tell(line())
    } catch {
      // Dropped.
    }
  }
}

/** A path as its route, for the log: what it names left out. */
export function routeOf(path: string): string {
  if (path.startsWith(ROUTES.viewers)) return `${ROUTES.viewers}:viewer`
  const pairing = /^\/v1\/pairings\/[^/]+(\/viewer|\/device|\/reveal|\/confirm)?$/.exec(path)
  if (pairing !== null) return `${ROUTES.pairings}/:pairing${pairing[1] ?? ''}`
  const known: string[] = Object.values(ROUTES)
  return known.includes(path) ? path : 'unknown'
}

/**
 * The key an address is counted under (review of #271). An IPv6 address by its /64, which
 * is how one subscriber is addressed: a home connection holds 2^64 of them, so counted one
 * by one, a single line would never be locked out, and would add a key with every try.
 * An IPv4 address, or anything else, as itself.
 */
export function counterKey(address: string): string {
  if (isIP(address) !== 6) return address
  // Only the first four groups are kept, and a dotted tail lies in the last two.
  const [bare = ''] = address.split('%')
  const [head = '', tail] = bare.replace(/\d{1,3}(?:\.\d{1,3}){3}$/, '0:0').split('::')
  const heads = head === '' ? [] : head.split(':')
  const tails = tail === undefined || tail === '' ? [] : tail.split(':')
  const groups =
    tail === undefined
      ? heads
      : [...heads, ...Array<string>(8 - heads.length - tails.length).fill('0'), ...tails]
  const prefix = groups.slice(0, 4).map((group) => parseInt(group, 16).toString(16))
  return `${prefix.join(':')}::/64`
}

/** Where the failures of addresses past `MAX_ADDRESSES_COUNTED` are counted, together. */
const PAST_THE_CEILING = 'past the ceiling'

/**
 * Failed attempts at the open routes, by address, inside the window. Strangers reach it by
 * design, from as many addresses as they like, so it is swept of every address whose
 * failures have all aged out — every `ATTEMPT_SWEEP_MS`, as the nonce ledger is — and not
 * only when that address comes back (review of #218); an IPv6 address is counted by its
 * /64, and it holds at most `MAX_ADDRESSES_COUNTED` apart (review of #271). Exported for
 * its test.
 */
export function attemptLedger() {
  const failures = new Map<string, number[]>()
  let sweptAt = -Infinity
  const sweep = (now: number): void => {
    if (now - sweptAt < ATTEMPT_SWEEP_MS) return
    sweptAt = now
    for (const [address, times] of failures) {
      if (times.every((t) => now - t >= ATTEMPT_WINDOW_MS)) failures.delete(address)
    }
  }
  const recent = (address: string, now: number): number[] => {
    sweep(now)
    const kept = (failures.get(address) ?? []).filter((t) => now - t < ATTEMPT_WINDOW_MS)
    if (kept.length === 0) failures.delete(address)
    else failures.set(address, kept)
    return kept
  }
  /** An address's key: its own, or past the ceiling, the one they all share. */
  const keyOf = (address: string, now: number): string => {
    sweep(now)
    const key = counterKey(address)
    return failures.has(key) || failures.size < MAX_ADDRESSES_COUNTED ? key : PAST_THE_CEILING
  }
  return {
    allowed: (address: string, now: number): boolean =>
      recent(keyOf(address, now), now).length < MAX_FAILED_ATTEMPTS,
    failed: (address: string, now: number): void => {
      const key = keyOf(address, now)
      failures.set(key, [...recent(key, now), now])
    },
    /** How many addresses it holds. */
    size: (): number => failures.size,
  }
}

/** An address as one ledger key: an IPv4 address mapped into IPv6 is the IPv4 address. */
export function plainAddress(address: string): string {
  const lower = address.trim().toLowerCase()
  return /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(lower)?.[1] ?? lower
}

/**
 * Whether a connection's address is `proxy`, however either is written: mapped or not,
 * IPv6 compressed or not. Throws for a `proxy` that is not an IP address, which
 * `relay/main.ts` refuses before it gets here.
 */
export function isFrom(proxy: string): (address: string) => boolean {
  const familyOf = (address: string) => (isIP(address) === 6 ? 'ipv6' : 'ipv4')
  const named = plainAddress(proxy)
  if (isIP(named) === 0) throw new Error(`The trusted proxy ${proxy} is not an IP address.`)
  const list = new BlockList()
  list.addAddress(named, familyOf(named))
  return (address) => {
    const plain = plainAddress(address)
    return isIP(plain) !== 0 && list.check(plain, familyOf(plain))
  }
}

/**
 * Who a request at an open route is counted as (KV-268). Its connection's address, unless
 * that is the trusted proxy's: then the last address in `X-Forwarded-For`, which is the
 * one the proxy itself added for the connection it took. Anything before it was sent by
 * the client, which could name any address it liked and so walk round the limit.
 *
 * The header is read only from the trusted proxy, never from anyone else, for the same
 * reason. And from the proxy, a header missing or with no address last is counted as the
 * proxy, as every request was before: shared, and so fail-closed, and said once. One proxy
 * only: a chain of them would need the relay to trust each hop, and #46 sets up one.
 *
 * **This trusts the proxy to write that last address itself** (review of #271). One that
 * passes the client's header through unchanged — nginx's default, unless told
 * `proxy_set_header X-Forwarded-For $remote_addr;` — hands the client the choice, and the
 * relay cannot tell the difference: that fails open (T19). So does any account on the
 * proxy's machine, which can connect as the proxy does.
 */
export function countedAddress(
  remote: string | undefined,
  forwarded: string | string[] | undefined,
  fromProxy: ((address: string) => boolean) | null,
  unread: () => void = () => {},
): string {
  if (remote === undefined) return 'unknown'
  const own = plainAddress(remote)
  if (fromProxy === null || !fromProxy(remote)) return own
  // Node joins a repeated X-Forwarded-For with ', '; an array is joined the same way.
  const header = Array.isArray(forwarded) ? forwarded.join(',') : (forwarded ?? '')
  const last = forwardedAddress(header.split(',').at(-1) ?? '')
  if (last !== null) return last
  unread()
  return own
}

/**
 * One entry of `X-Forwarded-For` as an address, or null when it is none. Some proxies
 * write the client's port beside it (review of #271): `203.0.113.7:51234`, or
 * `[2001:db8::1]:443`. The port is dropped, never counted.
 */
export function forwardedAddress(entry: string): string | null {
  const trimmed = entry.trim()
  const bracketed = /^\[([^\]]+)\](?::\d{1,5})?$/.exec(trimmed)?.[1]
  const withPort = /^(\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}$/.exec(trimmed)?.[1]
  const plain = plainAddress(bracketed ?? withPort ?? trimmed)
  return isIP(plain) === 0 ? null : plain
}

/** A request's signing headers, read and checked for shape and time. */
interface Claim {
  key: string
  at: number
  nonce: string
  signature: string
  /** The body's SHA-256 as the request states it, and as it was signed. */
  bodyHash: string
  /** The relay's clock when the request arrived. */
  clock: number
}

/** Who a route is for, as a refusal says it. */
const FOR = {
  device: 'for the check-in device',
  viewer: 'for a viewer',
  card: 'for a recovery card',
} as const

/** The one refusal before a key is proven that cost the relay work: counted at open routes. */
const BAD_SIGNATURE = 'bad signature'

/**
 * A join or reveal at a pairing that ended in the last `PAIRING_TTL_MS` (review of #279): a
 * 404, as an unknown one is, but worded apart and never counted, since only an id that
 * existed is remembered and whoever asks at one is not guessing.
 */
const CLOSED = REFUSED.pairingClosed

/**
 * A request that ended before it was whole: the caller hung up, or lost its network, or
 * Node cut it for taking too long (review of #253). Not a refusal — there is nobody left
 * to answer — and not the relay's failure, so it is never told: these lines are what
 * monitoring watches, and a phone leaving Wi-Fi mid-upload is not an alarm. It matters
 * more because the body is read before the signature is checked, so anyone who can reach
 * the port can cut a request short.
 */
class Cut extends Error {
  constructor() {
    super('the request was cut off')
  }
}

class Refusal extends Error {
  constructor(
    readonly status: number,
    readonly reason: string,
  ) {
    super(reason)
  }
}

const send = (res: ServerResponse, status: number, body?: unknown): void => {
  if (body === undefined) {
    res.writeHead(status).end()
    return
  }
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  })
  res.end(text)
}

/**
 * The body, at most `limit` bytes of it: refused on its `Content-Length` before a byte is
 * read, and cut at the limit while it is read, for a body that never said its length.
 */
const readBody = (req: IncomingMessage, limit: number): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    if (Number(req.headers['content-length'] ?? 0) > limit) {
      reject(new Refusal(413, 'body too large'))
      return
    }
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > limit) {
        // Answered, then the rest is read and dropped, so the answer reaches the sender
        // rather than a connection cut under it.
        req.removeAllListeners('data')
        req.resume()
        reject(new Refusal(413, 'body too large'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    // The request's own stream failing is the request being cut, whatever Node calls it
    // (`aborted`, `ECONNRESET`). And closed without ending is the same thing said another
    // way; a promise settles once, so after `end` this changes nothing.
    req.on('error', () => reject(new Cut()))
    req.on('close', () => reject(new Cut()))
  })

const header = (req: IncomingMessage, name: string): string | undefined => {
  const value = req.headers[name]
  return typeof value === 'string' ? value : undefined
}

const parseJson = (body: Buffer): unknown => {
  try {
    return JSON.parse(body.toString('utf8'))
  } catch {
    throw new Refusal(400, 'body is not JSON')
  }
}

/** How often the nonce ledger is swept of nonces whose requests would be refused on time. */
export const NONCE_SWEEP_MS = 30 * 1000

/**
 * Nonces seen inside the window. Swept every `NONCE_SWEEP_MS` rather than on every request,
 * so the cost of a request does not grow with how many came before it (review of #216).
 * Only enrolled keys reach it, so its size is bounded by what they send.
 */
function nonceLedger() {
  const seen = new Map<string, number>()
  let sweptAt = -Infinity
  return (key: string, nonce: string, at: number, now: number): boolean => {
    if (now - sweptAt >= NONCE_SWEEP_MS) {
      for (const [id, until] of seen) if (until < now) seen.delete(id)
      sweptAt = now
    }
    const id = `${key}:${nonce}`
    if (seen.has(id)) return false
    seen.set(id, at + REQUEST_WINDOW_MS)
    return true
  }
}

/**
 * How often Node checks its connections against the timeouts. Node only notices a timeout
 * when it checks, and by default it checks every 30 seconds — so a 10-second header limit
 * cut at up to 30, and every timeout here was late by as much (second review of #218).
 */
export const CONNECTIONS_CHECK_MS = 1000

/**
 * The most connections held at once. A household's relay has a device and a few viewers;
 * this bounds what slow connections can tie up while each runs out its minute (second
 * review of #218).
 */
export const MAX_CONNECTIONS = 64

/**
 * How often retention runs whether or not anything is written (second review of #218).
 * Reads write nothing, so a relay gone quiet — nobody checking in, nobody fetching — would
 * otherwise keep envelopes past 14 days and fetch times past 30, for as long as it stayed
 * quiet. An hour late is the most retention is now.
 */
export const EXPIRE_EVERY_MS = 60 * 60 * 1000

/**
 * Runs `store.expire` every `every` milliseconds until the returned function is called. The
 * timer does not keep the process alive, and a failed run is left for the next: the file
 * holds what it held, and nothing is half written.
 *
 * **A failed run is told, each time** (KV-225). Dropped silently, envelopes stayed past
 * their 14 days and fetch times past their 30 with nothing anywhere to say so, which is
 * the one promise the relay makes about what it keeps. And the first run to work after a
 * failure is told too, so whoever reads the lines knows it has stopped failing rather
 * than stopped being said.
 */
export function expireEvery(
  store: RelayStore,
  every: number,
  now: () => number,
  tell: (line: string) => void = () => {},
  /**
   * Told since when it has failed, from the second failure in a row, since one may be a moment's;
   * and null once a run works (KV-361).
   */
  failingSince: (since: number | null) => void = () => {},
): () => void {
  // Guarded here, not left to the caller: this is exported, and a `tell` that threw in
  // either handler below would be an unhandled rejection (review of #253).
  const say = safely(tell)
  let failing: number | null = null
  const timer = setInterval(() => {
    store.expire(now()).then(
      () => {
        if (failing !== null) say(() => 'Retention ran again: what is past its time has been dropped.')
        failing = null
        failingSince(null)
      },
      (err: unknown) => {
        if (failing === null) failing = now()
        else failingSince(failing)
        say(
          () =>
            `Retention could not run, so envelopes and fetch times past their time are still ` +
            `kept: ${wordsOf(err)}. It is tried again within the hour.`,
        )
      },
    )
  }, every)
  timer.unref()
  return () => clearInterval(timer)
}

export function createRelayServer({
  store,
  now = Date.now,
  log = () => {},
  tell = () => {},
  backedUpAt,
  headersTimeoutMs = HEADERS_TIMEOUT_MS,
  tls,
  trustedProxy,
}: RelayOptions): Server {
  const fresh = nonceLedger()
  const attempts = attemptLedger()
  let retentionSince: number | null = null
  /** What could not be looked into, and has been told: each once, until it can be again. */
  const unknown = new Set<string>()
  /** What `ask` finds, or `otherwise` when it fails. */
  const found = async <T, U>(what: string, ask: () => Promise<T>, otherwise: U): Promise<T | U> => {
    try {
      const value = await ask()
      unknown.delete(what)
      return value
    } catch (err) {
      if (!unknown.has(what)) safely(tell)(() => `${what} could not be found out: ${wordsOf(err)}.`)
      unknown.add(what)
      return otherwise
    }
  }
  /**
   * What is wrong here, for the check-in device (KV-361). Never throws. Each is looked into on its
   * own, so that one that cannot be is told to whoever runs the relay, and hides none of the others
   * (review of #362).
   */
  const troublesAt = async (at: number): Promise<RelayTrouble[]> => {
    const savingSince = await found('Whether the relay can write its file', () => store.savingSince(at), null)
    const backups =
      backedUpAt === undefined
        ? null
        : await found(
            'When the relay was last backed up',
            async () => ({ backupAt: await backedUpAt(), firstViewerAt: await store.firstViewerAt() }),
            null,
          )
    return troublesFrom({ savingSince, retentionSince, ...(backups ?? { backupAt: null, firstViewerAt: null }) }, at)
  }
  const fromProxy = trustedProxy === undefined ? null : isFrom(trustedProxy)
  /**
   * The trusted proxy forwarded no address the relay can read (review of #271): told
   * once, since the setting then changes nothing and whoever runs the relay believes it
   * does. Under the log's rule, it names no address.
   */
  let toldUnread = false
  const unread = (): void => {
    if (toldUnread) return
    toldUnread = true
    say(
      () =>
        'A request came through the trusted proxy (KINVUE_RELAY_TRUSTED_PROXY) with no ' +
        'address last in X-Forwarded-For, so it was counted as the proxy, one limit for ' +
        'everyone behind it. Check that the proxy sets the header. Said once.',
    )
  }

  /**
   * What a request says about who sent it and when, checked before a byte of its body is
   * read: a request with no signature, or from outside the time window, is refused without
   * the relay holding anything for it (review of #216). The signature is checked next, in
   * `signer`, against the body's hash as the request states it — still before the body.
   */
  function claim(req: IncomingMessage): Claim {
    const key = header(req, HEADERS.key)
    const atText = header(req, HEADERS.at)
    const nonce = header(req, HEADERS.nonce)
    const signature = header(req, HEADERS.signature)
    const bodyHash = header(req, HEADERS.bodyHash)
    if (
      !isKey(key) ||
      !isNonce(nonce) ||
      !isSignature(signature) ||
      !isBodyHash(bodyHash) ||
      atText === undefined
    ) {
      throw new Refusal(401, 'not signed')
    }
    const at = Number(atText)
    const clock = now()
    if (!Number.isSafeInteger(at) || Math.abs(clock - at) > REQUEST_WINDOW_MS) {
      throw new Refusal(401, REFUSED.clock)
    }
    return { key, at, nonce, signature, bodyHash, clock }
  }

  /**
   * Who signed this request, and what they are here, checked on its headers alone: the
   * signature is over the body's hash as the request states it, so a forgery is refused
   * without a byte of its body read (review of #256). `open` is for the three routes a
   * key not yet enrolled may use: there its role is null. Elsewhere a key nobody enrolled is
   * refused here too, before its body.
   */
  async function signer(req: IncomingMessage, claimed: Claim, open: boolean) {
    const { key, at, nonce, signature, bodyHash } = claimed
    const bytes = requestBytes({ method: req.method ?? '', path: req.url ?? '', at, nonce, bodyHash })
    if (!signedBy(key, bytes, signature)) throw new Refusal(401, BAD_SIGNATURE)
    // First, so a share the recovery card has ended is over from the next request (KV-332).
    await store.endDue(claimed.clock)
    const role = await store.roleOf(key)
    if (role === null && !open) throw new Refusal(401, REFUSED.notEnrolled)
    return { key, role }
  }

  /**
   * How much body a signed request may have (KV-226): `MAX_BODY_BYTES` for the check-in
   * device posting envelopes, `MAX_CARD_BODY_BYTES` for the recovery card being used, and
   * `MAX_SMALL_BODY_BYTES` for everything else. Decided by the role a signature has proven,
   * so nobody but those two can make the relay read more than 4 KiB.
   */
  const bodyLimit = (req: IncomingMessage, path: string, role: Role | null): number => {
    if (req.method !== 'POST') return MAX_SMALL_BODY_BYTES
    if (path === ROUTES.envelopes && role === 'device') return MAX_BODY_BYTES
    return path === ROUTES.cardUse && role === 'card' ? MAX_CARD_BODY_BYTES : MAX_SMALL_BODY_BYTES
  }

  /**
   * The body, read once the signature has checked out, and refused unless it is the body
   * that was signed. Then, for an enrolled key, the nonce is spent: after the body, so a
   * request whose body was swapped on its way cannot spend the nonce the real one carries;
   * and only for an enrolled key, so the ledger grows only with what enrolled keys send
   * (review of #216). A key at an open route spends none.
   */
  async function proven(req: IncomingMessage, path: string, claimed: Claim, open: boolean) {
    const { key, role } = await signer(req, claimed, open)
    const body = await readBody(req, bodyLimit(req, path, role))
    if (hashOf(body) !== claimed.bodyHash) throw new Refusal(401, BAD_SIGNATURE)
    if (role !== null && !fresh(key, claimed.nonce, claimed.at, claimed.clock)) {
      throw new Refusal(401, 'replayed')
    }
    return { key, role, body }
  }

  /** For a call that lets someone in, refused when nobody may be. */
  const notLetIn = (err: unknown): never => {
    if (err instanceof CardInUseError) throw new Refusal(409, REFUSED.cardInUse)
    throw err instanceof RelayFullError ? new Refusal(409, REFUSED.full) : err
  }

  /** For a device that was this relay's when it asked, and not by its turn in the store. */
  const noLongerDevice = async (key: string): Promise<Refusal> =>
    (await store.roleOf(key)) === 'retired'
      ? new Refusal(410, REFUSED.retired)
      : new Refusal(401, REFUSED.notEnrolled)

  /** Whether the check-in device with this `key` signed that a card is void (KV-336). */
  const voidedBy = (key: string, { card, signature }: VoidCard): boolean =>
    signedBy(key, cardVoidBytes(card), signature)

  /**
   * The card a request asks to be gone, `?card=` with the device's `?signature=` that it is void.
   * Refused, not kept, for the reason a card is: the phones would go on taking it.
   */
  const voidCardAsked = (url: string | undefined, key: string): VoidCard => {
    const asked = new URLSearchParams((url ?? '').split('?')[1])
    const card = { card: asked.get('card'), signature: asked.get('signature') }
    if (!isVoidCard(card)) throw new Refusal(400, 'not a card and a signature')
    if (!voidedBy(key, card)) throw new Refusal(422, REFUSED.voidCard)
    return card
  }

  const only = (role: Role, wanted: keyof typeof FOR): void => {
    if (role !== wanted) throw new Refusal(403, FOR[wanted])
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url ?? '').split('?')[0] ?? ''
    const joining = /^\/v1\/pairings\/([^/]+)\/viewer$/.exec(path)?.[1]
    const revealing = /^\/v1\/pairings\/([^/]+)\/reveal$/.exec(path)?.[1]
    const open =
      req.method === 'POST' &&
      (path === ROUTES.enrol || joining !== undefined || revealing !== undefined)
    // Only the open routes count anything, so only they read who a request is from.
    const address = open
      ? countedAddress(req.socket.remoteAddress, req.headers['x-forwarded-for'], fromProxy, unread)
      : ''
    if (open && !attempts.allowed(address, now())) throw new Refusal(429, 'too many attempts')
    /**
     * A refusal at an open route, counted against its address. What counts (reviews of
     * #218): a bad signature, which cost a verification to find; and every
     * guess at a token or a pairing. Not what is refused on headers alone — unsigned, or
     * outside the time window — which costs nothing, and the second of which is a device
     * whose clock has drifted, better told so every time than locked out. Not what a request
     * the key really signed got wrong in its body, or a conflict it could not have known
     * about: that is a client with a bug, or a household that forgot a device was enrolled,
     * and locking them out helps no one. Nor a pairing someone joined first (KV-269): only
     * a caller who already holds its id can reach that, so it counts no guessing, and the
     * one it would count is the viewer who was meant to join, retrying (T18). With nothing
     * counting it, the store answers it from a read, never a copy of the whole state, so
     * being asked it without limit costs a signature, a small body and a turn in the
     * store's queue, as any unknown key's request does (review of #270).
     */
    const failed = (status: number, reason: string): Refusal => {
      attempts.failed(address, now())
      return new Refusal(status, reason)
    }
    let request: { key: string; role: Role | null; body: Buffer }
    try {
      request = await proven(req, path, claim(req), open)
    } catch (err) {
      if (open && err instanceof Refusal && err.reason === BAD_SIGNATURE) {
        throw failed(err.status, err.reason)
      }
      throw err
    }
    const { key, body } = request
    const at = now()
    // Again, by the time this is answered at: the body can take a minute to come, and a recovery
    // card's 72 hours be over by then (review of #333).
    await store.endDue(at)
    const role = await store.roleOf(key)
    if (role === null && !open) throw new Refusal(401, REFUSED.notEnrolled)

    if (path === ROUTES.enrol && req.method === 'POST') {
      const value = parseJson(body)
      const problem = checkEnrol(value)
      if (problem !== null) throw new Refusal(400, problem)
      const { token, receiveKey } = value as Enrol
      // The device asking again with its own keys is answered again by the store, before
      // the token, and so never counted (review of #284): its answer was lost, not guessed.
      const result = await store.redeem(token, { key, receiveKey }, at)
      if (result === 'invalid') throw failed(401, REFUSED.token)
      if (result === 'device-exists') throw new Refusal(409, REFUSED.deviceEnrolled)
      if (result === 'key-in-use') throw new Refusal(409, REFUSED.keyInUse)
      send(res, 204)
      return
    }
    if (joining !== undefined && req.method === 'POST') {
      // Before the ended check: a viewer whose sharing ended may be approved again (KV-31).
      if (!isPairingId(joining)) throw failed(404, 'no such pairing')
      const value = parseJson(body)
      const problem = checkJoin(value)
      if (problem !== null) throw new Refusal(400, problem)
      const { receiveKey, commitment } = value as Join
      const result = await store.join(joining, { key, receiveKey }, commitment, at)
      if (result.kind === 'unknown') throw failed(404, 'no such pairing')
      // Not counted (review of #279): a viewer polling its join, or its device, when the
      // pairing closed is not guessing at an id. The relay remembers only ids that existed.
      if (result.kind === 'closed') throw new Refusal(404, CLOSED)
      if (result.kind === 'taken') throw new Refusal(409, REFUSED.joinedAlready)
      if (result.kind === 'recommitted') {
        throw new Refusal(409, 'joined already, with another commitment')
      }
      if (result.kind === 'key-in-use') throw new Refusal(409, REFUSED.keyInUse)
      const joined: Joined = { device: result.device, deviceValue: result.deviceValue }
      send(res, 200, joined)
      return
    }
    if (revealing !== undefined && req.method === 'POST') {
      // Counted as the join is: an unknown pairing is a guess. The rest come from a caller
      // who holds the id, and are a client's bug, the device not ready yet, or a pairing
      // that closed before a reveal's answer came back (KV-276, review of #279).
      if (!isPairingId(revealing)) throw failed(404, 'no such pairing')
      const value = parseJson(body)
      const problem = checkPairingValue(value)
      if (problem !== null) throw new Refusal(400, problem)
      const result = await store.reveal(revealing, key, (value as Reveal).value, at)
      if (result === 'unknown') throw failed(404, 'no such pairing')
      if (result === 'closed') throw new Refusal(404, CLOSED)
      if (result === 'nobody-joined') throw new Refusal(409, 'nobody has joined it')
      if (result === 'not-joined') throw new Refusal(409, 'someone else joined it')
      if (result === 'too-early') throw new Refusal(409, 'the device has not added its value')
      if (result === 'mismatch') throw new Refusal(422, 'does not open the commitment')
      send(res, 204)
      return
    }
    if (role === null) throw new Refusal(401, REFUSED.notEnrolled)
    if (role === 'ended') {
      // With the device's own signature that it did (KV-317), or a recovery card's (KV-332):
      // their phone deletes on either, and never on this relay's word.
      const [ending, card] = [await store.endingOf(key), await store.cardProofOf(key)]
      const ended: Ended = {
        ...ENDED,
        ...(ending === null ? {} : { ending }),
        ...(card === null ? {} : { card }),
      }
      send(res, 410, ended)
      return
    }

    if (role === 'retired') throw new Refusal(410, REFUSED.retired)

    if (path === ROUTES.envelopes && req.method === 'POST') {
      only(role, 'device')
      const value = parseJson(body)
      const problem = checkPostEnvelopes(value)
      if (problem !== null) throw new Refusal(400, problem)
      const result = await store.post((value as PostEnvelopes).envelopes, at)
      if (result.kind === 'unknown-viewer') throw new Refusal(422, 'not a viewer here')
      if (result.kind === 'full') throw new Refusal(507, 'a mailbox is full')
      const { added, replaced, held, acknowledged } = result
      const posted: Posted = { added, replaced, held, acknowledged }
      send(res, 200, posted)
      return
    }
    if (path === ROUTES.envelopes && req.method === 'GET') {
      only(role, 'viewer')
      const [card, voidCards] = [await store.cardProofOf(key), await store.voidCards()]
      const mailbox: Mailbox = {
        envelopes: await store.fetch(key, at),
        ...(card === null ? {} : { card }),
        ...(voidCards.length === 0 ? {} : { voidCards }),
      }
      send(res, 200, mailbox)
      return
    }
    if (path === ROUTES.ack && req.method === 'POST') {
      only(role, 'viewer')
      const value = parseJson(body)
      const problem = checkAck(value)
      if (problem !== null) throw new Refusal(400, problem)
      const acked = await store.ack(key, (value as Ack).through, at)
      if (acked.kind === 'gap') throw new Refusal(422, `stream ${acked.missing} not held here`)
      send(res, 204)
      return
    }
    if (path === ROUTES.standing && req.method === 'GET') {
      only(role, 'viewer')
      const [card, voidCards] = [await store.cardProofOf(key), await store.voidCards()]
      const standing: StandingSent = {
        ...STANDING,
        ...(card === null ? {} : { card }),
        ...(voidCards.length === 0 ? {} : { voidCards }),
      }
      send(res, 200, standing)
      return
    }
    if (path === ROUTES.deliveries && req.method === 'GET') {
      only(role, 'device')
      const troubles = await troublesAt(at)
      const deliveries: Deliveries = {
        ...(await store.deliveries(at)),
        ...(troubles.length === 0 ? {} : { troubles }),
      }
      send(res, 200, deliveries)
      return
    }
    if (path === ROUTES.pairings && req.method === 'POST') {
      only(role, 'device')
      send(res, 201, await store.openPairing(at).catch(notLetIn))
      return
    }
    const pairing = /^\/v1\/pairings\/([^/]+)(\/confirm|\/device)?$/.exec(path)
    if (pairing !== null) {
      only(role, 'device')
      const [, id = '', step] = pairing
      if (!isPairingId(id)) throw new Refusal(404, 'no such pairing')
      if (step === '/device' && req.method === 'POST') {
        const value = parseJson(body)
        const problem = checkPairingValue(value)
        if (problem !== null) throw new Refusal(400, problem)
        const result = await store.addDeviceValue(id, (value as DeviceValue).value, at)
        if (result === 'unknown') throw new Refusal(404, 'no such pairing')
        if (result === 'nobody-joined') throw new Refusal(409, 'nobody has joined it')
        if (result === 'set-already') throw new Refusal(409, 'its value is added already')
        send(res, 204)
        return
      }
      const confirming = step === '/confirm' ? step : undefined
      if (confirming !== undefined && req.method === 'POST') {
        const result = await store.confirm(id, at).catch(notLetIn)
        if (result === 'unknown') throw new Refusal(404, 'no such pairing')
        if (result === 'not-revealed') throw new Refusal(409, 'the viewer has not revealed')
        if (result === 'key-in-use') throw new Refusal(409, REFUSED.keyInUse)
        send(res, 204)
        return
      }
      if (step === undefined && req.method === 'GET') {
        const found = await store.pairing(id, at)
        if (found === null) throw new Refusal(404, 'no such pairing')
        send(res, 200, found)
        return
      }
      if (step === undefined && req.method === 'DELETE') {
        if (!(await store.closePairing(id, at))) throw new Refusal(404, 'no such pairing')
        send(res, 204)
        return
      }
    }
    if (path === ROUTES.card && req.method === 'GET') {
      if (role !== 'card') only(role, 'device')
      send(res, 200, await store.cardStanding(at))
      return
    }
    if (path === ROUTES.card && req.method === 'POST') {
      only(role, 'device')
      const value = parseJson(body)
      const problem = checkSetCard(value)
      if (problem !== null) throw new Refusal(400, problem)
      const { card, vouch, replaces } = value as SetCard
      // Refused, not kept: a phone would check it and delete nothing, and by the day that
      // is found out the device that could have signed another is gone.
      if (!signedBy(key, cardBytes(card), vouch)) throw new Refusal(422, REFUSED.vouch)
      if (replaces !== null && !voidedBy(key, replaces)) throw new Refusal(422, REFUSED.voidCard)
      const result = await store.setCard(key, { card, vouch, replaces }, at)
      if (result === 'not-device') throw await noLongerDevice(key)
      if (result === 'in-use') throw new Refusal(409, REFUSED.cardInUse)
      if (result === 'changed') throw new Refusal(409, REFUSED.cardChanged)
      if (result === 'key-in-use') throw new Refusal(409, REFUSED.keyInUse)
      send(res, 204)
      return
    }
    if (path === ROUTES.card && req.method === 'DELETE') {
      only(role, 'device')
      const card = voidCardAsked(req.url, key)
      const result = await store.dropCard(key, card, at)
      if (result === 'not-device') throw await noLongerDevice(key)
      if (result === 'changed') throw new Refusal(409, REFUSED.cardOther)
      send(res, 204)
      return
    }
    if (path === ROUTES.cardUse && req.method === 'POST') {
      only(role, 'card')
      const value = parseJson(body)
      const problem = checkUseCard(value)
      if (problem !== null) throw new Refusal(400, problem)
      const use = value as UseCard
      // The wait runs from the time the card signed, so that has to be now.
      if (Math.abs(at - use.at) > REQUEST_WINDOW_MS) throw new Refusal(401, REFUSED.clock)
      // Refused, not kept: the check-in device checks it, and could not cancel this use.
      if (!signedBy(key, cardUseBytes(use.at), use.signature)) throw new Refusal(422, REFUSED.cardUse)
      const holds = Object.entries(use.endings).every(([viewer, ending]) =>
        signedBy(key, cardEndingBytes(viewer, use.at), ending),
      )
      if (!holds) throw new Refusal(422, REFUSED.cardEnding)
      const result = await store.useCard(key, use, at)
      if (result === 'not-card') throw new Refusal(401, REFUSED.notEnrolled)
      if (result === 'missed') throw new Refusal(409, REFUSED.cardMissed)
      send(res, 200, await store.cardStanding(at))
      return
    }
    if (path === ROUTES.cardUse && req.method === 'DELETE') {
      only(role, 'device')
      const result = await store.cancelCard(key, voidCardAsked(req.url, key), at)
      if (result === 'not-device') throw await noLongerDevice(key)
      if (result === 'not-used') throw new Refusal(409, REFUSED.cardNotUsed)
      if (result === 'changed') throw new Refusal(409, REFUSED.cardOther)
      send(res, 204)
      return
    }
    if (path.startsWith(ROUTES.viewers) && req.method === 'POST') {
      only(role, 'device')
      const viewer = path.slice(ROUTES.viewers.length)
      if (!isKey(viewer)) throw new Refusal(400, 'not a key')
      const value = parseJson(body)
      const problem = checkPutBack(value)
      if (problem !== null) throw new Refusal(400, problem)
      const { receiveKey, ackedThrough } = value as PutBack
      const result = await store.putBack({ key: viewer, receiveKey }, ackedThrough, at).catch(notLetIn)
      if (result === 'key-in-use') throw new Refusal(409, REFUSED.keyInUse)
      send(res, 204)
      return
    }
    if (path.startsWith(ROUTES.viewers) && req.method === 'DELETE') {
      only(role, 'device')
      const viewer = path.slice(ROUTES.viewers.length)
      if (!isKey(viewer)) throw new Refusal(400, 'not a key')
      // The share ends whatever came with it, so nothing stands in a removal's way (review of
      // #324). A signature that is not the device's would leave a phone holding what it was
      // to delete, so it is not kept, and that is said once the share has ended.
      const given = new URLSearchParams((req.url ?? '').split('?')[1]).get('ending')
      const holds =
        given !== null && isSignature(given) && signedBy(key, endingBytes(viewer), given)
      if (!(await store.revoke(viewer, at, holds ? given : null))) {
        throw new Refusal(404, 'not a viewer here')
      }
      if (given !== null && !holds) throw new Refusal(422, REFUSED.ending)
      send(res, 204)
      return
    }
    throw new Refusal(404, 'no such route')
  }

  /**
   * The log, written so it cannot stop the relay (review of #218): this runs in an event
   * handler, where a throw is an uncaught exception, and a full disk or a closed pipe
   * behind the log is no reason to stop carrying a household's check-ins.
   */
  const record = (entry: LogEntry): void => {
    try {
      log(entry)
    } catch {
      // Dropped: a line that cannot be written is the one thing lost.
    }
  }

  /** A failure said, and never one more thing to fail (KV-225): see `safely`. */
  const say = safely(tell)

  /** When each connection opened, so a request Node cuts is logged with how long it held one. */
  const opened = new WeakMap<object, number>()

  const options: ServerOptions = { connectionsCheckingInterval: CONNECTIONS_CHECK_MS }
  const serve = (handler: RequestListener): Server =>
    tls === undefined
      ? createServer(options, handler)
      : // An HTTPS server is an HTTP server underneath, with every option here, and every
        // event but one: `tlsClientError`, handled below.
        (createTlsServer(
          // A handshake gets the headers' time, not TLS's own two minutes (review of #219).
          { ...options, ...tls, handshakeTimeout: headersTimeoutMs },
          handler,
        ) as unknown as Server)
  const server = serve((req, res) => {
    const started = now()
    // The request as the log names it: its method, and its route with ids and keys left out.
    const method = req.method ?? ''
    const named = routeOf((req.url ?? '').split('?')[0] ?? '')
    res.on('finish', () => {
      record({ method, route: named, status: res.statusCode, ms: now() - started })
    })
    route(req, res).catch((err: unknown) => {
      if (err instanceof Refusal) {
        if (!res.headersSent) send(res, err.status, { error: err.reason })
        return
      }
      // The caller went away before the request was whole: nobody to answer, and nothing
      // of the relay's to tell (review of #253).
      if (err instanceof Cut) return
      // The relay's own failure: a full disk, a rename refused. The caller is told only
      // that it failed; why is for whoever runs it, with the route as the log writes it
      // and nothing of the request (KV-225). Without this a run of 500s had no cause
      // anywhere.
      say(() => `The relay failed on ${method} ${named}: ${wordsOf(err)}.`)
      if (!res.headersSent) send(res, 500, { error: 'the relay failed' })
    })
  })
  server.headersTimeout = headersTimeoutMs
  server.requestTimeout = REQUEST_TIMEOUT_MS
  server.maxConnections = MAX_CONNECTIONS
  /**
   * On HTTPS, what fails before the handshake completes — plain HTTP to the port, a client
   * it cannot agree a version with, a scanner — never reaches `clientError` (reviews of
   * #219). Logged here as one line, as `clientError` logs its own, and the socket closed.
   */
  if (tls !== undefined) {
    server.on('tlsClientError', (_err: Error, socket: Socket) => {
      // The TLS socket wraps the one `connection` timestamped; Node keeps that as `_parent`.
      const raw = (socket as Socket & { _parent?: Socket })._parent ?? socket
      record({ method: '', route: 'unknown', status: 400, ms: now() - (opened.get(raw) ?? now()) })
      socket.destroy()
    })
  }
  const stopExpiring = expireEvery(store, EXPIRE_EVERY_MS, now, tell, (since) => (retentionSince = since))
  server.on('close', stopExpiring)
  server.on('connection', (socket) => opened.set(socket, now()))
  /**
   * What Node answers before a request reaches `route` — a request cut by the timeouts
   * above (408), headers too large (431), or one it could not parse (400) — written as
   * Node would, and logged
   * (review of #218). Without this, the slow requests the timeouts are there to cut would
   * leave no trace, and a flood of them would read as an idle relay.
   */
  server.on('clientError', (err: NodeJS.ErrnoException, socket) => {
    if (err.code === 'ECONNRESET' || !socket.writable) {
      socket.destroy()
      return
    }
    const status =
      err.code === 'ERR_HTTP_REQUEST_TIMEOUT'
        ? 408
        : err.code === 'HPE_HEADER_OVERFLOW'
          ? 431
          : 400
    const head = `HTTP/1.1 ${status} ${STATUS_CODES[status]}`
    socket.end(`${head}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
    record({ method: '', route: 'unknown', status, ms: now() - (opened.get(socket) ?? now()) })
  })
  return server
}
