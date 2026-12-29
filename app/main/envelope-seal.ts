import { cardBytes, cardVoidBytes } from '@kinvue/core/sync/card'
import { endingBytes } from '@kinvue/core/sync/ending'
import { createHash } from 'node:crypto'
import sodium from 'libsodium-wrappers'
import {
  envelopeBytes,
  type EnvelopeContents,
  fitsSealed,
  linkInput,
  toSeal,
} from '@kinvue/core/sync/envelope'
import {
  type Envelope,
  isKey,
  type Keys,
  requestBytes,
  type SignedRequest,
} from '@kinvue/core/sync/protocol'

/**
 * Signing and sealing an envelope on the check-in device (KV-231), for the outbox to use
 * (#41), and signing its requests to the relay (KV-282). The bytes are core's
 * (`core/sync/envelope.ts`, `core/sync/protocol.ts`); this holds the library.
 *
 * **libsodium**, through `libsodium-wrappers`, pinned exactly: KV-33 chose its sealed box,
 * and "no home-made construction" rules out building one from parts. The caregiver client
 * runs the same package in its webview (#42), so the two sides are one implementation.
 * The standard build has no SHA-256, so the chain's link is taken with `node:crypto`, the
 * hash the relay already uses for a request's body (ARCHITECTURE.md, KV-231).
 *
 * Nothing here keeps a key. Where the device's secrets live is decided in ARCHITECTURE.md
 * and built with #40; this takes them for one call. It zeroes the JavaScript copy of the
 * private key it derives, and that is all it can zero: libsodium-wrappers copies every
 * input and output through its WebAssembly heap and frees them without zeroing, so the
 * seed and the derived key stay in that memory until something overwrites them (review
 * of #277). Writing into the heap from here to clear them would be a fix of our own inside
 * the library, so it is not done.
 */

/** The check-in device's two secrets, 32 bytes each. */
export interface DeviceSecrets {
  /** The Ed25519 seed its signing key pair is made from. */
  signSeed: Uint8Array
  /** The X25519 secret its receiving key is made from. */
  receiveSecret: Uint8Array
}

/** One envelope's place in a viewer's stream, and its record. */
export interface Entry {
  stream: number
  previous: string
  record: string
}

/** What was sealed, as the relay takes it, and the link the next envelope names. */
export interface Sealed {
  envelope: Envelope
  link: string
}

const SECRET_BYTES = 32

const ready = async (): Promise<typeof sodium> => {
  await sodium.ready
  return sodium
}

/**
 * By name, not by walking the object: a missing secret is refused here rather than by
 * libsodium, and a stored record with more fields than these two is still the secrets
 * (review of #277).
 */
function checkSecrets(secrets: DeviceSecrets): void {
  for (const name of ['signSeed', 'receiveSecret'] as const) {
    const secret: unknown = secrets[name]
    if (!(secret instanceof Uint8Array) || secret.length !== SECRET_BYTES) {
      throw new Error(`${name}: not ${SECRET_BYTES} bytes`)
    }
  }
}

/** The public keys the device's secrets make: what it is known by at the relay and to viewers. */
export async function publicKeys(secrets: DeviceSecrets): Promise<Keys> {
  checkSecrets(secrets)
  const lib = await ready()
  const pair = lib.crypto_sign_seed_keypair(secrets.signSeed)
  lib.memzero(pair.privateKey)
  return {
    key: Buffer.from(pair.publicKey).toString('base64url'),
    receiveKey: Buffer.from(lib.crypto_scalarmult_base(secrets.receiveSecret)).toString('base64url'),
  }
}

/**
 * An envelope's link: the SHA-256 of its signed text, in hex (core's `linkInput`). Throws
 * on contents that are not an envelope, as `linkInput` does.
 */
export const linkOf = (contents: EnvelopeContents): string =>
  createHash('sha256').update(linkInput(contents), 'utf8').digest('hex')

/**
 * Signs `entry` as an envelope to `viewer` and seals it to their receiving key. Throws,
 * rather than sealing something the viewer would refuse or the relay would not take: a
 * key that is not one, a stream or link out of shape or out of step with each other
 * (core's `envelopeProblem`), or a record too long to send.
 *
 * The viewer signed is `viewer.key` and nothing else: `entry` is read field by field, so
 * an outbox row that also carries a `viewer` cannot put a different one into the signed
 * text than the envelope is addressed and sealed to (review of #277).
 */
