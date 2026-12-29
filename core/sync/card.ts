import { isKey, isObject, isSignature, MINUTE_MS } from './protocol'

/**
 * The recovery card (KV-33, KV-332): what is printed on it, and what is signed when it is
 * used. For the day the check-in device is lost, broken or stolen, and with it the only thing
 * that could end a share (T14). It can see who has access and end every share, and can
 * approve nobody.
 *
 * **The card is a code, and the code is a key.** Its characters hash to the seed of an Ed25519
 * key pair, made on whatever computer the code is typed into. The check-in device keeps no
 * copy, so whoever reads its files has no card; one lost is replaced by making another.
 *
 * **Two signatures make a card's ending**, and a phone checks both (`CardProof`):
 *
 * - the check-in device's, over the card's key (`cardBytes`): this card may end my shares. It
 *   travels with the ending, so a phone learns nothing of cards when it pairs, and takes
 *   one made in the place of another without having heard of it;
 * - the card's, over a viewer's key and the time it was used (`cardEndingBytes`). Made for
 *   every viewer at once, when the card is used, because it may never be seen again.
 *
 * **And a third, that it was used** (`cardUseBytes`), is the card's to the check-in device, which
 * makes no card void on the relay's word that one was (review of #339).
 *
 * **A fourth makes a card void** (`cardVoidBytes`, KV-336): the check-in device's, over the
 * key of one it replaced or cancelled. The relay hands it to every phone, and a phone that has
 * it takes nothing from that card again, whoever holds it and whoever runs the relay. Void by
 * its key, and not by a number or a time that says which card is the latest: those would have to
 * outlive a clock that moved and a relay restored from a backup, and wrong once, a phone would
 * refuse the card in the person's hand. So a card a phone was never told of is taken, as it has
 * to be: the device may have been lost as soon as it was made.
 *
 * **Never quietly.** Using it starts a wait of `CARD_WAIT_MS`, told to every viewer, which the
 * check-in device can cancel if it still exists: a card found and misused to cut the person
 * off alerts everyone instead (T2). The relay keeps the wait, and a phone keeps it again: the
 * time is signed, and no phone deletes before it.
 *
 * **No cryptography here**, as in `pairing.ts`: this gives the text and the reading of a
 * digest, and whoever holds the platform's library hashes and signs.
 */

/** How long after a card is used every share ends (KV-33): 72 hours. */
export const CARD_WAIT_MS = 72 * 60 * MINUTE_MS

/** The first line of what the check-in device signs to vouch for a card. */
export const CARD = 'kinvue-card/1'
/** The first line of what a card signs to end a viewer's sharing. */
export const CARD_ENDING = 'kinvue-card-ending/1'
/** The first line of what a card signs to say that it was used. */
export const CARD_USE = 'kinvue-card-use/1'
/** The first line of what the check-in device signs to say a card is void. */
export const CARD_VOID = 'kinvue-card-void/1'
/** The first line of what a card's signing seed is the SHA-256 of. */
export const CARD_SEED = 'kinvue-card-seed/1'
/** The first line of what a card's check characters are read from. */
export const CARD_CHECK = 'kinvue-card-check/1'

/** Crockford's base32, as a pairing's id is in: no I, L, O or U to misread. */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

/** A card's random characters: 130 bits, which nobody guesses and no relay can work back to. */
export const CARD_RANDOM_CHARS = 26
/** What follows them, to catch a mistyped one: 10 bits, so one mistake in 1024 gets by. */
export const CARD_CHECK_CHARS = 2
/** Both, as printed in groups of four. */
export const CARD_CHARS = CARD_RANDOM_CHARS + CARD_CHECK_CHARS
const GROUP = 4

/** One character from each byte: 256 is a multiple of 32, so each is as likely. */
const charactersOf = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => ALPHABET[byte % ALPHABET.length]).join('')

/** A new card's random part, from `CARD_RANDOM_CHARS` random bytes. */
export function cardRandom(bytes: Uint8Array): string {
  if (bytes.length !== CARD_RANDOM_CHARS) throw new Error(`a card is ${CARD_RANDOM_CHARS} random bytes`)
  return charactersOf(bytes)
}

