/**
 * How the check-in device, its viewers and the household's relay talk (KV-39).
 *
 * The relay is KV-33's: it stores and forwards sealed envelopes it cannot read, and keeps
 * when each viewer fetched, for the access history the person sees (KV-31). It never
 * scores, opens or composes anything, so nothing here knows what an envelope holds —
 * `sealed` is opaque bytes, sealed to one viewer by the check-in device (#41) and opened
 * only on that viewer's device (#42).
 *
 * Here, rather than in `relay/`, because three apps speak it: the desktop app sends, the
 * caregiver client fetches, the relay sits between. One definition, so the three cannot
 * drift apart.
 *
 * **No cryptography in this file.** Requests are signed with each device's Ed25519 key,
 * but the signing and the checking are done by whoever holds a crypto library — the
 * devices with libsodium, the relay with `node:crypto` (KV-231) — over the bytes
 * `requestBytes` gives. That keeps `@kinvue/core` free of dependencies. What an envelope
 * signs is in `envelope.ts`, what a pairing commits to and its code in `pairing.ts`, what a
 * recovery card signs in `card.ts`, and the vectors every app checks itself against in
 * `vectors.ts`.
 */

import type { CardProof, VoidCard } from './card'

export const MINUTE_MS = 60 * 1000
const DAY_MS = 24 * 60 * MINUTE_MS

/** Named in what every request signs, so a signature for anything else cannot pass. */
export const PROTOCOL = 'kinvue-relay/1'

/**
 * How far a request's time may be from the relay's clock, either way. A signed request
 * replayed later than this is refused on its time alone; inside it, on its nonce.
 */
export const REQUEST_WINDOW_MS = 5 * MINUTE_MS

/**
 * How long a sealed envelope waits for its viewer, at most (KV-33). An envelope not
 * fetched by then is dropped: the check-in device is the outbox, not the relay, and seals
 * it again when that viewer asks from their last stream number (#41).
 */
export const ENVELOPE_RETENTION_MS = 14 * DAY_MS

/** How long the relay keeps when each viewer fetched: #31's access-history window. */
export const DELIVERY_RETENTION_MS = 30 * DAY_MS

/**
 * The headers a signed request carries. Lower case, as Node reads them.
 *
 * `bodyHash` is the SHA-256 of the body's bytes, in hex — the same value the signature is
 * over (`requestBytes`), sent beside it so the relay can check the signature before it
 * reads a byte of the body (KV-226, review of #256). A request without one is unsigned. A
 * body that does not hash to it is refused as a bad signature, once read.
 */
export const HEADERS = {
  key: 'kinvue-key',
  at: 'kinvue-at',
  nonce: 'kinvue-nonce',
  signature: 'kinvue-signature',
  bodyHash: 'kinvue-body-sha256',
} as const

/** A body's SHA-256, in hex, as `HEADERS.bodyHash` carries it. */
export const isBodyHash = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)

