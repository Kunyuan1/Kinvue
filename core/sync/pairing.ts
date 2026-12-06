import type { Keys } from './protocol'

/**
 * A pairing's bytes (KV-276): what the viewer commits to, what the code both screens show
 * is derived from, and how it is shown.
 *
 * KV-33 has the code derived from all four public keys, so a relay that swapped one is
 * caught when the two screens are compared. With the keys alone, a short code catches
 * nothing: the relay sees both sides' keys before either code is shown, and can make key
 * pairs until two codes match, in seconds for six digits. So each side adds a random
 * value, and the exchange commits before it reveals (`protocol.ts` has the order). The
 * relay must then fix what it hands each side before it learns the other side's value,
 * which leaves it one guess at `CODE_DIGITS` digits' odds per pairing the household opens.
 * Bluetooth's numeric comparison and ZRTP are built the same way.
 *
 * **No cryptography here**, as in `protocol.ts` and `envelope.ts`: this gives the text,
 * and whoever holds the platform's SHA-256 hashes it — `node:crypto` on the desktop and the
 * relay, WebCrypto on the phone (ARCHITECTURE.md, KV-231). The randomness is theirs too.
 */

/** The first line of what a commitment is over. */
export const COMMIT = 'kinvue-pairing-commit/1'

/**
 * The first line of what the code is derived from. Neither first line is another's —
 * not an envelope's, a request's or a commitment's — so no hash taken for one can stand
 * for another.
 */
export const CODE = 'kinvue-pairing-code/1'

/** What the joining viewer commits to: this pairing, its keys and its random value. */
export interface Commitment {
  pairing: string
  viewer: Keys
  value: string
}

/**
 * The text a commitment is the SHA-256 of, as UTF-8, sent in lowercase hex. The pairing's
 * id is in it, so a commitment made for one pairing opens no other; the viewer's keys are,
 * so the value it reveals is bound to the keys it joined with. The device's keys are not:
 * the viewer has not been given them when it commits.
 */
export const commitmentInput = (c: Commitment): string =>
  [COMMIT, c.pairing, c.viewer.key, c.viewer.receiveKey, c.value].join('\n')

/** Everything the code is derived from. */
export interface CodeInput {
  pairing: string
  device: Keys
  viewer: Keys
  /** The device's random value, as the viewer was given it before it revealed. */
  deviceValue: string
  /** The viewer's random value, as revealed and checked against its commitment. */
  viewerValue: string
}

/**
 * The text the code is derived from: the SHA-256 of it, as UTF-8, read by `codeOf`. All
 * four keys and both values, each in its place: a key swapped, or a value either side
 * did not choose, gives another code.
 */
export const codeInput = (c: CodeInput): string =>
  [
    CODE,
    c.pairing,
    c.device.key,
    c.device.receiveKey,
    c.viewer.key,
    c.viewer.receiveKey,
    c.deviceValue,
    c.viewerValue,
  ].join('\n')

/**
 * How many digits the code is: one guess in a million per pairing, for a relay in the
 * middle. Digits rather than words, so it is read aloud the same in any language and
 * needs no word list kept in step on two apps. The length, and what it buys, is decided
 * in ARCHITECTURE.md (KV-276).
 */
export const CODE_DIGITS = 6

const CODE_SPACE = BigInt(10 ** CODE_DIGITS)

/**
 * The code, as `CODE_DIGITS` digits with leading zeros, from the SHA-256 of `codeInput`:
 * its first 8 bytes, big-endian, modulo a million. 2^64 is not a multiple of a million, so
 * the lowest codes are a little likelier; by about one part in 10^13, nothing a guess can
 * use.
 */
export function codeOf(digest: Uint8Array): string {
  if (digest.length !== 32) throw new Error(`a SHA-256 is 32 bytes, not ${digest.length}`)
  const first = new DataView(digest.buffer, digest.byteOffset, 8).getBigUint64(0)
  return (first % CODE_SPACE).toString().padStart(CODE_DIGITS, '0')
}

/** A code as `codeOf` gives it: exactly `CODE_DIGITS` digits. */
const IS_CODE = new RegExp(`^\\d{${CODE_DIGITS}}$`)

/** Where a code is split on screen: in half, the longer half first should it be odd. */
const SPLIT_AT = Math.ceil(CODE_DIGITS / 2)

/**
 * The code as a screen shows it and a person reads it: in two halves, `123 456`. Split
 * from `CODE_DIGITS`, so a change to it cannot show a lopsided `123 45678` (review of #279).
 */
export function showCode(code: string): string {
  if (!IS_CODE.test(code)) throw new Error(`a code is ${CODE_DIGITS} digits`)
  return `${code.slice(0, SPLIT_AT)} ${code.slice(SPLIT_AT)}`
}