/** What the check characters are read from the SHA-256 of, as UTF-8. */
export const cardCheckInput = (random: string): string => [CARD_CHECK, random].join('\n')

/** The check characters, from the SHA-256 of `cardCheckInput`. */
export const cardCheckOf = (digest: Uint8Array): string =>
  charactersOf(digest.subarray(0, CARD_CHECK_CHARS))

/** What a card's Ed25519 seed is the SHA-256 of, as UTF-8. */
export const cardSeedInput = (random: string): string => [CARD_SEED, random].join('\n')

/** A card's code as it is printed: `XXXX-XXXX-…`, seven groups of four. */
export const showCard = (random: string, check: string): string =>
  ((random + check).match(new RegExp(`.{1,${GROUP}}`, 'g')) ?? []).join('-')

/**
 * A code as typed from a card, in its two parts, or null when it has not the shape of one: in
 * either case, with any spaces or dashes, and the letters the alphabet leaves out read as the
 * digits they are mistaken for. Whoever hashes checks `check` against `cardCheckOf`.
 */
export function readCard(typed: string): { random: string; check: string } | null {
  const code = typed
    .replace(/[\s\p{Pd}]/gu, '')
    .toUpperCase()
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1')
  if (code.length !== CARD_CHARS || ![...code].every((c) => ALPHABET.includes(c))) return null
  return { random: code.slice(0, CARD_RANDOM_CHARS), check: code.slice(CARD_RANDOM_CHARS) }
}

/** The last time a `Date` can hold, less a card's wait, so that when one ends is a date too. */
const LAST_TIME = 8.64e15 - CARD_WAIT_MS

/** A time a screen can say: past the last, a `Date` is none and throws as it is written. */
const isTime = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= LAST_TIME

/** The text the check-in device signs to vouch for a card, as UTF-8. */
export function cardBytes(card: string): string {
  if (!isKey(card)) throw new Error('card: not a key')
  return [CARD, card].join('\n')
}

/** The text the check-in device signs to say a card is void, as UTF-8. */
export function cardVoidBytes(card: string): string {
  if (!isKey(card)) throw new Error('card: not a key')
  return [CARD_VOID, card].join('\n')
}

/** The text a card signs to say that it was used at `at`, for the check-in device, as UTF-8. */
export function cardUseBytes(at: number): string {
  if (!isTime(at)) throw new Error('card use: not a time')
  return [CARD_USE, String(at)].join('\n')
}

/** The text a card signs to end `viewer`'s sharing, having been used at `at`, as UTF-8. */
export function cardEndingBytes(viewer: string, at: number): string {
  if (!isKey(viewer)) throw new Error('card ending: not a key')
  if (!isTime(at)) throw new Error('card ending: not a time')
  return [CARD_ENDING, viewer, String(at)].join('\n')
}

/** That a card was used, as a viewer's phone is given it: all it needs to check that it may. */
export interface CardProof {
  /** The card's signing key. */
  card: string
  /** The check-in device's signature over `cardBytes`. */
  vouch: string
  /** When it was used, in milliseconds. */
  at: number
  /** The card's signature over `cardEndingBytes`, for this viewer. */
  ending: string
}

/** Whether `value` has a proof's shape. What it proves is whoever checks the signatures' to say. */
export const isCardProof = (value: unknown): value is CardProof =>
  isObject(value) &&
  isKey(value.card) &&
  isSignature(value.vouch) &&
  isTime(value.at) &&
  isSignature(value.ending)

/** A card that is good for nothing more, as a viewer's phone is told of it (KV-336). */
export interface VoidCard {
  /** The card's signing key. */
  card: string
  /** The check-in device's signature over `cardVoidBytes`. */
  signature: string
}

/** Whether `value` has that shape. Whether the device signed it is whoever checks it to say. */
export const isVoidCard = (value: unknown): value is VoidCard =>
  isObject(value) && isKey(value.card) && isSignature(value.signature)

/**
 * The most void cards a relay keeps and hands on, the newest: far more than a household makes,
 * and what bounds a mailbox. One dropped past it is still void to every phone that has asked since.
 */