export const ROUTES = {
  /** POST by the check-in device: envelopes into viewers' mailboxes. GET by a viewer. */
  envelopes: '/v1/envelopes',
  /** POST by a viewer: everything up to a stream number may go. */
  ack: '/v1/ack',
  /**
   * GET by a viewer: that they are one. An ended one is told `ENDED`, as on any route, and a
   * key nobody enrolled is refused. Hands nothing over, so it is not in the times each
   * viewer fetched (KV-311): a phone asks it before its caregiver has compared the code.
   */
  standing: '/v1/standing',
  /** GET by the check-in device: when each viewer fetched. */
  deliveries: '/v1/deliveries',
  /**
   * DELETE by the check-in device, followed by the viewer's key: sharing ends. With
   * `?ending=`, the device's signature over `endingBytes`, for the viewer's phone to check
   * (KV-317). In the query and not a body, which a proxy may drop from a DELETE. The share
   * ends without one too, or with one that does not hold, which is answered 422.
   *
   * POST by the check-in device, followed by the same: a viewer it approved is held here again
   * (`PutBack`), once the relay was restored from a backup that did not know them, or that
   * knew less of what they had acknowledged (KV-351).
   */
  viewers: '/v1/viewers/',
  /** POST by the check-in device, once, with the household's one-time token (KV-39). */
  enrol: '/v1/enrol',
  /**
   * POST by the check-in device: a pairing opens. Followed by its id: GET (who joined) and
   * DELETE (closed) by the device; then, in this order (KV-276): `/viewer` POST by the
   * viewer joining, with their commitment; `/device` POST by the device, its value;
   * `/reveal` POST by the viewer, their value; `/confirm` POST by the device, once the
   * code matched on both screens.
   */
  pairings: '/v1/pairings',
  /**
   * The recovery card (`card.ts`, KV-332). POST by the check-in device: a card made, in the
   * place of the one it names. GET by the device or the card: who has access, and whether one is in
   * use. DELETE by the device: one it made void is gone, in use or not, from a relay restored from
   * a backup that still has it (KV-352); 409 when the one there is another. Named as below.
   */
  card: '/v1/card',
  /**
   * POST by the card: every share ends in `CARD_WAIT_MS`. DELETE by the check-in device: it
   * does not, and that card is good for nothing more; 409 when none is in use, or another than
   * the one named. `?card=` is its key and `?signature=` the device's that it is void (KV-336),
   * for each viewer's phone to check.
   */
  cardUse: '/v1/card/use',
} as const

/**
 * **How anyone gets in: no open sign-up** (KV-35).
 *
 * - **The check-in device** redeems a one-time token that the household — the relay's
 *   operator — makes on the relay itself. Anyone who can make one has the relay's shell,
 *   and so has everything else already. Once a device is enrolled, no token enrols
 *   another until a recovery card has ended every share (KV-332).
 * - **A viewer** is enrolled only by a pairing the check-in device opened, joined by the
 *   viewer and then confirmed at the device (KV-31). The relay passes the keys between
 *   them; the code both screens show is derived from all four on the devices (#40), so a
 *   relay that swapped a key is caught there, not here.
 *
 * **The pairing commits before it reveals** (KV-276), so a short code is safe. The viewer
 * joins with a commitment to its keys and a random value of its own; the device adds its
 * random value only after it has that commitment; the viewer reveals its value only after
 * it has the device's. The code is derived from all four keys and both values
 * (`pairing.ts`). A relay in the middle must fix the keys and values it hands each side
 * before it learns the other side's value, so it gets one guess at the code's odds per
 * pairing. Another guess costs another pairing the household opens: a pairing takes one
 * viewer, and only the device opens one. A miss need not show as two codes that differ —
 * the relay learns it from the reveal first, and can stall the pairing instead — so a
 * pairing that stalls once the viewer could show its code is closed and said so, as a
 * mismatch is, and never reopened by itself (review of #279; ARCHITECTURE.md, KV-276).
 *
 * What that rests on is each device keeping what it was given before it gave its own:
 * the device checks the reveal against the commitment it held *before* it sent its value,
 * not one the relay hands it later, and derives the code from its own value as it kept it;
 * the viewer derives the code from the device value it was given *before* it revealed.
 * The relay checks the order too, but as the honest path's hygiene: a relay in the middle
 * is the party the order is against.
 *
 * The routes a key not yet enrolled may use are these: enrolment, and a viewer's join and
 * reveal. Each is signed by that key, which proves it is held, and each is one-shot — a
 * token redeems once, a pairing takes one viewer and opens its commitment once — so
 * replaying one does nothing more.
 */

/** How long a household's one-time enrolment token can be redeemed. */
export const ENROL_TOKEN_TTL_MS = 15 * MINUTE_MS

/** How long a pairing stays open: long enough to compare a code over the phone. */
export const PAIRING_TTL_MS = 10 * MINUTE_MS

