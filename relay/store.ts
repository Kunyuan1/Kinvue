import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { OWN_USER_ONLY, replaceFile } from '@kinvue/core/session/replace'
import {
  CARD_WAIT_MS,
  MAX_VIEWERS,
  MAX_VOID_CARDS,
  cardEndsAt,
  checkUseCard,
  isCardProof,
  isVoidCard,
  type CardProof,
  type CardStanding,
  type SetCard,
  type UseCard,
  type VoidCard,
} from '@kinvue/core/sync/card'
import { commitmentInput } from '@kinvue/core/sync/pairing'
import {
  DELIVERY_RETENTION_MS,
  ENROL_TOKEN_TTL_MS,
  ENVELOPE_RETENTION_MS,
  isKey,
  isObject,
  isSignature,
  MAX_DELIVERIES_KEPT_PER_VIEWER,
  MAX_WAITING_PER_VIEWER,
  isCommitment,
  isPairingId,
  isPairingValue,
  PAIRING_TTL_MS,
  isSealed,
  isStream,
  type Deliveries,
  type Envelope,
  type JoinedViewer,
  type Keys,
  type Opened,
  type Pairing,
  type Posted,
  type Waiting,
} from '@kinvue/core/sync/protocol'

/**
 * What the household's relay holds, in one JSON file (KV-39).
 *
 * Only what KV-33 says it may: the keys of the check-in device and of each viewer it
 * enrolled, sealed envelopes waiting for their viewer, and when each viewer fetched. No
 * names, no readings, nothing it could open. And the keys of viewers whose sharing ended,
 * with when, so a viewer coming back after any gap is told it ended rather than that it is
 * unknown — told is what makes their app delete its copy (KV-31). While someone is being
 * let in, briefly: an enrolment token's hash and an open pairing's keys (KV-39), each gone
 * at its expiry, and an ended pairing's id for `PAIRING_TTL_MS` after (review of #279).
 *
 * **Retention is enforced here, and is the operator's policy, not a control** (KV-33, T3,
 * T4): an envelope older than 14 days and a fetch older than 30 are dropped on every
 * write, and so is a viewer's oldest fetch past `MAX_DELIVERIES_KEPT_PER_VIEWER` of them
 * (KV-224). An operator who wanted more could change this file. What holds against that
 * operator is what the file holds.
 *
 * **Retention runs on this machine's clock.** A clock jumping forward 14 days drops every
 * waiting envelope, and nothing records that it happened (review of #216). Nothing is lost
 * for good — the check-in device is the outbox, and seals again from each viewer's
 * acknowledged stream — but delivery waits for it to notice. Guarding against a clock
 * moving backward would be riskier than the jump, so there is no guard.
 *
 * **Ending a viewer's sharing erases when they fetched**, with their mailbox, at once
 * rather than after the 30 days (review of #216). Deliberate: the access history is for
 * deciding about the people who have access, and once a viewer has none, keeping when they
 * looked is metadata about them the relay no longer needs (T4). The person's own device
 * keeps whatever it already read.
 *
 * One process owns the file. Every change is made to a copy, written (temporary file,
 * then rename, as `core/session/store.ts` does), and only then becomes the state, so a
 * failed write leaves memory and disk agreeing. Changes run one at a time.
 */

/**
 * The file's shape. 6 since KV-336, which keeps the check-in device's signature that a card it
 * replaced or cancelled is void. 5 was KV-332's, which keeps the household's recovery card, its
 * use, and what it signed for each viewer it ended. 4 was KV-317's, which keeps the check-in
 * device's signature that a viewer's sharing ended beside when it did. 3 was KV-276's, whose
 * pairings hold the viewer's commitment and both sides' values; 2 was KV-39's second PR's, which added
 * the device's receiving key, enrolment tokens and pairings; 1 was the first PR's, which no
 * relay ever ran (review of #218). A file of another version is refused by name — a newer one
 * as newer, an older one as older — rather than as malformed, so whoever meets it looks for a
 * version skew and not for corruption.
 *
 * **A 2 is read, and upgraded** (`upgraded`): its pairings were open ones without a
 * commitment, which this relay can no longer finish, so they are dropped and everything
 * else is kept. A pairing open across the upgrade is opened again at the device. There is
 * no upgrade from 1: no such file exists. **So is a 3**: whoever it says ended has no
 * signature for it, and is told so without one. **And a 4**, which has no card, and a 5, whose
 * cards replaced or cancelled before it nobody signed as void.
 */
export const RELAY_FILE_VERSION = 6

/**
 * An envelope as the relay holds it: what the viewer fetches, and whether a fetch has
 * handed these bytes to them yet (KV-224). `given` is the relay's own note and never
 * leaves it. Absent until a fetch hands the envelope over, and taken off again when a
 * reseal puts different bytes at the stream — so it goes where the envelope goes, on an
 * ack and at expiry, and there is no number beside the mailbox to fall out of step with
 * it (review of #250).
 */
type Held = Waiting & { given?: true }

/** What a fetch hands over: the envelope, without the relay's note on it. */
const handedOver = ({ stream, sealed, postedAt }: Held): Waiting => ({ stream, sealed, postedAt })

/** The newest `MAX_DELIVERIES_KEPT_PER_VIEWER` of a viewer's fetch times, oldest first. */
const newestKept = (times: number[]): number[] =>
  times.length > MAX_DELIVERIES_KEPT_PER_VIEWER
    ? times.slice(-MAX_DELIVERIES_KEPT_PER_VIEWER)
    : times

/**
 * The relay's file is its own user's to read and no one else's (KV-226): it holds who is
 * paired with whom and when each viewer fetched, the record T4 calls the most revealing in
 * the system. Its temporary file the same, from before a byte is in it. POSIX only; see
 * `replaceFile`.
 */
export const RELAY_FILE_MODE = OWN_USER_ONLY

interface ViewerEntry {
  /** Their X25519 key, which the check-in device seals to. Kept, never used here. */
  receiveKey: string
  enrolledAt: number
  /** Everything up to this stream number has been acknowledged, and is not taken again. */
  ackedThrough: number
  waiting: Held[]
  /**
   * When a fetch handed them envelopes it had not handed them before, inside #31's
   * window and under `MAX_DELIVERIES_KEPT_PER_VIEWER`. Empty fetches are not kept, and
   * neither is a fetch of what was already given (KV-224).
   */
  fetchedAt: number[]
}

/**
 * An open pairing, at whichever step it has reached (KV-276): opened; joined, with the
 * viewer's commitment; the device's value added; the viewer's value revealed. Each step
 * needs the one before, and `problemWith` holds a file to that.
 */
interface PairingEntry {
  expiresAt: number
  /** Who joined it, with their commitment and, once revealed, their value; null until then. */
  viewer: JoinedViewer | null
  /** The device's value, added once someone has joined; null until then. */
  deviceValue: string | null
}

/** A viewer whose sharing ended. */
interface EndedEntry {
  at: number
  /**
   * The check-in device's signature that it did (KV-317), which their phone checks before it
   * deletes anything. Null when the device gave none: ended before there were any.
   */
  ending: string | null
  /** What a recovery card signed, for one it ended (KV-332); null for any other. */
  card: CardProof | null
}

/** The household's recovery card (KV-332): the relay holds its public key, and no code. */
interface CardEntry {
  key: string
  /** The check-in device's signature over it, handed on with whatever the card signs. */
  vouch: string
  /**
   * Its use, or null. Set, every share ends at `cardEndsAt(at)` (`endByCard`), and it stays
   * after, so whoever asks with the card is told that it did. `endings` has the card's
   * signature for every viewer there is, and nobody can be let in meanwhile. `signature` is null
   * for one used before a card signed that it was (KV-336).
   */
  use: (Omit<UseCard, 'signature'> & { signature: string | null }) | null
}

