import { createHash } from 'node:crypto'
import sodium from 'libsodium-wrappers'
import {
  envelopeBytes,
  type EnvelopeContents,
  fitsSealed,
  isLink,
  linkInput,
  toSeal,
} from '@kinvue/core/sync/envelope'
import { type Envelope, isKey, isStream, type Keys } from '@kinvue/core/sync/protocol'

/**
 * Signing and sealing an envelope on the check-in device (KV-231), for the outbox to use
 * (#41). The bytes are core's (`core/sync/envelope.ts`); this holds the library.
 *
 * **libsodium**, through `libsodium-wrappers`, pinned exactly: KV-33 chose its sealed box,
 * and "no home-made construction" rules out building one from parts. The caregiver client
 * runs the same package in its webview (#42), so the two sides are one implementation.
 * The standard build has no SHA-256, so the chain's link is taken with `node:crypto`, the
 * hash the relay already uses for a request's body (ARCHITECTURE.md, KV-231).
 *
 * Nothing here keeps a key. Where the device's secrets live is decided in ARCHITECTURE.md
 * and built with #40; this takes them for one call and wipes what it derives from them.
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

function checkSecrets(secrets: DeviceSecrets): void {
  for (const [name, secret] of Object.entries(secrets)) {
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

/** An envelope's link: the SHA-256 of its signed text, in hex (core's `linkInput`). */
export const linkOf = (contents: EnvelopeContents): string =>
  createHash('sha256').update(linkInput(contents), 'utf8').digest('hex')

/**
 * Signs `entry` as an envelope to `viewer` and seals it to their receiving key. Throws,
 * rather than sealing something the viewer would refuse or the relay would not take: a
 * key that is not one, a stream or link out of shape, or a record too long to send.
 */
export async function sealEnvelope(
  secrets: DeviceSecrets,
  viewer: Keys,
  entry: Entry,
): Promise<Sealed> {
  checkSecrets(secrets)
  if (!isKey(viewer.key) || !isKey(viewer.receiveKey)) throw new Error('viewer: not a key')
  if (!isStream(entry.stream)) throw new Error('stream: not a whole number from 1')
  if (!isLink(entry.previous)) throw new Error('previous: not a link')
  const contents: EnvelopeContents = { viewer: viewer.key, ...entry }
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