/** POST /v1/enrol, signed by the device's signing key. */
export interface Enrol {
  token: string
  /** The device's X25519 key, which viewers' pairing code is derived from too. */
  receiveKey: string
}

/** The two public keys a device or a viewer is known by. */
export interface Keys {
  key: string
  receiveKey: string
}

/** POST /v1/pairings: the pairing the device shows, and until when. */
export interface Opened {
  pairing: string
  expiresAt: number
}

/**
 * POST /v1/pairings/:id/viewer, signed by the joining viewer's signing key. Asked again with
 * the same two keys and the same commitment, it is answered again, so a viewer whose
 * answer was lost can ask, and a viewer waiting for the device's value asks this way until
 * it is there; 409 means someone else joined (review of #270), or these keys joined with
 * another commitment. A 404 "that pairing has closed" means it ended — closed, replaced,
 * confirmed or expired — in the last `PAIRING_TTL_MS`, and is not counted, so a viewer
 * polling when the household closes it is not locked out (review of #279). Any other 404
 * counts against the address as a guess does, so a client never retries one by itself
 * (ARCHITECTURE.md, T18).
 */
export interface Join {
  receiveKey: string
  /**
   * The SHA-256, in hex, of `commitmentInput` (`pairing.ts`): the viewer's keys and the
   * random value it reveals only once the device has added its own (KV-276).
   */
  commitment: string
}

/** What the joining viewer is given: the device's keys, and its value once it has added one. */
export interface Joined {
  device: Keys
  /**
   * The device's random value, or null until it has added it. The viewer reveals its own
   * only once this is here, and derives the code from this one, as it was given.
   */
  deviceValue: string | null
}

/**
 * POST /v1/pairings/:id/device, signed by the check-in device: its random value, once
 * someone has joined, so it is chosen after their commitment is fixed. Sent again with the
 * same value, it is taken again; another value is refused (409).
 */
export interface DeviceValue {
  value: string
}

/**
 * POST /v1/pairings/:id/reveal, signed by the viewer who joined: the value their
 * commitment was over. Refused (409) before the device has added its value, and refused
 * (422) when it does not open the commitment. Sent again with the same value, it is taken
 * again. An unknown pairing counts against the address, and one that has closed does
 * not, as at the join (T18).
 */
export interface Reveal {
  value: string
}

/** Who joined a pairing, as the device sees it: their keys, commitment and revealed value. */
export interface JoinedViewer extends Keys {
  commitment: string
  /** Their value, once they have revealed it; null until then. */
  value: string | null
}

/**
 * GET /v1/pairings/:id: who has joined, for the device's half of the code. Not the
 * device's own value: the device derives the code from the copy it kept, never one the
 * relay hands back, which a relay in the middle could choose after seeing both reveals
 * (review of #279). A device that lost its copy closes the pairing.
 */
export interface Pairing extends Opened {
  viewer: JoinedViewer | null
}

/** What a request signs. `bodyHash` is the SHA-256 of the body's bytes, in hex. */
export interface SignedRequest {
  method: string
  path: string
  at: number
  nonce: string
  bodyHash: string
}

/**
 * The bytes a request is signed over: one field per line, the protocol first. The path
 * is as sent, query included. Every field is in it, so a signature cannot be moved to
 * another route, another body, or another time.
 */
export const requestBytes = (request: SignedRequest): string =>
  [
    PROTOCOL,
    request.method.toUpperCase(),
    request.path,
    String(request.at),
    request.nonce,
    request.bodyHash,
  ].join('\n')

/** One envelope, sealed to one viewer, at its place in that viewer's stream (KV-33). */
export interface Envelope {
  /** The viewer's signing key: their identity here. */
  viewer: string
  /** Its number in that viewer's stream, from 1. Signed inside the envelope too. */
  stream: number
  /** The sealed box, base64url. Opaque to the relay. */
  sealed: string
}