interface RelayState {
  version: typeof RELAY_FILE_VERSION
  /** The check-in device's signing key, once enrolled. */
  device: string | null
  /** Its X25519 key, given to a viewer joining a pairing, for their half of the code. */
  deviceReceiveKey: string | null
  viewers: Record<string, ViewerEntry>
  /** The recovery card, or null: none made yet, or it was cancelled. */
  card: CardEntry | null
  /**
   * The cards a check-in device replaced or cancelled, newest last and at most `MAX_VOID_CARDS`
   * of each device's, with its signature for each, which its viewers' phones check (KV-336).
   * Written in the change that makes each void, so a device lost right after has still told the
   * phones. Kept when a device enrols, for one that comes back (review of #339).
   */
  voidCards: (VoidCard & { device: string })[]
  /**
   * The check-in devices a recovery card ended the shares of, by key: each told so whenever it
   * asks, another enrolled since or not, unless it is enrolled again itself. Kept for good, as
   * `ended` is, and grown only by a card's 72 hours and then a token from this console.
   */
  retired: string[]
  /** Viewers whose sharing ended, by key. */
  ended: Record<string, EndedEntry>
  /**
   * Enrolment tokens not yet redeemed, by the SHA-256 of the token, with when each
   * expires. The token itself is never written: whoever reads this file cannot redeem one.
   */
  tokens: Record<string, number>
  /** Open pairings, by id. One at a time: opening another closes the last. */
  pairings: Record<string, PairingEntry>
  /**
   * Pairings that ended — closed, replaced, confirmed or expired — by id, with until when
   * each is remembered: `PAIRING_TTL_MS` after it ended (review of #279). Only the id, no
   * keys. A viewer still polling its join, or asking its reveal again, is told the pairing
   * closed rather than that it never existed, and is not counted as a guess for it.
   */
  closedPairings: Record<string, number>
}

export type Role = 'device' | 'viewer' | 'ended' | 'card' | 'retired'

export type PostResult =
  | ({ kind: 'posted' } & Posted)
  /** An envelope for a key that is not an enrolled viewer: nothing was written. */
  | { kind: 'unknown-viewer'; viewer: string }
  /** A viewer's mailbox would hold more than `MAX_WAITING_PER_VIEWER`: nothing was written. */
  | { kind: 'full'; viewer: string }

export type AckResult =
  | { kind: 'acked' }
  /** A stream inside the ack was never held for them: nothing was written (review of #216). */
  | { kind: 'gap'; missing: number }

export type RedeemResult = 'enrolled' | 'invalid' | 'device-exists' | 'key-in-use'

export type JoinResult =
  | { kind: 'joined'; device: Keys; deviceValue: string | null }
  /** No such pairing, or it expired. */
  | { kind: 'unknown' }
  /** It ended in the last `PAIRING_TTL_MS`: not a guess at an id (review of #279). */
  | { kind: 'closed' }
  /** Someone joined it already: one pairing, one viewer. */
  | { kind: 'taken' }
  /** These keys joined it already, with another commitment: one pairing, one commitment. */
  | { kind: 'recommitted' }
  /** The key is the device's, or already a viewer's. */
  | { kind: 'key-in-use' }

/**
 * The device's value added, or why not: no such pairing, nobody has joined to commit
 * first, or it added another value already.
 */
export type DeviceValueResult = 'added' | 'unknown' | 'nobody-joined' | 'set-already'

/**
 * The viewer's value revealed, or why not: no such pairing; it ended; nobody has joined it; someone
 * else joined it; the device has not added its value yet; or the value does not open the
 * commitment. Nobody and someone else are kept apart (review of #279): the second is what
 * the caregiver app reads as "do not confirm", and a reveal after a join that never arrived
 * is the first.
 */
export type RevealResult =
  | 'revealed'
  | 'unknown'
  | 'closed'
  | 'nobody-joined'
  | 'not-joined'
  | 'too-early'
  | 'mismatch'

/** `key-in-use`: their sharing ended, or one of the keys is held for another. */
export type PutBackResult = 'held' | 'key-in-use'

export type ConfirmResult = 'enrolled' | 'unknown' | 'not-revealed' | 'key-in-use'

/** `not-device`: whoever vouched for it is not the check-in device by its turn (review of #333). */
/** `changed`: the card it was to take the place of is not the one there. */
export type SetCardResult = 'set' | 'in-use' | 'changed' | 'key-in-use' | 'not-device'

/** `not-used`: none is in use. `not-device`: as at `setCard`, its shares ended by then, say. */
export type CancelCardResult = 'cancelled' | 'not-used' | 'changed' | 'not-device'

/** `changed`: the card there is another, which stays. */
export type DropCardResult = 'dropped' | 'not-device' | 'changed'
/** `not-card`: another is in its place by its turn, or none (review of #333). */
export type UseCardResult = 'used' | 'missed' | 'not-card'

export interface RelayStore {
  /**
   * Ends every share if a recovery card's wait is over (KV-332), and otherwise costs a look.
   * The server asks before it asks who anyone is, so nobody has access a moment longer than
   * they were told; `expire` does the same for a relay nobody asks anything of.
   */
  endDue(at: number): Promise<void>
  /** What `key` is here, or null when it is nothing. */
  roleOf(key: string): Promise<Role | null>
  /** Envelopes into their viewers' mailboxes, all of them or none. */
  post(envelopes: Envelope[], at: number): Promise<PostResult>
  /**
   * What waits for `viewer`. Recorded as a delivery when any of it is bytes this viewer
   * has not been handed before; the same envelopes fetched again are handed over and
   * recorded once (KV-224).
   */
  fetch(viewer: string, at: number): Promise<Waiting[]>
  /** `viewer` holds every stream up to `through`; those go. Refused over a gap. */
  ack(viewer: string, through: number, at: number): Promise<AckResult>
  /**
   * When each enrolled viewer was handed something new, inside the window and at most
   * `MAX_DELIVERIES_KEPT_PER_VIEWER` times, and where their stream stands.
   */
  deliveries(at: number): Promise<Deliveries>
  /**
   * Sharing with `viewer` ends: their mailbox and enrolment go together. False if unknown.
   * `ending` is the device's signature that it did, checked by whoever calls this; given for
   * one ended already without one, it is kept, and one already kept is not replaced.
   */
  revoke(viewer: string, at: number, ending?: string | null): Promise<boolean>
  /**
   * A viewer the check-in device approved, held here with everything up to `ackedThrough`
   * acknowledged (KV-351): this file may be a backup from before they were, or from before
   * they had that much. Only ever forward, and never someone whose sharing ended here: a
   * device that has itself forgotten that it removed them does not bring them back. One not
   * held is let in, so it throws when nobody may be (`mayLetIn`).
   */
  putBack(keys: Keys, ackedThrough: number, at: number): Promise<PutBackResult>
  /** The device's signature that `viewer`'s sharing ended, or null: none held, or not ended. */
  endingOf(viewer: string): Promise<string | null>
  /**
   * Drops what retention says has gone, and writes if anything did. The server runs it every
   * `EXPIRE_EVERY_MS` (`relay/server.ts`): reads write nothing, so without it a quiet relay
   * would keep what retention promises to drop.
   */
  expire(at: number): Promise<void>
  /**
   * Since when this file could not be written, or null when it can be (KV-361). After a write that
   * failed, what is held is written again here to see: the next change could be a day away. Once a
   * minute at most, however often it is asked: the whole file, to a disk that is failing (review
   * of #362).
   */
  savingSince(at: number): Promise<number | null>
  /** When the first of the viewers here now was enrolled, or null with none. */
  firstViewerAt(): Promise<number | null>
  /** The check-in device's keys, written directly: what `redeem` does, for tests. */
  enrolDevice(key: string, receiveKey: string, at: number): Promise<void>
  /** A viewer, written directly: what `confirm` does, for tests. */
  enrolViewer(key: string, receiveKey: string, at: number): Promise<void>
  /** A one-time enrolment token, for the household to give the check-in device; the only one. */
  issueToken(at: number): Promise<string>
  /** The check-in device enrolled by a token, once; asking again with its keys, answered again. */
  redeem(token: string, keys: Keys, at: number): Promise<RedeemResult>
  /** The card `device` vouched for, checked by whoever calls this, in place of the one it names. */
  setCard(device: string, card: SetCard, at: number): Promise<SetCardResult>
  /** Who has access, and the card's use, as the device and the card are told. */
  cardStanding(at: number): Promise<CardStanding>
  /**
   * The card with this `key` used: every share ends in `CARD_WAIT_MS`, and any open pairing
   * now. `missed` when a viewer has no ending in it, and nothing is written; used already, it
   * stands as it was. The signatures are checked by whoever calls this, against `key`.
   */
  useCard(key: string, use: UseCard, at: number): Promise<UseCardResult>
  /**
   * The use of `card` cancelled by `device`, and the card with it: whoever has it could use it
   * again. Its signature that it is void is checked by whoever calls this, and kept for the
   * phones (KV-336). Said when none was in use, or another, so nobody is told a use was
   * cancelled that is yet to come; and when the 72 hours ended first, so nobody is told their
   * shares go on (review of #333).
   */
  cancelCard(device: string, card: VoidCard, at: number): Promise<CancelCardResult>
  /**
   * `card` gone from the relay, in use or not, for the `device` that made it void before this
   * relay was restored from a backup that has it still (KV-352). Gone already is as good.
   */
  dropCard(device: string, card: VoidCard, at: number): Promise<DropCardResult>
  /** The cards the check-in device enrolled now has signed as void, for a viewer's phone. */
  voidCards(): Promise<VoidCard[]>
  /** What a card signed for `viewer`: while it is in use, and once it has ended them. */
  cardProofOf(viewer: string): Promise<CardProof | null>
  /** A pairing opened by the device, closing any other. Throws when nobody may be (`mayLetIn`). */
  openPairing(at: number): Promise<Opened>
  /** A viewer joining an open pairing with their keys and their commitment. */
  join(pairing: string, keys: Keys, commitment: string, at: number): Promise<JoinResult>
  /** The device's value, once someone has joined. */
  addDeviceValue(id: string, value: string, at: number): Promise<DeviceValueResult>
  /** The joined viewer's value, once the device has added its own, if it opens the commitment. */
  reveal(id: string, viewer: string, value: string, at: number): Promise<RevealResult>
  /** An open pairing, as the device sees it, or null. */
  pairing(id: string, at: number): Promise<Pairing | null>
  /** The pairing's viewer enrolled, and the pairing closed, once they have revealed. */
  confirm(id: string, at: number): Promise<ConfirmResult>
  /** The pairing closed, nobody enrolled. False when there was none. */
  closePairing(id: string, at: number): Promise<boolean>
}