export const MAX_VOID_CARDS = 100

/** When a card used at `at` ends every share. */
export const cardEndsAt = (at: number): number => at + CARD_WAIT_MS

/** POST /v1/card, by the check-in device: the card its shares may be ended with. */
export interface SetCard {
  card: string
  vouch: string
  /**
   * The card this takes the place of, with the device's signature that it is void (KV-336), or
   * null for none: refused when that is not the one there. So an ask whose answer was lost, sent
   * again after another card was made and printed, does not void it (review of #333).
   */
  replaces: VoidCard | null
}

/** POST /v1/card/use, by the card. */
export interface UseCard {
  at: number
  /** The card's signature over `cardUseBytes`, for the check-in device to check (KV-336). */
  signature: string
  /** The card's signature over `cardEndingBytes`, by viewer: every one there is. */
  endings: Record<string, string>
}

/** One viewer, as GET /v1/card gives them. The relay knows no names. */
export interface CardViewer {
  viewer: string
  enrolledAt: number
  /** When they were last handed something new, inside the access history's window, or null. */
  fetchedAt: number | null
}

/** GET /v1/card, by the check-in device or the card. */
export interface CardStanding {
  /** The card's key, or null: none was made, or it was cancelled. Used up, it is still given. */
  card: string | null
  /**
   * While one is in use: since when, and when every share ends. `signature` is the card's own that
   * it was (`cardUseBytes`), without which the check-in device does not cancel it: a relay could
   * say so of a card nobody used, and have the device make it void (review of #339). Null for one
   * used before a card signed that.
   */
  use: { at: number; endsAt: number; signature: string | null } | null
  viewers: CardViewer[]
}

/**
 * The most viewers a relay lets in: no household comes near, and a card signs for every one of
 * them in one request, so past what that has room for it could end nobody (review of #333).
 */
export const MAX_VIEWERS = 400

/**
 * The largest POST /v1/card/use the relay reads: room for `MAX_VIEWERS`. Only from the card, as
 * the check-in device's larger body is only its own (KV-226).
 */
export const MAX_CARD_BODY_BYTES = 64 * 1024

/** Why `value` is not a POST /v1/card body, or null when it is. */
export function checkSetCard(value: unknown): string | null {
  if (!isObject(value)) return 'card: not an object'
  if (!isKey(value.card)) return 'card: not a key'
  if (!isSignature(value.vouch)) return 'vouch: not a signature'
  if (value.replaces !== null && !isVoidCard(value.replaces)) return 'replaces: not a void card or null'
  return null
}

/** Why `value` is not a POST /v1/card/use body, or null when it is. */
export function checkUseCard(value: unknown): string | null {
  if (!isObject(value)) return 'use: not an object'
  if (!isTime(value.at)) return 'at: not a time'
  if (!isSignature(value.signature)) return 'signature: not a signature'
  if (!isObject(value.endings)) return 'endings: not an object'
  for (const [viewer, ending] of Object.entries(value.endings)) {
    if (!isKey(viewer) || !isSignature(ending)) return 'endings: not a key and a signature'
  }
  return null
}

/** Why `value` is not a GET /v1/card answer, or null when it is. */
export function checkCardStanding(value: unknown): string | null {
  if (!isObject(value)) return 'card: not an object'
  const { card, use, viewers } = value
  if (card !== null && !isKey(card)) return 'card: not a key'
  if (use !== null && !(isObject(use) && isTime(use.at) && use.endsAt === cardEndsAt(use.at))) {
    return 'use: not when it was used and when it ends'
  }
  if (use !== null && use.signature !== null && !isSignature(use.signature)) {
    return 'use: not signed'
  }
  if (use !== null && card === null) return 'use: of no card'
  if (!Array.isArray(viewers)) return 'viewers: not a list'
  for (const v of viewers as unknown[]) {
    if (!isObject(v) || !isKey(v.viewer) || !isTime(v.enrolledAt)) return 'viewers: not a viewer'
    if (v.fetchedAt !== null && !isTime(v.fetchedAt)) return 'viewers: not when they fetched'
  }
  return null
}