/**
 * **Where a viewer's stream stands, and who says so** (review of #216). Three rules, each
 * needed by the others:
 *
 * - **The relay is the authority on what a viewer acknowledged** (`ackedThrough`), and
 *   says it in `Deliveries`. The device resumes from there — after a reinstall, an older
 *   backup, or envelopes expiring in the relay — rather than from what it believes it sent.
 * - **An acknowledgement is contiguous.** `through` means the viewer holds every stream up
 *   to it, so an ack past a stream the relay never held for them is refused: acknowledged
 *   anyway, that stream could never be delivered, and neither side would know.
 * - **The device may send any stream again until it is acknowledged.** A stream still
 *   waiting is replaced by the new bytes — resealing gives different bytes every time, and
 *   it is the same sender correcting its own undelivered mail. A stream already
 *   acknowledged is not taken again, and the answer counts it as such (`acknowledged`),
 *   apart from what was added.
 */

/** POST /v1/envelopes. */
export interface PostEnvelopes {
  envelopes: Envelope[]
}

/** What a POST /v1/envelopes did with each envelope it was sent. */
export interface Posted {
  /** New in a mailbox. */
  added: number
  /** Took the place of different bytes at a stream still waiting: a reseal. */
  replaced: number
  /** Already there, byte for byte: a resend. */
  held: number
  /** At or below the viewer's acknowledged stream: not taken, since they hold it. */
  acknowledged: number
}

/** An envelope waiting for its viewer, as they fetch it. */
export interface Waiting {
  stream: number
  sealed: string
  postedAt: number
}

/** GET /v1/envelopes: what waits for the viewer asking, lowest stream first. */
export interface Mailbox {
  envelopes: Waiting[]
  /** While a recovery card is in use: that every share ends when its wait is over (KV-332). */
  card?: CardProof
  /** The cards the check-in device replaced or cancelled, with its signature for each (KV-336). */
  voidCards?: VoidCard[]
}

/** POST /v1/ack: the viewer holds everything up to and including `through`. */
export interface Ack {
  through: number
}

/**
 * POST /v1/viewers/:viewer: the viewer's receiving key, and the last stream the relay told the
 * check-in device they had acknowledged, or 0. The relay takes it as theirs only forward.
 */
export interface PutBack {
  receiveKey: string
  ackedThrough: number
}

/** One viewer, as GET /v1/deliveries gives them to the check-in device. */
export interface ViewerStanding {
  viewer: string
  /**
   * When the relay handed them envelopes it had not handed them before, inside the
   * access-history window, oldest first: at most `MAX_DELIVERIES_KEPT_PER_VIEWER`, and
   * with exactly that many, older ones may have been dropped.
   */
  fetchedAt: number[]
  /** Every stream up to this one is acknowledged; 0 before the first. */
  ackedThrough: number
  /** The highest stream waiting for them, or null when nothing is. */
  highestWaiting: number | null
}

/** GET /v1/deliveries: each viewer's deliveries, and where their stream stands. */
export interface Deliveries {
  viewers: ViewerStanding[]
  /** What is wrong at the relay (KV-361). Absent when nothing is, and from a relay before this. */
  troubles?: RelayTrouble[]
}

/**
 * Something wrong at the relay that whoever runs it has to put right (KV-361), told to the
 * check-in device and to nobody else. Times are the relay's, in milliseconds. A device leaves out
 * a kind it does not know.
 */
export type RelayTrouble =
  /** No backup for days: `last` is when the newest was made, or null for none on that machine. */
  | { kind: 'backup'; last: number | null }
  /** Its file cannot be written, so it takes nothing new. */
  | { kind: 'saving'; since: number }
  /** What is past its time is still kept. */
  | { kind: 'retention'; since: number }

/** A time in milliseconds that a date can be made of. */
export const isTime = (at: unknown): at is number =>
  typeof at === 'number' && !Number.isNaN(new Date(at).getTime())