/** The relay file was written by a newer relay. Refused whole, as the history is (KV-13). */
export class NewerRelayFileError extends Error {
  constructor(readonly version: unknown) {
    super(`The relay file is version ${String(version)}, newer than this relay reads.`)
  }
}

/**
 * A token was asked for with a check-in device already enrolled. No token can enrol
 * another until a recovery card has ended every share, and the device's enrolment with it
 * (KV-332).
 */
export class DeviceEnrolledError extends Error {
  constructor() {
    super(
      'A check-in device is already enrolled on this relay, and a token cannot enrol ' +
        'another. One can be enrolled in its place once the recovery card has been used ' +
        `and its ${String(CARD_WAIT_MS / (60 * 60 * 1000))} hours are over.`,
    )
  }
}

/** Someone was to be let in with a recovery card in use: it signed for whoever was here (KV-332). */
export class CardInUseError extends Error {
  constructor() {
    super('A recovery card is in use, so nobody can be let in.')
  }
}

/** Someone was to be let in past `MAX_VIEWERS`, all that a recovery card can sign for. */
export class RelayFullError extends Error {
  constructor() {
    super(`This relay has ${String(MAX_VIEWERS)} viewers, and lets in no more.`)
  }
}

/** The relay file is not one this relay wrote. Refused, never repaired. */
export class UnreadableRelayFileError extends Error {}

const empty = (): RelayState => ({
  version: RELAY_FILE_VERSION,
  device: null,
  deviceReceiveKey: null,
  viewers: {},
  card: null,
  voidCards: [],
  retired: [],
  ended: {},
  tokens: {},
  pairings: {},
  closedPairings: {},
})

const hashOf = (token: string): string => createHash('sha256').update(token).digest('hex')

/** Crockford's base32: no I, L, O or U, so a code read aloud is not misheard. */
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

/** Ten characters, each from one random byte: 256 is a multiple of 32, so each is even. */
const pairingId = (): string =>
  Array.from(randomBytes(10), (byte) => CROCKFORD[byte % 32]).join('')

/**
 * Every key the relay holds for a party, as a list, so a key held twice shows twice: the
 * device's two, every viewer's two, the recovery card's, and whoever has joined an open
 * pairing.
 */
function heldKeys(state: RelayState): string[] {
  const held: string[] = []
  if (state.device !== null) held.push(state.device)
  if (state.deviceReceiveKey !== null) held.push(state.deviceReceiveKey)
  if (state.card !== null) held.push(state.card.key)
  for (const [key, viewer] of Object.entries(state.viewers)) held.push(key, viewer.receiveKey)
  for (const pairing of Object.values(state.pairings)) {
    if (pairing.viewer !== null) held.push(pairing.viewer.key, pairing.viewer.receiveKey)
  }
  return held
}

/**
 * **Every key the relay knows is a different key** (reviews of #218). The relay is the one
 * place all of them meet, and #40's code and #41's seal both assume four parties' keys are
 * four distinct keys. So `keys` can be taken only when its two are different, neither is
 * held for anyone, and neither is the key of a viewer whose sharing ended — kept so they
 * are told, and never anyone's again, theirs included (review of #324). Someone approved
 * again comes with new keys, as the caregiver's app makes for every pairing: the device's
 * signature that a share ended names only the key, so a key used twice could be ended twice.
 *
 * `problemWith` holds a file to the same rule, but for one, and every way into the relay —
 * the routes and the two direct enrolments tests use — goes through this.
 */
const takenBy = (state: RelayState, keys: Keys): boolean =>
  keys.key === keys.receiveKey || isTaken(state, keys.key) || isTaken(state, keys.receiveKey)

/** Whether one key is held for anyone, or was an ended viewer's. */
const isTaken = (state: RelayState, key: string): boolean =>
  Object.hasOwn(state.ended, key) || heldKeys(state).includes(key)

const isNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

