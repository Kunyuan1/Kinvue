import { isKey, isStream, MAX_SEALED_CHARS } from './protocol'

/**
 * An envelope's bytes (KV-231): what the check-in device signs, how each envelope links to
 * the one before, and how what it seals is laid out.
 *
 * KV-33 decided the construction. For each viewer the check-in device signs an envelope —
 * that viewer's id, the next number in their stream, the hash of the previous envelope,
 * and the record — and seals the signed envelope to them with a libsodium sealed box.
 * Here is exactly how, written once, because two apps build or check it with their own
 * code: the desktop seals (#41), the caregiver client opens (#42). If the two disagree by
 * a byte nothing verifies, and `vectors.ts` beside this file is what both run to show they
 * do not.
 *
 * **No cryptography here either**, as in `protocol.ts`: this gives the bytes, and whoever
 * holds the library signs, seals and hashes them. The library is libsodium on both apps,
 * and the hash is SHA-256 from the platform (ARCHITECTURE.md, KV-231).
 */

/**
 * The first line of what an envelope signs. The check-in device signs its requests to the
 * relay with the same key (`requestBytes`, whose first line is `PROTOCOL`), so the two
 * start differently and a signature over one can never pass as the other.
 */
export const ENVELOPE = 'kinvue-envelope/1'

/**
 * What the first envelope in a viewer's stream links to, since there is none before it:
 * SHA-256's length in hex, all zeros. No envelope's bytes hash to it.
 */
export const FIRST_LINK = '0'.repeat(64)

/** What one envelope says, before it is signed. */
export interface EnvelopeContents {
  /** The viewer's signing key: their id at the relay, and who this was sealed to. */
  viewer: string
  /** Its number in that viewer's stream, from 1: the relay's `Envelope.stream`, signed. */
  stream: number
  /**
   * The previous envelope's link (`linkInput`, hashed), or `FIRST_LINK` for stream 1. It
   * is what makes a dropped or reordered envelope show: the next one names what it follows.
   */
  previous: string
  /** The record, as the text it travels as. Opaque here: what it holds is #41's. */
  record: string
}

/**
 * The text an envelope is signed over, as UTF-8: one field per line, `ENVELOPE` first and
 * the record last. Every field is in it, so a signature cannot be moved to another viewer,
 * another place in the stream, or another history. The record is last because it is the
 * one field that may hold anything; the four lines before it are a key, a number and two
 * fixed-length hex strings, so where the record starts is never in doubt. Throws on
 * contents that are not an envelope (`envelopeProblem`), so nothing signs or links one.
 */
export function envelopeBytes(contents: EnvelopeContents): string {
  const problem = envelopeProblem(contents)
  if (problem !== null) throw new Error(problem)
  return [ENVELOPE, contents.viewer, String(contents.stream), contents.previous, contents.record]
    .join('\n')
}

/**
 * What an envelope's link is the SHA-256 of: its own signed text, as UTF-8. The next
 * envelope carries that hash, in lowercase hex, as `previous`. Each link covers the one
 * before it, so the chain behind any envelope is fixed by its signature.
 */
export const linkInput = (contents: EnvelopeContents): string => envelopeBytes(contents)

/** A link: a SHA-256 in lowercase hex. */
export const isLink = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)

/**
 * Why `contents` is not an envelope, or null if it is. Each field before the record has
 * one shape, none of which holds a line break, so none can move where the record starts.
 * And the link must agree with the stream: a chain restarted partway, or a first envelope
 * that names one before it, is refused where it is made, not left for the viewer's chain
 * check to find (review of #277).
 */
export function envelopeProblem(contents: EnvelopeContents): string | null {
  if (!isKey(contents.viewer)) return 'viewer: not a key'
  if (!isStream(contents.stream)) return 'stream: not a whole number from 1'
  if (!isLink(contents.previous)) return 'previous: not a link'
  const first = contents.previous === FIRST_LINK
  if (contents.stream === 1 && !first) return 'previous: stream 1 links to FIRST_LINK'
  if (contents.stream !== 1 && first) return 'previous: only stream 1 links to FIRST_LINK'
  if (typeof contents.record !== 'string') return 'record: not text'
  return null
}

/**
 * The contents of signed envelope text, or why it is not one: for the viewer's device,
 * once the signature has checked out. One spelling only — a stream number written `01`
 * is refused, not read as 1 — so two texts never mean the same envelope.
 */
export function readEnvelope(text: string): EnvelopeContents | string {
  const lines = text.split('\n')
  if (lines.length < 5) return 'envelope: fewer than five lines'
  const [tag, viewer = '', stream = '', previous = ''] = lines
  if (tag !== ENVELOPE) return `envelope: does not start ${ENVELOPE}`
  const number = Number(stream)
  if (String(number) !== stream) return 'stream: not a whole number from 1'
  const contents = { viewer, stream: number, previous, record: lines.slice(4).join('\n') }
  return envelopeProblem(contents) ?? contents
}

/** An Ed25519 signature's length, in bytes. */
export const SIGNATURE_BYTES = 64

/** What a sealed box adds to what it seals: an X25519 key and a MAC (`crypto_box_SEALBYTES`). */
export const SEAL_OVERHEAD_BYTES = 48

/**
 * What is sealed: the signature, then the signed text's bytes. Fixed-length first, so the
 * viewer's device splits them by position, with nothing in between to agree on.
 */
export function toSeal(signature: Uint8Array, signed: Uint8Array): Uint8Array {
  if (signature.length !== SIGNATURE_BYTES) {
    throw new Error(`a signature is ${SIGNATURE_BYTES} bytes, not ${signature.length}`)
  }
  const plain = new Uint8Array(SIGNATURE_BYTES + signed.length)
  plain.set(signature, 0)
  plain.set(signed, SIGNATURE_BYTES)
  return plain
}

/** What a sealed box opened to, split back into the signature and the signed text's bytes. */
export function fromSealed(
  plain: Uint8Array,
): { signature: Uint8Array; signed: Uint8Array } | null {
  if (plain.length <= SIGNATURE_BYTES) return null
  return { signature: plain.slice(0, SIGNATURE_BYTES), signed: plain.slice(SIGNATURE_BYTES) }
}

/** A sealed envelope's length in bytes, for signed text `signedLength` bytes long. */
export const sealedLength = (signedLength: number): number =>
  SEAL_OVERHEAD_BYTES + SIGNATURE_BYTES + signedLength

/** How many base64url characters, without padding, `bytes` bytes take. */
const base64urlChars = (bytes: number): number => Math.ceil((bytes * 4) / 3)

/**
 * The longest signed text, in bytes, whose sealed envelope the relay still takes
 * (`MAX_SEALED_CHARS`). The device checks against this before it seals, rather than
 * learning it from a refusal.
 */
export const MAX_SIGNED_BYTES = Math.floor((MAX_SEALED_CHARS * 3) / 4) - sealedLength(0)

/** Whether signed text `signedLength` bytes long seals into an envelope the relay takes. */
export const fitsSealed = (signedLength: number): boolean =>
  base64urlChars(sealedLength(signedLength)) <= MAX_SEALED_CHARS