/**
 * `value` as the troubles it holds, each on its own: one out of shape, or not known, is left out,
 * and so is another of a kind that is there.
 */
export function troublesIn(value: unknown): RelayTrouble[] {
  if (!Array.isArray(value)) return []
  const troubles = (value as unknown[]).flatMap((t): RelayTrouble[] => {
    if (!isObject(t)) return []
    const { kind, last, since } = t
    if (kind === 'backup' && (last === null || isTime(last))) return [{ kind, last }]
    if ((kind === 'saving' || kind === 'retention') && isTime(since)) return [{ kind, since }]
    return []
  })
  return troubles.filter((t, i) => troubles.findIndex((other) => other.kind === t.kind) === i)
}

/**
 * What a viewer whose sharing has ended is told, and all they are told: no date, no
 * reason, nothing to react to (KV-31).
 */
export const ENDED = { status: 'ended' } as const
/**
 * `ENDED` as it is sent: with the check-in device's signature that it ended, where the relay
 * was given one (KV-317), or what a recovery card signed (KV-332). With neither it is the
 * relay's word alone, and no phone deletes on it.
 */
export type Ended = typeof ENDED & { ending?: string; card?: CardProof }

/** GET /v1/standing's answer to a viewer, sent with what there is of recovery cards (`StandingSent`). */
export const STANDING = { status: 'viewer' } as const

/**
 * `STANDING` as it is sent: with what a mailbox says of recovery cards, the one in use (KV-344)
 * and the void ones, for a phone whose check-ins do not open, which asks this and fetches
 * nothing (review of #339).
 */
export type StandingSent = typeof STANDING & Pick<Mailbox, 'card' | 'voidCards'>

/** How the relay refuses a request: a status, and this body. */
export interface Refused {
  error: string
}

/**
 * The refusals a client acts on by their words, not only their status (KV-282): one
 * status covers several, and only the words tell a token nobody holds from a clock that
 * has drifted. Here, so the relay saying them and a device reading them cannot drift apart.
 */
export const REFUSED = {
  /** 401 at enrolment: no such token, now — mistyped, expired, or used already. */
  token: 'not a token here',
  /** 409 at enrolment: a check-in device is enrolled already, and a relay takes one. */
  deviceEnrolled: 'a check-in device is enrolled',
  /** 409: the key is a device's or a viewer's here already. */
  keyInUse: 'that key is in use here',
  /** 401: a key the relay does not know, at a route for one it does. */
  notEnrolled: 'not enrolled',
  /** 401: the request's time is more than `REQUEST_WINDOW_MS` from the relay's clock. */
  clock: 'outside the time window',
  /** 409 at a join: someone else joined that pairing first (T18). */
  joinedAlready: 'someone joined it already',
  /** 404 at a pairing that ended in the last `PAIRING_TTL_MS`: not counted as a guess. */
  pairingClosed: 'that pairing has closed',
  /** 422 at a removal: the share has ended, and its `?ending=` was not kept (KV-317). */
  ending: 'ended, but the ending is not signed by this device',
  /** 409 at a pairing, or making a card: one is in use, and is cancelled first (KV-332). */
  cardInUse: 'a recovery card is in use',
  /** 409 at making a card: the one it says it replaces is not the one there (review of #333). */
  cardChanged: 'another recovery card is there than the one this replaces',
  /** 409 at a pairing: there are `MAX_VIEWERS` already, all that a recovery card can end. */
  full: 'nobody more can be let in',
  /** 422 at making a card: this device did not sign for it. */
  vouch: 'the card is not signed by this device',
  /** 422 at making a card, or cancelling one: nor that the one it names is void (KV-336). */
  voidCard: 'that the card is void is not signed by this device',
  /** 422 at a card's use: an ending in it is not the card's. */
  cardEnding: 'an ending is not signed by this card',
  /** 409 at a card's use: it did not sign for everyone who has access. Asked again, it can. */
  cardMissed: 'someone has access that the card did not sign for',
  /** 422 at a card's use: that it was used is not signed by the card (review of #339). */
  cardUse: 'the use is not signed by this card',
  /** 409 at cancelling a card's use: another is in use than the one named (KV-336). */
  cardOther: 'another recovery card is in use than the one named',
  /** 409 at cancelling a card's use: none is in use. A cancel sent again is told so too. */
  cardNotUsed: 'no recovery card is in use',
  /** 410 anywhere, to the check-in device whose shares a recovery card ended (review of #333). */
  retired: 'a recovery card ended every share here',
} as const