/** Why `value` is not a relay file, or null when it is. Checked as read; never repaired. */
function problemWith(value: unknown): string | null {
  if (typeof value !== 'object' || value === null) return 'not an object'
  const state = value as Record<string, unknown>
  if (state.device !== null && !isKey(state.device)) return 'device: not a key'
  if (state.deviceReceiveKey !== null && !isKey(state.deviceReceiveKey)) {
    return 'deviceReceiveKey: not a key'
  }
  if ((state.device === null) !== (state.deviceReceiveKey === null)) {
    return 'device: its two keys not both there'
  }
  if (typeof state.tokens !== 'object' || state.tokens === null) return 'tokens: not an object'
  for (const [hash, until] of Object.entries(state.tokens as Record<string, unknown>)) {
    if (!/^[0-9a-f]{64}$/.test(hash) || !isNumber(until)) return 'tokens: not a hash and a time'
  }
  if (typeof state.pairings !== 'object' || state.pairings === null) {
    return 'pairings: not an object'
  }
  for (const [id, entry] of Object.entries(state.pairings as Record<string, unknown>)) {
    if (!isPairingId(id)) return `pairings: ${id} is not a pairing id`
    const pairing = entry as Partial<PairingEntry> | null
    if (pairing === null || typeof pairing !== 'object') return `pairings.${id}: not an object`
    if (!isNumber(pairing.expiresAt)) return `pairings.${id}.expiresAt: not a time`
    const { viewer, deviceValue } = pairing
    if (!(deviceValue === null || isPairingValue(deviceValue))) {
      return `pairings.${id}.deviceValue: not null or a value`
    }
    if (viewer === null) {
      // Each step needs the one before (KV-276): no value from the device before a join.
      if (deviceValue !== null) return `pairings.${id}: the device's value before a join`
      continue
    }
    if (typeof viewer !== 'object' || !isKey(viewer.key) || !isKey(viewer.receiveKey)) {
      return `pairings.${id}.viewer: not two keys`
    }
    if (!isCommitment(viewer.commitment)) return `pairings.${id}.viewer: no commitment`
    if (!(viewer.value === null || isPairingValue(viewer.value))) {
      return `pairings.${id}.viewer.value: not null or a value`
    }
    if (viewer.value !== null && deviceValue === null) {
      return `pairings.${id}: the viewer's value before the device's`
    }
  }
  if (typeof state.closedPairings !== 'object' || state.closedPairings === null) {
    return 'closedPairings: not an object'
  }
  for (const [id, until] of Object.entries(state.closedPairings as Record<string, unknown>)) {
    if (!isPairingId(id) || !isNumber(until)) return `closedPairings: ${id} is not an id and a time`
    // Ended or open, never both: `joinOf` would answer from whichever it read first.
    if (Object.hasOwn(state.pairings, id)) return `${id}: both open and closed`
  }
  if (typeof state.viewers !== 'object' || state.viewers === null) return 'viewers: not an object'
  for (const [key, entry] of Object.entries(state.viewers as Record<string, unknown>)) {
    if (!isKey(key)) return `viewers: ${key} is not a key`
    const viewer = entry as Partial<ViewerEntry> | null
    if (viewer === null || typeof viewer !== 'object') return `viewers.${key}: not an object`
    if (!isKey(viewer.receiveKey)) return `viewers.${key}.receiveKey: not a key`
    if (!isNumber(viewer.enrolledAt)) return `viewers.${key}.enrolledAt: not a time`
    const acked = viewer.ackedThrough
    if (!(acked === 0 || isStream(acked))) {
      return `viewers.${key}.ackedThrough: not 0 or a stream number`
    }
    if (!Array.isArray(viewer.fetchedAt) || !viewer.fetchedAt.every(isNumber)) {
      return `viewers.${key}.fetchedAt: not a list of times`
    }
    if (!Array.isArray(viewer.waiting)) return `viewers.${key}.waiting: not a list`
    // Above the ack, each once, in order: what `post` and `ack` keep, and `ack`'s walk
    // over what waits relies on.
    let previous = acked
    for (const waiting of viewer.waiting as unknown[]) {
      const w = waiting as (Partial<Waiting> & { given?: unknown }) | null
      if (w === null || !isStream(w.stream) || !isNumber(w.postedAt)) {
        return `viewers.${key}.waiting: an envelope without its stream or time`
      }
      // Absent or true, as `fetch` writes it: anything else is not this relay's note.
      if (!(w.given === undefined || w.given === true)) {
        return `viewers.${key}.waiting: stream ${w.stream} given is not true`
      }
      if (!isSealed(w.sealed)) return `viewers.${key}.waiting: an envelope without its bytes`
      if (w.stream <= previous) {
        return `viewers.${key}.waiting: stream ${w.stream} not above ${previous}`
      }
      previous = w.stream
    }
  }
  if (typeof state.ended !== 'object' || state.ended === null) return 'ended: not an object'
  for (const [key, entry] of Object.entries(state.ended as Record<string, unknown>)) {
    if (!isKey(key)) return `ended: ${key} is not a key`
    const { at, ending, card } = (entry ?? {}) as Partial<EndedEntry>
    if (!isNumber(at)) return `ended.${key}.at: not a time`
    if (ending !== null && !isSignature(ending)) return `ended.${key}.ending: not a signature`
    if (card !== null && !isCardProof(card)) return `ended.${key}.card: not what a card signed`
    // One role per key (review of #216): `roleOf` reads viewers first, so a key in both
    // would keep its access and never be told its sharing ended.
    if (Object.hasOwn(state.viewers, key)) return `${key}: both a viewer and ended`
  }
  if (!Array.isArray(state.retired) || !state.retired.every(isKey)) return 'retired: not a list of keys'
  const isVoided = (value: unknown): boolean =>
    isVoidCard(value) && isKey((value as { device?: unknown }).device)
  if (!Array.isArray(state.voidCards) || !state.voidCards.every(isVoided)) {
    return 'voidCards: not a list of cards, signatures and devices'
  }
  const cardProblem = cardProblemOf(state.card, state.device, Object.keys(state.viewers))
  if (cardProblem !== null) return cardProblem
  if (typeof state.device === 'string') {
    if (Object.hasOwn(state.viewers, state.device)) return 'device: also a viewer'
    if (Object.hasOwn(state.ended, state.device)) return 'device: also ended'
  }
  // What `takenBy` holds every way in to, held here too (second review of #218): every key
  // a different key, and none an ended viewer's. The one let by is theirs in a pairing still
  // open, which an older relay took: it cannot be confirmed now, and is gone in minutes, so
  // it is no reason to refuse the household's file.
  const shaped = state as unknown as RelayState
  const held = heldKeys(shaped)
  const seen = new Set<string>()
  for (const key of held) {
    if (seen.has(key)) return `${key}: held for two parties, or as both of one's keys`
    seen.add(key)
  }
  const rejoining = new Set(
    Object.values(shaped.pairings).flatMap((pairing) => pairing.viewer?.key ?? []),
  )
  for (const key of held) {
    if (Object.hasOwn(shaped.ended, key) && !rejoining.has(key)) {
      return `${key}: an ended viewer's key, held again`
    }
  }
  return null
}

/**
 * Why `card` is not a recovery card as this relay keeps one, or null when it is (KV-332). In
 * use, it has a signature for every viewer: one without would lose access with nothing for
 * their phone to check. With no device, it is one that ended everything.
 */
function cardProblemOf(card: unknown, device: unknown, viewers: string[]): string | null {
  if (card === null) return null
  if (typeof card !== 'object') return 'card: not an object'
  const { key, vouch, use } = card as Partial<CardEntry>
  if (!isKey(key) || !isSignature(vouch)) return 'card: not a key and a signature'
  if (use === null) return device === null ? 'card: of no device, and never used' : null
  // One used before a card signed that it was is a use all the same: read as if it had.
  const asUse: unknown = use?.signature === null ? { ...use, signature: vouch } : use
  if (checkUseCard(asUse) !== null) return 'card.use: not a time and signatures'
  const endings = (asUse as UseCard).endings
  return viewers.every((viewer) => Object.hasOwn(endings, viewer))
    ? null
    : 'card.use: a viewer it did not sign for'
}

/**
 * Why a version 2 file's pairings are not version 2's, or null when they are: checked
 * against what that version held before they are dropped (review of #279), so a corrupt
 * section is refused like any other rather than quietly written out clean.
 */
function v2PairingsProblem(pairings: unknown): string | null {
  if (typeof pairings !== 'object' || pairings === null) return 'pairings: not an object'
  for (const [id, entry] of Object.entries(pairings as Record<string, unknown>)) {
    if (!isPairingId(id)) return `pairings: ${id} is not a pairing id`
    const pairing = entry as { expiresAt?: unknown; viewer?: unknown } | null
    if (pairing === null || typeof pairing !== 'object') return `pairings.${id}: not an object`
    if (!isNumber(pairing.expiresAt)) return `pairings.${id}.expiresAt: not a time`
    const viewer = pairing.viewer as Partial<Keys> | null
    if (viewer === null) continue
    if (typeof viewer !== 'object' || !isKey(viewer.key) || !isKey(viewer.receiveKey)) {
      return `pairings.${id}.viewer: not two keys`
    }
  }
  return null
}

/**
 * A version 3 file as version 4 (KV-317): the same, with nobody's ending signed. Its `ended`
 * is checked against what version 3 held, so a corrupt one is refused as any other is.
 */
function withEndings(parsed: Record<string, unknown>): unknown {
  const { ended } = parsed
  if (typeof ended !== 'object' || ended === null) {
    throw new UnreadableRelayFileError('The relay file: ended: not an object.')
  }
  const entries = Object.entries(ended).map(([key, at]: [string, unknown]) => {
    if (isNumber(at)) return [key, { at, ending: null }] as const
    throw new UnreadableRelayFileError(`The relay file: ended.${key}: not a time.`)
  })
  return withCard({ ...parsed, ended: Object.fromEntries(entries) })
}

/**
 * A version 4 file as a 5 was (KV-332): no card made, and nobody ended by one. An `ended` of
 * another shape is left as it is, for `problemWith` to refuse.
 */
function withCard(parsed: Record<string, unknown>): unknown {
  const { ended } = parsed
  if (typeof ended !== 'object' || ended === null) return withVoidCards(parsed)
  const entries = Object.entries(ended).map(([key, entry]: [string, unknown]) => [
    key,
    typeof entry === 'object' && entry !== null ? { ...entry, card: null } : entry,
  ])
  const was = Object.fromEntries(entries) as unknown
  return withVoidCards({ ...parsed, card: null, retired: [], ended: was })
}

/**
 * A version 5 file as version 6 (KV-336): no card signed as void, and one in use not signed as
 * used. A `card` of another shape is left as it is, for `problemWith` to refuse.
 */
function withVoidCards(parsed: Record<string, unknown>): unknown {
  const { card } = parsed
  const upgradedCard =
    isObject(card) && isObject(card.use) ? { ...card, use: { ...card.use, signature: null } } : card
  return { ...parsed, version: RELAY_FILE_VERSION, voidCards: [], card: upgradedCard }
}