export async function sealEnvelope(
  secrets: DeviceSecrets,
  viewer: Keys,
  entry: Entry,
): Promise<Sealed> {
  checkSecrets(secrets)
  if (!isKey(viewer.receiveKey)) throw new Error('viewer: receiveKey not a key')
  const contents: EnvelopeContents = {
    viewer: viewer.key,
    stream: entry.stream,
    previous: entry.previous,
    record: entry.record,
  }
  const signed = Buffer.from(envelopeBytes(contents), 'utf8')
  if (!fitsSealed(signed.length)) throw new Error('record: too long to seal and send')

  const lib = await ready()
  const pair = lib.crypto_sign_seed_keypair(secrets.signSeed)
  try {
    const signature = lib.crypto_sign_detached(signed, pair.privateKey)
    const sealed = lib.crypto_box_seal(
      toSeal(signature, signed),
      Buffer.from(viewer.receiveKey, 'base64url'),
    )
    return {
      envelope: {
        viewer: viewer.key,
        stream: entry.stream,
        sealed: Buffer.from(sealed).toString('base64url'),
      },
      link: linkOf(contents),
    }
  } finally {
    lib.memzero(pair.privateKey)
  }
}

/** The device's Ed25519 signature over `text`, base64url. Not exported: see `signRequest`. */
async function signText(secrets: DeviceSecrets, text: string): Promise<string> {
  checkSecrets(secrets)
  const lib = await ready()
  const pair = lib.crypto_sign_seed_keypair(secrets.signSeed)
  try {
    const signed = Buffer.from(text, 'utf8')
    return Buffer.from(lib.crypto_sign_detached(signed, pair.privateKey)).toString('base64url')
  } finally {
    lib.memzero(pair.privateKey)
  }
}

/**
 * A request's signature, base64url as `HEADERS.signature` carries it (KV-282): the
 * device's Ed25519 key over `requestBytes`. Takes the request, not its text, so the
 * device's key signs only five things, each naming itself on its first line: a request, an
 * envelope (`sealEnvelope`), an ending (`signEnding`), a recovery card (`signCard`) and that
 * one is void (`signVoidCard`). None can be read as another.
 */
export const signRequest = (secrets: DeviceSecrets, request: SignedRequest): Promise<string> =>
  signText(secrets, requestBytes(request))

/**
 * That `viewer`'s sharing has ended, signed for their phone to check before it deletes what
 * it holds (KV-317). The relay hands it on, and cannot make one.
 */
export const signEnding = async (secrets: DeviceSecrets, viewer: string): Promise<string> =>
  signText(secrets, endingBytes(viewer))

/**
 * That the recovery card with this key may end this device's shares (KV-332), signed for the
 * viewers' phones to check on the day it does.
 */
export const signCard = async (secrets: DeviceSecrets, card: string): Promise<string> =>
  signText(secrets, cardBytes(card))

/** Whether `signature` is `key`'s over `text`. False, never a throw, for any that is not one. */
export async function signatureHolds(key: string, text: string, signature: string): Promise<boolean> {
  const lib = await ready()
  try {
    const [bytes, by] = [Buffer.from(signature, 'base64url'), Buffer.from(key, 'base64url')]
    return lib.crypto_sign_verify_detached(bytes, Buffer.from(text, 'utf8'), by)
  } catch {
    return false
  }
}

/** That the recovery card with this key is good for nothing more, for the same phones (KV-336). */
export const signVoidCard = async (secrets: DeviceSecrets, card: string): Promise<string> =>
  signText(secrets, cardVoidBytes(card))

/**
 * What signs the check-in device's requests to the relay: its public keys, a request's
 * signature (KV-282), a viewer's ending (KV-317), its recovery card (KV-332) and a void one
 * (KV-336). The key store hands one out over the secrets it holds (`DeviceKeyStore.signer`),
 * so the relay client signs without holding a secret of its own (review of #284).
 */
export interface DeviceSigner {
  keys(): Promise<Keys>
  sign(request: SignedRequest): Promise<string>
  /** That this viewer's sharing has ended, by their key. */
  signEnding(viewer: string): Promise<string>
  /** That a recovery card may end this device's shares, by its key. */
  signCard(card: string): Promise<string>
  /** That one no longer may, by its key. */
  signVoidCard(card: string): Promise<string>
}

/**
 * What seals the outbox's entries to their viewers (KV-304): `sealEnvelope` over the
 * secrets the key store holds, handed out by it (`DeviceKeyStore.sealer`) as the signer is,
 * so the outbox seals without holding a secret of its own.
 */
export interface DeviceSealer {
  seal(viewer: Keys, entry: Entry): Promise<Sealed>
}