/**
 * **The limits on a post, stated in terms of each other** (review of #216), so a sender
 * that keeps to the first two can never be refused by the third.
 *
 * A sealed record is a few KB, the pain note included; 64K characters is far past any.
 * Six weeks offline is 42 days of one person's check-ins for one viewer, so 64 envelopes
 * a post sends it in one; a device with more to send sends more posts. The body allows
 * the largest such post, with room for each envelope's JSON around its bytes.
 */
export const MAX_SEALED_CHARS = 64 * 1024

/** The most envelopes in one POST /v1/envelopes. */
export const MAX_ENVELOPES_PER_POST = 64

/**
 * The most envelopes waiting for one viewer. Fourteen days' retention of a few check-ins a
 * day, for each person a viewer follows, is a few dozen to a hundred or so; this is room
 * for that, and a ceiling on what one mailbox can make the relay hold (KV-39).
 */
export const MAX_WAITING_PER_VIEWER = 256
// What that ceiling costs, in bytes (reviews of #218): with `MAX_SEALED_CHARS` it lets at
// most 16 MiB of sealed base64url wait for one viewer. The relay keeps its whole state in
// one file, cloned and rewritten on each change, so this is also the worst a change has to
// carry for each viewer. At the expected size — a few dozen envelopes of a few KB — that is
// a few hundred KB; the ceiling is what keeps the rest from becoming the relay's problem.

/**
 * The most delivery times the relay keeps for one viewer; the newest are the ones kept
 * (KV-224).
 *
 * **A delivery is recorded when it hands the viewer bytes they have not been handed
 * before**, and only then. A viewer's app that fetches and never acknowledges — a bug, a
 * crash between the two, or a viewer who means to — is handed the same envelopes each
 * time, and that is one delivery, recorded once: KV-31's history is of what the relay
 * delivered, and the same envelopes fetched a thousand times are not a thousand looks.
 * So a viewer cannot grow this list by polling; only envelopes posted do, and those are
 * the check-in device's to send.
 *
 * "Not handed before" is kept for each envelope, not as a stream number reached: a
 * reseal is different bytes at a stream already given, a post can fill a stream below
 * one already given, and an envelope that expired and is sealed again is new to the
 * relay. Each is recorded when it is fetched (review of #250). The relay cannot open a
 * box, so it cannot know a reseal says what the last one did; handed over, it counts.
 *
 * The ceiling is for the device's side. A few check-ins a day for each person a viewer
 * follows is a hundred or so deliveries in the 30-day window; this is room for that, the
 * same room a mailbox has. Past it the oldest go first, so the history reaches back less
 * far and never loses the latest. **Nothing tells the device a list was cut**: one
 * holding exactly this many may have been, and whoever shows it says so (#40).
 */
export const MAX_DELIVERIES_KEPT_PER_VIEWER = 256


/** What one envelope's JSON adds around its sealed bytes: its key, stream and quoting. */
const ENVELOPE_JSON_CHARS = 128

/**
 * The largest body the relay reads: the largest post the two limits above allow. Only for
 * the check-in device's `POST /v1/envelopes`; every other body is held to
 * `MAX_SMALL_BODY_BYTES`.
 */
export const MAX_BODY_BYTES = MAX_ENVELOPES_PER_POST * (MAX_SEALED_CHARS + ENVELOPE_JSON_CHARS) + 64