/**
 * An older file as this version's: a 5 with no card void (`withVoidCards`), a 4 with no card
 * at all (`withCard`), a 3 with nobody's ending signed either (`withEndings`), and a version 2
 * file as version 3 first (KV-276): the same,
 * without its open pairings. They were joined without a commitment, so none could reach a
 * code this relay would let the device confirm; the device opens another. Each is remembered
 * as ended, as one closed here would be, so a viewer still asking at it is not counted as
 * guessing. Anything else is returned as it came, for `load` to read or refuse.
 */
function upgraded(parsed: unknown): unknown {
  if (typeof parsed !== 'object' || parsed === null) return parsed
  const { version } = parsed as { version?: unknown }
  if (version === 5) return withVoidCards(parsed as Record<string, unknown>)
  if (version === 4) return withCard(parsed as Record<string, unknown>)
  if (version === 3) return withEndings(parsed as Record<string, unknown>)
  if (version !== 2) return parsed
  const { pairings } = parsed as { pairings?: unknown }
  const problem = v2PairingsProblem(pairings)
  if (problem !== null) throw new UnreadableRelayFileError(`The relay file: ${problem}.`)
  const closedPairings = Object.fromEntries(
    Object.entries(pairings as Record<string, { expiresAt: number }>).map(([id, pairing]) => [
      id,
      pairing.expiresAt + PAIRING_TTL_MS,
    ]),
  )
  return withEndings({ ...parsed, pairings: {}, closedPairings })
}

async function load(path: string): Promise<RelayState> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return empty()
    throw err
  }
  return stateIn(text)
}

/** The state a relay's file holds. Throws for one this relay does not read. */
function stateIn(text: string): RelayState {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new UnreadableRelayFileError('The relay file is not JSON.')
  }
  parsed = upgraded(parsed)
  const version = (parsed as { version?: unknown } | null)?.version
  if (isNumber(version) && version > RELAY_FILE_VERSION) throw new NewerRelayFileError(version)
  if (isNumber(version) && version < RELAY_FILE_VERSION) {
    throw new UnreadableRelayFileError(
      `The relay file is version ${version}, written by an older relay, and this one does ` +
        `not read it.`,
    )
  }
  if (version !== RELAY_FILE_VERSION) {
    throw new UnreadableRelayFileError(`The relay file has no version this relay reads.`)
  }
  const problem = problemWith(parsed)
  if (problem !== null) throw new UnreadableRelayFileError(`The relay file: ${problem}.`)
  return parsed as RelayState
}

/** What a backup's maker and whoever restores one are told of a relay's file (KV-359). */
export interface RelayFileSummary {
  /** Whether a check-in device is enrolled. */
  enrolled: boolean
  viewers: number
  /** When a recovery card was used that has not ended every share yet, or null. */
  cardUsedAt: number | null
}

/** What `text`, a relay's file, holds. Throws, as a relay started on it would. */
export function relayFileSummary(text: string): RelayFileSummary {
  const { device, viewers, card } = stateIn(text)
  return {
    enrolled: device !== null,
    viewers: Object.keys(viewers).length,
    // With no device it has ended them already.
    cardUsedAt: device === null ? null : (card?.use?.at ?? null),
  }
}

/**
 * `text`, a relay's file, with its recovery card as if it had not been used, for one restored
 * from a backup made while it was, and called off since (KV-359).
 *
 * The card stays good, where a cancel at the relay takes it away, and on purpose (review of #360):
 *
 * - **It cannot be made void here.** That takes the check-in device's signature, which phones ask
 *   for before they stop warning that sharing will end (KV-336). The device gives it as it takes
 *   the card away again (KV-352), and gives none to a relay that has no such card.
 * - **Taken away on a wrong answer, it could not be put right** where the check-in device is lost,
 *   which is what the card is for: nothing else can end sharing then. Left good, it is used again.
 * - **What that costs:** whoever has a card called off since can use it until the device is next
 *   opened. That starts 72 hours over, and the device calls it off then too.
 */
export function withCardUnused(text: string): string {
  const state = stateIn(text)
  const card = state.card === null ? null : { ...state.card, use: null }
  return JSON.stringify({ ...state, card }, null, 2)
}

/** The check-in device's two keys, or null before one is enrolled. */
function deviceOf(state: RelayState): Keys | null {
  if (state.device === null || state.deviceReceiveKey === null) return null
  return { key: state.device, receiveKey: state.deviceReceiveKey }
}

/**
 * Enrolment's answer to the device's own signing key, or null for any other key:
 * `enrolled` again for the keys it enrolled with, and `key-in-use` for that signing key
 * with another receiving key, which this relay will not take.
 */
function redeemedBy(state: RelayState, keys: Keys): RedeemResult | null {
  if (state.device !== keys.key) return null
  return state.deviceReceiveKey === keys.receiveKey ? 'enrolled' : 'key-in-use'
}

/**
 * A join's answer when it needs nothing written, or null when the pairing is free for
 * `keys` to take. Gone (expired, closed, or before a device) is `unknown`, whether or not
 * retention has dropped it yet. Joined already by these same keys is `joined` again
 * (review of #270): a viewer whose answer was lost asks again with the keys it stored, and
 * told "taken" it would look exactly like T18's stranger. So `taken` means someone else.
 */
function joinOf(
  state: RelayState,
  id: string,
  keys: Keys,
  commitment: string,
  at: number,
): JoinResult | null {
  const pairing = openOf(state, id, at)
  const device = deviceOf(state)
  if (pairing === undefined || device === null) {
    return closedOf(state, id, at) ? { kind: 'closed' } : { kind: 'unknown' }
  }
  const { viewer } = pairing
  if (viewer === null) return null
  const same = viewer.key === keys.key && viewer.receiveKey === keys.receiveKey
  if (!same) return { kind: 'taken' }
  // The same keys with another commitment are not answered again (KV-276): a viewer that
  // could swap its commitment once it had the device's value would undo what it is for.
  if (viewer.commitment !== commitment) return { kind: 'recommitted' }
  return { kind: 'joined', device, deviceValue: pairing.deviceValue }
}

/**
 * A device value's answer when it needs nothing written, or null when it is to be written:
 * read first, as a join and a reveal are, so its refusals and its repeat copy nothing
 * (review of #279).
 */
function deviceValueOf(
  state: RelayState,
  id: string,
  value: string,
  at: number,
): DeviceValueResult | null {
  const pairing = openOf(state, id, at)
  if (pairing === undefined) return 'unknown'
  // After the commitment, never before it (KV-276): that order is the point.
  if (pairing.viewer === null) return 'nobody-joined'
  if (pairing.deviceValue === null) return null
  return pairing.deviceValue === value ? 'added' : 'set-already'
}

/** An open pairing by id, or undefined when there is none or it has expired. */
function openOf(state: RelayState, id: string, at: number): PairingEntry | undefined {
  const pairing = Object.hasOwn(state.pairings, id) ? state.pairings[id] : undefined
  return pairing === undefined || pairing.expiresAt <= at ? undefined : pairing
}

/**
 * Whether pairing `id` ended within the last `PAIRING_TTL_MS`: remembered as ended, or still
 * held but past its expiry, which `pruned` has yet to turn into the same.
 */
function closedOf(state: RelayState, id: string, at: number): boolean {
  if (Object.hasOwn(state.closedPairings, id)) return (state.closedPairings[id] ?? at) > at
  const pairing = Object.hasOwn(state.pairings, id) ? state.pairings[id] : undefined
  return pairing !== undefined && pairing.expiresAt <= at && at < pairing.expiresAt + PAIRING_TTL_MS
}

/** A pairing ended at `at`: gone, and its id remembered for `PAIRING_TTL_MS` (review of #279). */
function endPairing(state: RelayState, id: string, at: number): void {
  delete state.pairings[id]
  state.closedPairings[id] = at + PAIRING_TTL_MS
}

/** Whether `value` opens the commitment `viewer` joined pairing `id` with. */
const opens = (id: string, viewer: JoinedViewer, value: string): boolean =>
  createHash('sha256')
    .update(commitmentInput({ pairing: id, viewer, value }), 'utf8')
    .digest('hex') === viewer.commitment

/**
 * A reveal's answer when it needs nothing written, or null when it is to be written. Read
 * first, as a join is: none of its refusals but `unknown` is counted against an address,
 * so they are answered without the copies a change makes (review of #270).
 */