/**
 * The largest body the relay reads anywhere but the check-in device's post of envelopes
 * (KV-226). Every other body is a token, a key or a stream number — under 200 bytes — and
 * most routes take none. A body is read only once its signature has checked out, so this
 * bounds what a key the relay knows can make it read on a route that needs little.
 */
export const MAX_SMALL_BODY_BYTES = 4 * 1024

/**
 * How long the relay gives one request to arrive, whole. A minute: every connection that
 * gets its headers in may hold the relay this long, and the routes strangers can reach are
 * among them, so this is kept short (second review of #218).
 */
export const REQUEST_TIMEOUT_MS = 60 * 1000

/**
 * How long a client waits for the relay's answer: strictly longer than
 * `REQUEST_TIMEOUT_MS` (review of #284). The relay gives a request that long to arrive,
 * then works on it and answers, so a client that gave up at the same minute would abandon
 * requests the relay went on to carry out: an answer lost, which the client has to find
 * out about afterwards. The half minute more is for the relay's work and the answer's way
 * back, both small beside the upload a post on a slow line takes.
 */
export const ANSWER_WAIT_MS = REQUEST_TIMEOUT_MS + 30 * 1000

/**
 * How often, at most, a viewer waiting for the device's value asks its join again (KV-276,
 * review of #285). The device's wait for the reveal is sized by it
 * (`app/main/device-pairing.ts`), so a caregiver client that asked less often would have
 * its honest pairings closed as stalled.
 */
export const JOIN_POLL_MS = 5 * 1000

/** The slowest uplink the protocol plans for, in bits a second: a poor rural upstream. */
export const MIN_UPLINK_BITS_PER_SECOND = 256 * 1000

/**
 * **The largest post a device sends on the slowest uplink**, so it arrives inside the
 * timeout with a quarter of it to spare. The trade was made this way round, not by
 * stretching the timeout until the largest post fit (reviews of #218):
 * `MAX_ENVELOPES_PER_POST` is a ceiling a device may stay under, not a size it must send,
 * and the catch-up after an outage is already a loop of posts. At a few KB an envelope a
 * post of 64 is well inside this; only envelopes near `MAX_SEALED_CHARS` make a device on
 * such a line send fewer at a time.
 */
export const MAX_POST_BYTES_AT_MIN_UPLINK = Math.floor(
  (MIN_UPLINK_BITS_PER_SECOND * REQUEST_TIMEOUT_MS * 0.75) / (8 * 1000),
)

const BASE64URL = /^[A-Za-z0-9_-]+$/

/**
 * The base64url characters whose two low bits are zero: the only ones that can end 32
 * bytes. The 43rd character carries the last four bits of the key and two spare ones.
 */
const KEY_LAST = /[AEIMQUYcgkosw048]$/

/**
 * An Ed25519 or X25519 public key: 32 bytes, base64url without padding, **spelled the one
 * way that encodes them** (review of #216). Every lookup is by this string, so a key that
 * could also be written three other ways would have three other names: a removed viewer
 * coming back under one would be "not enrolled" rather than told sharing ended, and a
 * keypair could be enrolled twice. Checked by the alphabet, not by decoding, so core needs
 * no `Buffer`.
 */
export const isKey = (value: unknown): value is string =>
  typeof value === 'string' && value.length === 43 && BASE64URL.test(value) && KEY_LAST.test(value)

/** A request's nonce: 16 to 64 base64url characters, at least 96 random bits. */
export const isNonce = (value: unknown): value is string =>
  typeof value === 'string' && value.length >= 16 && value.length <= 64 && BASE64URL.test(value)

/** An Ed25519 signature: 64 bytes, base64url without padding. */
export const isSignature = (value: unknown): value is string =>
  typeof value === 'string' && value.length === 86 && BASE64URL.test(value)

/** A sealed envelope's bytes as sent: base64url, not empty, no longer than the limit. */
export const isSealed = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= MAX_SEALED_CHARS &&
  BASE64URL.test(value)

/** A stream number: a whole number from 1. */
export const isStream = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1

/** A plain object, as JSON gives one: not null, and not an array. */
export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** Why `value` is not a POST /v1/envelopes body, or null when it is. */
export function checkPostEnvelopes(value: unknown): string | null {
  if (!isObject(value) || !Array.isArray(value.envelopes)) return 'envelopes: not a list'
  if (value.envelopes.length === 0) return 'envelopes: empty'
  if (value.envelopes.length > MAX_ENVELOPES_PER_POST) {
    return `envelopes: more than ${MAX_ENVELOPES_PER_POST}`
  }
  for (const [i, envelope] of value.envelopes.entries()) {
    const at = `envelopes[${i}]`
    if (!isObject(envelope)) return `${at}: not an object`
    if (!isKey(envelope.viewer)) return `${at}.viewer: not a key`
    if (!isStream(envelope.stream)) return `${at}.stream: not a whole number from 1`
    const { sealed } = envelope
    if (typeof sealed === 'string' && sealed.length > MAX_SEALED_CHARS) {
      return `${at}.sealed: longer than ${MAX_SEALED_CHARS}`
    }
    if (!isSealed(sealed)) return `${at}.sealed: not base64url`
  }
  return null
}

/** A pairing's id: ten characters of Crockford's base32, 50 random bits, easy to read out. */
export const isPairingId = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9A-HJKMNP-TV-Z]{10}$/.test(value)

/** A one-time enrolment token: 16 random bytes, base64url. */
export const isToken = (value: unknown): value is string =>
  typeof value === 'string' && value.length === 22 && BASE64URL.test(value)

/** Why `value` is not a POST /v1/enrol body, or null when it is. */
export function checkEnrol(value: unknown): string | null {
  if (!isObject(value)) return 'enrol: not an object'
  if (!isToken(value.token)) return 'token: not a token'
  if (!isKey(value.receiveKey)) return 'receiveKey: not a key'
  return null
}

/**
 * A pairing's random value (KV-276): 32 random bytes, base64url, the same shape as a key.
 * Chosen fresh for each pairing by each side, and never reused.
 */
export const isPairingValue = (value: unknown): value is string => isKey(value)

/** A pairing commitment: a SHA-256 in lowercase hex. */
export const isCommitment = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)

/** Why `value` is not a POST /v1/pairings/:id/viewer body, or null when it is. */
export function checkJoin(value: unknown): string | null {
  if (!isObject(value)) return 'join: not an object'
  if (!isKey(value.receiveKey)) return 'receiveKey: not a key'
  if (!isCommitment(value.commitment)) return 'commitment: not a SHA-256 in hex'
  return null
}

/**
 * Why `value` is not a POST /v1/pairings/:id/device or /reveal body, or null when it is.
 * The two carry the same thing: one side's value.
 */
export function checkPairingValue(value: unknown): string | null {
  if (!isObject(value)) return 'value: not an object'
  if (!isPairingValue(value.value)) return 'value: not 32 bytes in base64url'
  return null
}

/** Why `value` is not a `PutBack`, or null when it is. */
export function checkPutBack(value: unknown): string | null {
  if (!isObject(value)) return 'viewer: not an object'
  if (!isKey(value.receiveKey)) return 'receiveKey: not 32 bytes in base64url'
  const { ackedThrough } = value
  if (ackedThrough !== 0 && !isStream(ackedThrough)) {
    return 'ackedThrough: not a whole number from 0'
  }
  return null
}

/** Why `value` is not a POST /v1/ack body, or null when it is. */
export function checkAck(value: unknown): string | null {
  if (!isObject(value)) return 'ack: not an object'
  if (!isStream(value.through)) return 'through: not a whole number from 1'
  return null
}