function revealOf(
  state: RelayState,
  id: string,
  key: string,
  value: string,
  at: number,
): RevealResult | null {
  const pairing = openOf(state, id, at)
  if (pairing === undefined || deviceOf(state) === null) {
    return closedOf(state, id, at) ? 'closed' : 'unknown'
  }
  const { viewer } = pairing
  if (viewer === null) return 'nobody-joined'
  if (viewer.key !== key) return 'not-joined'
  if (pairing.deviceValue === null) return 'too-early'
  if (!opens(id, viewer, value)) return 'mismatch'
  return viewer.value === value ? 'revealed' : null
}

/**
 * Throws when nobody may be let in: while a recovery card is in use (KV-332), or with as many
 * here as one can sign for. Asked wherever a viewer is written, and not left to there being no
 * pairing open then: the file is refused with a viewer in it the card did not sign for, so one
 * let in would be a relay that does not start (review of #333).
 */
function mayLetIn({ card, viewers }: RelayState): void {
  if (card !== null && card.use !== null) throw new CardInUseError()
  if (Object.keys(viewers).length >= MAX_VIEWERS) throw new RelayFullError()
}

/** `card` kept as void by `device`, and its oldest dropped past `MAX_VOID_CARDS`. */
function voided(state: RelayState, device: string, { card, signature }: VoidCard): void {
  const others = state.voidCards.filter((was) => was.device !== device)
  const its = state.voidCards.filter((was) => was.device === device)
  state.voidCards = [...others, ...[...its, { card, signature, device }].slice(-MAX_VOID_CARDS)]
}

/** Whether a recovery card's wait is over at `at`, with something left for it to end (KV-332). */
const cardDue = ({ card, device }: RelayState, at: number): boolean =>
  device !== null && card !== null && card.use !== null && at >= cardEndsAt(card.use.at)

/**
 * Every share ended by the recovery card (KV-332): each viewer's mailbox and enrolment gone,
 * as `revoke` does it, with what the card signed kept for their phone to check. And the
 * check-in device's enrolment, so another can take its place; it starts with nobody approved.
 * The one it was is remembered, so it is told why if it still exists (review of #333).
 */
function endByCard(state: RelayState): void {
  const { card } = state
  if (card === null || card.use === null) return
  const { at, endings } = card.use
  for (const viewer of Object.keys(state.viewers)) {
    const ending = endings[viewer]
    const proof = ending === undefined ? null : { card: card.key, vouch: card.vouch, at, ending }
    state.ended[viewer] = { at: cardEndsAt(at), ending: null, card: proof }
  }
  state.viewers = {}
  if (state.device !== null && !state.retired.includes(state.device)) state.retired.push(state.device)
  state.device = null
  state.deviceReceiveKey = null
}

/** Drops what retention says has gone, and what a recovery card has ended. True when anything was. */
function pruned(state: RelayState, at: number): boolean {
  let changed = false
  if (cardDue(state, at)) {
    endByCard(state)
    changed = true
  }
  for (const viewer of Object.values(state.viewers)) {
    const waiting = viewer.waiting.filter((w) => at - w.postedAt < ENVELOPE_RETENTION_MS)
    // The window, then the ceiling: a file that grew past it before there was one is
    // brought under it here, on any write and every hour, and not only when that viewer
    // is next handed something new (review of #250).
    const fetchedAt = newestKept(
      viewer.fetchedAt.filter((t) => at - t < DELIVERY_RETENTION_MS),
    )
    if (waiting.length !== viewer.waiting.length || fetchedAt.length !== viewer.fetchedAt.length) {
      changed = true
      viewer.waiting = waiting
      viewer.fetchedAt = fetchedAt
    }
  }
  for (const [hash, until] of Object.entries(state.tokens)) {
    if (until <= at) {
      delete state.tokens[hash]
      changed = true
    }
  }
  for (const [id, pairing] of Object.entries(state.pairings)) {
    if (pairing.expiresAt <= at) {
      // Remembered from when it expired, not from now (review of #279).
      endPairing(state, id, pairing.expiresAt)
      changed = true
    }
  }
  for (const [id, until] of Object.entries(state.closedPairings)) {
    if (until <= at) {
      delete state.closedPairings[id]
      changed = true
    }
  }
  return changed
}

/** What a change does with its edited copy. */
type Then = 'write' | 'keep' | 'refuse'

/** How long after a write that failed `savingSince` tries another. */
export const TRY_AGAIN_MS = 60 * 1000

export function createRelayStore(path: string): RelayStore {
  let state: Promise<RelayState> | null = null
  let queue: Promise<unknown> = Promise.resolve()
  /** When the first write failed of those since one worked, or null (KV-361). */
  let unsaved: number | null = null
  /** When the last write was tried. */
  let triedAt = 0

  const current = (): Promise<RelayState> => (state ??= load(path))

  /** Runs `fn` after every change before it, whether or not those succeeded. */
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn, fn)
    queue = run.catch(() => undefined)
    return run
  }

  /**
   * One temporary name, as `core/session/store.ts` uses, so a later write takes the place
   * of whatever an earlier one left; and removed when the write fails, since it holds the
   * whole state — sealed envelopes included — where retention would never reach it
   * (review of #216). Writes are serial, so one name is never shared by two at once.
   * Flushed to the disk before the rename, and the removing done there too
   * (`replaceFile`, KV-223).
   */
  const write = async (next: RelayState, at: number): Promise<void> => {
    triedAt = at
    try {
      await mkdir(dirname(path), { recursive: true })
      await replaceFile(path, JSON.stringify(next, null, 2), RELAY_FILE_MODE)
    } catch (err) {
      unsaved ??= at
      throw err
    }
    unsaved = null
    state = Promise.resolve(next)
  }

  /**
   * A read: in turn with the changes, so it sees each whole, but with no copy made and
   * nothing written (review of #218). What retention would drop is left out of what it
   * returns rather than dropped; the next change, or the server's hourly `expire`, drops it.
   *
   * **A reader returns only copies** (second review of #218). It is handed the live state,
   * with no copy in between — the point of a read — so a list or an object it returned
   * as it found it could be changed by its caller outside the queue, behind every change.
   */
  const view = <T>(read: (state: RelayState) => T): Promise<T> =>
    serial(async () => read(await current()))

  /**
   * `change` edits a copy and says what becomes of it: `write` it, `keep` nothing to
   * write, or `refuse` — its edits thrown away, whatever it had done before refusing.
   *
   * Expiry is applied first, to a copy of its own, and is written whatever the edit says,
   * since retention is promised on every write. So a refused edit writes the expired copy,
   * never its own: a batch refused halfway leaves none of its first half behind, even
   * when something expired in the same call (review of #216).
   */
  const change = <T>(at: number, edit: (draft: RelayState) => { result: T; then: Then }) =>
    serial(async () => {
      const kept = structuredClone(await current())
      const expired = pruned(kept, at)
      const draft = structuredClone(kept)
      let outcome: { result: T; then: Then }
      try {
        outcome = edit(draft)
      } catch (err) {
        // An edit that throws refuses too, and the expiry is still written (second review
        // of #218): `issueToken` throws once a device is enrolled, and is the call likeliest
        // to find an expired token in the same turn.
        if (expired) await write(kept, at)
        throw err
      }
      const { result, then } = outcome
      if (then === 'write') await write(draft, at)
      else if (expired) await write(kept, at)
      return result
    })

  return {
    endDue: async (at) => {
      if (cardDue(await current(), at)) await change(at, () => ({ result: undefined, then: 'keep' }))
    },

    async roleOf(key) {
      const now = await current()
      if (now.device === key) return 'device'
      if (Object.hasOwn(now.viewers, key)) return 'viewer'
      if (Object.hasOwn(now.ended, key)) return 'ended'
      if (now.card?.key === key) return 'card'
      if (now.retired.includes(key)) return 'retired'
      return null
    },

    post: (envelopes, at) =>
      change<PostResult>(at, (draft) => {
        const posted: Posted = { added: 0, replaced: 0, held: 0, acknowledged: 0 }
        for (const envelope of envelopes) {
          const viewer = Object.hasOwn(draft.viewers, envelope.viewer)
            ? draft.viewers[envelope.viewer]
            : undefined
          if (viewer === undefined) {
            return { result: { kind: 'unknown-viewer', viewer: envelope.viewer }, then: 'refuse' }
          }
          // The viewer holds it: not taken, and said so apart from what was added.
          if (envelope.stream <= viewer.ackedThrough) {
            posted.acknowledged += 1
            continue
          }
          const there = viewer.waiting.find((w) => w.stream === envelope.stream)
          if (there?.sealed === envelope.sealed) {
            posted.held += 1
          } else if (there !== undefined) {
            // A reseal: the same sender, at a stream not yet acknowledged. Its wait starts
            // again, as a new envelope's would (the protocol's resume contract).
            there.sealed = envelope.sealed
            there.postedAt = at
            // Different bytes: whatever was handed over at this stream, these were not.
            delete there.given
            posted.replaced += 1
          } else {
            if (viewer.waiting.length >= MAX_WAITING_PER_VIEWER) {
              return { result: { kind: 'full', viewer: envelope.viewer }, then: 'refuse' }
            }
            viewer.waiting.push({ stream: envelope.stream, sealed: envelope.sealed, postedAt: at })
            posted.added += 1
          }
        }
        for (const viewer of Object.values(draft.viewers)) {
          viewer.waiting.sort((a, b) => a.stream - b.stream)
        }
        const changed = posted.added + posted.replaced > 0
        return { result: { kind: 'posted', ...posted }, then: changed ? 'write' : 'keep' }
      }),

    fetch: (key, at) =>
      change(at, (draft) => {
        const viewer = draft.viewers[key]
        // A fetch that delivered nothing is no look: KV-31's history is taken from what the
        // relay delivered, and a viewer's app polling an empty mailbox would otherwise bury
        // the looks under thousands of polls, and rewrite the file for each (review of #216).
        if (viewer === undefined || viewer.waiting.length === 0) return { result: [], then: 'keep' }
        const result = viewer.waiting.map(handedOver)
        // Nor is a fetch of what they were already given (KV-224). Waiting envelopes stay
        // until acknowledged, so a viewer that fetches and never acknowledges is handed
        // the same ones on every poll: one delivery, recorded once, and nothing written
        // for the rest. Asked of each envelope, never of how far the streams have got: a
        // reseal, a stream filled in below one already given, and an envelope sealed
        // again after it expired are all bytes this viewer has not held (review of #250).
        if (viewer.waiting.every((w) => w.given === true)) return { result, then: 'keep' }
        for (const w of viewer.waiting) w.given = true
        // The newest stay: a full list reaches back less far, and never loses the latest.
        viewer.fetchedAt = newestKept([...viewer.fetchedAt, at])
        return { result, then: 'write' }
      }),

    ack: (key, through, at) =>
      change<AckResult>(at, (draft) => {
        const viewer = draft.viewers[key]
        if (viewer === undefined || through <= viewer.ackedThrough) {
          return { result: { kind: 'acked' }, then: 'keep' }
        }
        // Contiguous, or not at all: a stream it skips could never be delivered after.
        // Walked over what waits, in order, never counted up to `through`, which the
        // viewer chooses.
        let next = viewer.ackedThrough + 1
        for (const { stream } of viewer.waiting) {
          if (stream === next) next += 1
          if (next > through) break
        }
        if (next <= through) return { result: { kind: 'gap', missing: next }, then: 'refuse' }
        viewer.ackedThrough = through
        viewer.waiting = viewer.waiting.filter((w) => w.stream > through)
        return { result: { kind: 'acked' }, then: 'write' }
      }),

    deliveries: (at) =>
      view((state) => ({
        viewers: Object.entries(state.viewers).map(([viewer, entry]) => {
          const waiting = entry.waiting.filter((w) => at - w.postedAt < ENVELOPE_RETENTION_MS)
          return {
            viewer,
            // As `pruned` would leave it, though a read writes nothing.
            fetchedAt: newestKept(entry.fetchedAt.filter((t) => at - t < DELIVERY_RETENTION_MS)),
            ackedThrough: entry.ackedThrough,
            highestWaiting: waiting.at(-1)?.stream ?? null,
          }
        }),
      })),

    async endingOf(key) {
      const { ended } = await current()
      return (Object.hasOwn(ended, key) ? ended[key]?.ending : null) ?? null
    },

    revoke: (key, at, ending = null) =>
      change(at, (draft) => {
        const already = Object.hasOwn(draft.ended, key) ? draft.ended[key] : undefined
        if (already !== undefined) {
          if (already.ending !== null || ending === null) return { result: true, then: 'keep' }
          already.ending = ending
          return { result: true, then: 'write' }
        }
        if (!Object.hasOwn(draft.viewers, key)) return { result: false, then: 'keep' }
        delete draft.viewers[key]
        if (draft.card?.use != null) delete draft.card.use.endings[key]
        draft.ended[key] = { at, ending, card: null }
        return { result: true, then: 'write' }
      }),

    putBack: ({ key, receiveKey }, ackedThrough, at) =>
      change<PutBackResult>(at, (draft) => {
        const held = Object.hasOwn(draft.viewers, key) ? draft.viewers[key] : undefined
        if (held === undefined) {
          if (takenBy(draft, { key, receiveKey })) return { result: 'key-in-use', then: 'keep' }
          mayLetIn(draft)
          draft.viewers[key] = { receiveKey, enrolledAt: at, ackedThrough, waiting: [], fetchedAt: [] }
          return { result: 'held', then: 'write' }
        }
        if (held.receiveKey !== receiveKey) return { result: 'key-in-use', then: 'keep' }
        if (ackedThrough <= held.ackedThrough) return { result: 'held', then: 'keep' }
        held.ackedThrough = ackedThrough
        held.waiting = held.waiting.filter((w) => w.stream > ackedThrough)
        return { result: 'held', then: 'write' }
      }),

    expire: (at) => change(at, () => ({ result: undefined, then: 'keep' })),

    savingSince: (at) =>
      serial(async () => {
        // Either way from now, so that a clock set back does not put the next one off.
        const due = unsaved !== null && Math.abs(at - triedAt) >= TRY_AGAIN_MS
        if (due) await write(await current(), at).catch(() => undefined)
        return unsaved
      }),
    firstViewerAt: () =>
      view(({ viewers }) => {
        const times = Object.values(viewers).map((v) => v.enrolledAt)
        return times.length === 0 ? null : Math.min(...times)
      }),

    enrolDevice: (key, receiveKey, at) =>
      change(at, (draft) => {
        if (takenBy(draft, { key, receiveKey })) {
          throw new Error('Those keys are already held here, or were a viewer’s.')
        }
        draft.device = key
        draft.deviceReceiveKey = receiveKey
        draft.card = null
        return { result: undefined, then: 'write' }
      }),

    enrolViewer: (key, receiveKey, at) =>
      change(at, (draft) => {
        if (takenBy(draft, { key, receiveKey })) {
          throw new Error('Those keys are already held here.')
        }
        mayLetIn(draft)
        draft.viewers[key] = {
          receiveKey,
          enrolledAt: at,
          ackedThrough: 0,
          waiting: [],
          fetchedAt: [],
        }
        return { result: undefined, then: 'write' }
      }),

    issueToken: (at) =>
      change(at, (draft) => {
        // A token that could only ever be refused is worse than none (review of #218).
        if (draft.device !== null) throw new DeviceEnrolledError()
        const token = randomBytes(16).toString('base64url')
        // One outstanding at a time (reviews of #219): a new token voids any earlier one,
        // so a restart loop cannot leave several able to enrol the device.
        draft.tokens = { [hashOf(token)]: at + ENROL_TOKEN_TTL_MS }
        return { result: token, then: 'write' }
      }),

    /**
     * The device asking again with its own keys is answered again, before the token is
     * looked at (review of #284): the token went when it enrolled, so a device whose answer
     * was lost would otherwise be told its token is not one, and counted as a guess (T19).
     * Read first, as a join is, so asking again copies nothing.
     */
    redeem: async (token, keys, at) => {
      const again = await view((state) => redeemedBy(state, keys))
      if (again !== null) return again
      return change<RedeemResult>(at, (draft) => {
        const settled = redeemedBy(draft, keys)
        if (settled !== null) return { result: settled, then: 'keep' }
        const hash = hashOf(token)
        if (!Object.hasOwn(draft.tokens, hash)) return { result: 'invalid', then: 'keep' }
        if (draft.device !== null) return { result: 'device-exists', then: 'keep' }
        if (takenBy(draft, keys)) return { result: 'key-in-use', then: 'keep' }
        delete draft.tokens[hash]
        draft.device = keys.key
        draft.deviceReceiveKey = keys.receiveKey
        // A card that ended the last device's shares is nothing to this one's (KV-332).
        draft.card = null
        draft.retired = draft.retired.filter((key) => key !== keys.key)
        return { result: 'enrolled', then: 'write' }
      })
    },

    setCard: (device, { card, vouch, replaces }, at) =>
      change<SetCardResult>(at, (draft) => {
        if (draft.device !== device) return { result: 'not-device', then: 'keep' }
        // Again, for an answer that was lost.
        if (draft.card?.key === card) return { result: 'set', then: 'keep' }
        if (draft.card !== null && draft.card.use !== null) return { result: 'in-use', then: 'keep' }
        if ((draft.card?.key ?? null) !== (replaces?.card ?? null)) {
          return { result: 'changed', then: 'keep' }
        }
        // An ask from before another took its place, with none there now: every phone told that
        // this card is void would refuse it on the day it is needed.
        if (draft.voidCards.some((was) => was.card === card)) return { result: 'changed', then: 'keep' }
        if (isTaken(draft, card)) return { result: 'key-in-use', then: 'keep' }
        if (replaces !== null) voided(draft, device, replaces)
        draft.card = { key: card, vouch, use: null }
        return { result: 'set', then: 'write' }
      }),

    cardStanding: (at) =>
      view(({ card, viewers }) => ({
        card: card?.key ?? null,
        use:
          card?.use == null
            ? null
            : { at: card.use.at, endsAt: cardEndsAt(card.use.at), signature: card.use.signature },
        viewers: Object.entries(viewers).map(([viewer, { enrolledAt, fetchedAt }]) => ({
          viewer,
          enrolledAt,
          fetchedAt: fetchedAt.filter((t) => at - t < DELIVERY_RETENTION_MS).at(-1) ?? null,
        })),
      })),

    useCard: (key, use, at) =>
      change<UseCardResult>(at, (draft) => {
        const { card } = draft
        // Asked in its turn, not when the request came: the device may have made another card
        // or cancelled since, and a use kept under a card that did not sign it would end every
        // share with nothing a phone could check (review of #333).
        if (card?.key !== key) return { result: 'not-card', then: 'keep' }
        if (card.use !== null) return { result: 'used', then: 'keep' }
        const endings: Record<string, string> = {}
        for (const viewer of Object.keys(draft.viewers)) {
          const ending = Object.hasOwn(use.endings, viewer) ? use.endings[viewer] : undefined
          if (ending === undefined) return { result: 'missed', then: 'refuse' }
          endings[viewer] = ending
        }
        card.use = { at: use.at, signature: use.signature, endings }
        // Nobody can be let in once it is used: the card signed for whoever was here.
        for (const id of Object.keys(draft.pairings)) endPairing(draft, id, at)
        return { result: 'used', then: 'write' }
      }),

    cancelCard: (device, card, at) =>
      change<CancelCardResult>(at, (draft) => {
        if (draft.device !== device) return { result: 'not-device', then: 'keep' }
        if (draft.card === null || draft.card.use === null) return { result: 'not-used', then: 'keep' }
        if (draft.card.key !== card.card) return { result: 'changed', then: 'keep' }
        voided(draft, device, card)
        draft.card = null
        return { result: 'cancelled', then: 'write' }
      }),

    dropCard: (device, card, at) =>
      change<DropCardResult>(at, (draft) => {
        if (draft.device !== device) return { result: 'not-device', then: 'keep' }
        if (draft.card === null) return { result: 'dropped', then: 'keep' }
        if (draft.card.key !== card.card) return { result: 'changed', then: 'keep' }
        voided(draft, device, card)
        draft.card = null
        return { result: 'dropped', then: 'write' }
      }),

    // Cut here too, for a file that holds more than was ever written: a phone reads no further
    // than a full mailbox (review of #339).
    voidCards: () =>
      view(({ voidCards, device }) =>
        voidCards
          .filter((was) => was.device === device)
          .slice(-MAX_VOID_CARDS)
          .map(({ card, signature }) => ({ card, signature })),
      ),

    async cardProofOf(viewer) {
      const { card, ended, viewers } = await current()
      if (Object.hasOwn(ended, viewer)) return structuredClone(ended[viewer]?.card ?? null)
      if (card === null || card.use === null || !Object.hasOwn(viewers, viewer)) return null
      const ending = card.use.endings[viewer]
      if (ending === undefined) return null
      return { card: card.key, vouch: card.vouch, at: card.use.at, ending }
    },

    openPairing: (at) =>
      change<Opened>(at, (draft) => {
        mayLetIn(draft)
        const pairing = pairingId()
        const expiresAt = at + PAIRING_TTL_MS
        for (const id of Object.keys(draft.pairings)) endPairing(draft, id, at)
        // Open or ended, never both, should a new id ever repeat one still remembered.
        delete draft.closedPairings[pairing]
        draft.pairings = { [pairing]: { expiresAt, viewer: null, deviceValue: null } }
        return { result: { pairing, expiresAt }, then: 'write' }
      }),

    /**
     * Read first, and changed only for a pairing still free (review of #270): a join to one
     * that is gone or taken is refused without the copies a change makes, and since the
     * server does not count a taken one (KV-269), nothing else would limit how often that
     * is asked. The change then checks again, in its turn.
     */
    join: async (id, keys, commitment, at) => {
      const read = await view((state) => joinOf(state, id, keys, commitment, at))
      if (read !== null) return read
      return change<JoinResult>(at, (draft) => {
        const settled = joinOf(draft, id, keys, commitment, at)
        if (settled !== null) return { result: settled, then: 'keep' }
        if (takenBy(draft, keys)) return { result: { kind: 'key-in-use' }, then: 'keep' }
        const pairing = draft.pairings[id]
        const device = deviceOf(draft)
        if (pairing === undefined || device === null) return { result: { kind: 'unknown' }, then: 'keep' }
        pairing.viewer = { key: keys.key, receiveKey: keys.receiveKey, commitment, value: null }
        return { result: { kind: 'joined', device, deviceValue: null }, then: 'write' }
      })
    },

    addDeviceValue: async (id, value, at) => {
      const read = await view((state) => deviceValueOf(state, id, value, at))
      if (read !== null) return read
      return change<DeviceValueResult>(at, (draft) => {
        const settled = deviceValueOf(draft, id, value, at)
        if (settled !== null) return { result: settled, then: 'keep' }
        const pairing = openOf(draft, id, at)
        if (pairing === undefined) return { result: 'unknown', then: 'keep' }
        pairing.deviceValue = value
        return { result: 'added', then: 'write' }
      })
    },

    reveal: async (id, viewer, value, at) => {
      const read = await view((state) => revealOf(state, id, viewer, value, at))
      if (read !== null) return read
      return change<RevealResult>(at, (draft) => {
        const settled = revealOf(draft, id, viewer, value, at)
        if (settled !== null) return { result: settled, then: 'keep' }
        const joined = draft.pairings[id]?.viewer
        if (joined === undefined || joined === null) return { result: 'unknown', then: 'keep' }
        joined.value = value
        return { result: 'revealed', then: 'write' }
      })
    },

    pairing: (id, at) =>
      view((state) => {
        const pairing = openOf(state, id, at)
        if (pairing === undefined) return null
        const viewer = pairing.viewer === null ? null : { ...pairing.viewer }
        // Never the device's own value back (review of #279): see `Pairing`.
        return { pairing: id, expiresAt: pairing.expiresAt, viewer }
      }),

    confirm: (id, at) =>
      change<ConfirmResult>(at, (draft) => {
        const pairing = Object.hasOwn(draft.pairings, id) ? draft.pairings[id] : undefined
        if (pairing === undefined) return { result: 'unknown', then: 'keep' }
        const { viewer } = pairing
        // Only once the commitment is opened (KV-276): before then neither screen has a code.
        if (viewer === null || viewer.value === null) {
          return { result: 'not-revealed', then: 'keep' }
        }
        mayLetIn(draft)
        endPairing(draft, id, at)
        // Checked again here, on its own terms (review of #218): `join` checked when they
        // joined, but enrolling over a viewer already there would reset their stream and
        // drop their mailbox, and that should not rest on there being one pairing at a time.
        if (takenBy(draft, viewer)) return { result: 'key-in-use', then: 'refuse' }
        draft.viewers[viewer.key] = {
          receiveKey: viewer.receiveKey,
          enrolledAt: at,
          ackedThrough: 0,
          waiting: [],
          fetchedAt: [],
        }
        return { result: 'enrolled', then: 'write' }
      }),

    closePairing: (id, at) =>
      change(at, (draft) => {
        if (!Object.hasOwn(draft.pairings, id)) return { result: false, then: 'keep' }
        endPairing(draft, id, at)
        return { result: true, then: 'write' }
      }),
  }
}
