import sodium from 'libsodium-wrappers'
import {
  type EnvelopeContents,
  fromSealed,
  readEnvelope,
} from '@kinvue/core/sync/envelope'
import {
  isKey,
  type Keys,
  requestBytes,
  type SignedRequest,
} from '@kinvue/core/sync/protocol'

/**
 * The phone's cryptography (KV-315): the same libsodium the check-in device seals with
 * (KV-231), pinned to the same release, and the platform's SHA-256 through WebCrypto, which
 * the standard build of libsodium does not have. The bytes are core's; `core/sync/vectors.ts`
 * is what both ends run to show they agree on them.
 */

/** A pairing's two secrets, 32 bytes each, base64url: what the phone is to one household. */
export interface Secrets {
  /** The Ed25519 seed its signing key is made from. */
  signSeed: string
  /** The X25519 secret its check-ins are sealed to. */
  receiveSecret: string
}

const ready = async (): Promise<typeof sodium> => {
  await sodium.ready
  return sodium
}

const encode = (bytes: Uint8Array): string =>
  sodium.to_base64(bytes, sodium.base64_variants.URLSAFE_NO_PADDING)

/** Throws unless `text` is base64url without padding, spelled the one way that encodes it. */
const decode = (text: string): Uint8Array =>
  sodium.from_base64(text, sodium.base64_variants.URLSAFE_NO_PADDING)

/** 32 fresh random bytes, base64url: a secret, or a pairing's value (KV-276). */
export async function random32(): Promise<string> {
  await ready()
  return encode(crypto.getRandomValues(new Uint8Array(32)))
}

/** A request's nonce: 16 fresh random bytes, base64url. */
export async function freshNonce(): Promise<string> {
  await ready()
  return encode(crypto.getRandomValues(new Uint8Array(16)))
}

/**
 * Fresh secrets, for one pairing and never another. The relay knows a viewer by key and
 * takes each key once, an ended viewer's included, so a phone that follows two people, or
 * is approved again after being removed, is a new viewer each time.
 */
export const newSecrets = async (): Promise<Secrets> => ({
  signSeed: await random32(),
  receiveSecret: await random32(),
})

/** The public keys the secrets make: what the relay and the check-in device know it by. */
export async function publicKeys(secrets: Secrets): Promise<Keys> {
  const lib = await ready()
  const seed = decode(secrets.signSeed)
  const secret = decode(secrets.receiveSecret)
  try {
    const pair = lib.crypto_sign_seed_keypair(seed)
    lib.memzero(pair.privateKey)
    return {
      key: encode(pair.publicKey),
      receiveKey: encode(lib.crypto_scalarmult_base(secret)),
    }
  } finally {
    lib.memzero(seed)
    lib.memzero(secret)
  }
}

/**
 * A request's signature, as `HEADERS.signature` carries it. The phone signs nothing else:
 * it takes the request, not text, so no caller can have it sign anything a request is not.
 */
export async function signRequest(secrets: Secrets, request: SignedRequest): Promise<string> {
  const lib = await ready()
  const seed = decode(secrets.signSeed)
  const pair = lib.crypto_sign_seed_keypair(seed)
  lib.memzero(seed)
  try {
    return encode(lib.crypto_sign_detached(utf8(requestBytes(request)), pair.privateKey))
  } finally {
    lib.memzero(pair.privateKey)
  }
}

/** Text as UTF-8. */
export const utf8 = (text: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(text)

/** SHA-256 of `text` as UTF-8. */
export const sha256 = async (text: string): Promise<Uint8Array> =>
  new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(text)))

/** SHA-256 of `text` as UTF-8, in lowercase hex: a body's hash, a commitment, a link. */
export const sha256Hex = async (text: string): Promise<string> =>
  Array.from(await sha256(text), (byte) => byte.toString(16).padStart(2, '0')).join('')

/** Whether `signature` is `key`'s over `signed`. False, never a throw, for one out of shape. */
export async function signatureHolds(key: string, signed: string, signature: string): Promise<boolean> {
  const lib = await ready()
  try {
    return lib.crypto_sign_verify_detached(decode(signature), utf8(signed), decode(key))
  } catch {
    return false
  }
}

/**
 * `text` sealed under `key` (32 bytes, base64url), for this phone's own storage: libsodium's
 * secretbox, with a fresh nonce in front. Without the key it is noise, and a changed byte
 * does not open.
 */
export async function sealForStorage(key: string, text: string): Promise<string> {
  const lib = await ready()
  const nonce = crypto.getRandomValues(new Uint8Array(lib.crypto_secretbox_NONCEBYTES))
  const secret = decode(key)
  try {
    const box = lib.crypto_secretbox_easy(utf8(text), nonce, secret)
    const sealed = new Uint8Array(nonce.length + box.length)
    sealed.set(nonce)
    sealed.set(box, nonce.length)
    return encode(sealed)
  } finally {
    lib.memzero(secret)
  }
}

/** The text `sealForStorage` sealed under `key`, or null when it is not that. */
export async function openFromStorage(key: string, sealed: string): Promise<string | null> {
  const lib = await ready()
  const secret = decode(key)
  try {
    const bytes = decode(sealed)
    const nonce = bytes.subarray(0, lib.crypto_secretbox_NONCEBYTES)
    const box = bytes.subarray(lib.crypto_secretbox_NONCEBYTES)
    const text = lib.crypto_secretbox_open_easy(box, nonce, secret)
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(text)
  } catch {
    return null
  } finally {
    lib.memzero(secret)
  }
}

/** An envelope as the phone holds it: exactly what was signed, and the signature over it. */
export interface Signed {
  /** The signed text (`envelopeBytes`). */
  signed: string
  /** The check-in device's signature over it, base64url. */
  signature: string
}

/** Why a sealed envelope is not one the check-in device sent this phone. */
export type NotOpened =
  /** It does not open with this phone's key, or what it holds is not a signed envelope. */
  | 'unopened'
  /** It opens, and the signature is not the check-in device's. */
  | 'unsigned'

/**
 * Opens an envelope sealed to this phone and checks who signed it. **Anyone who knows the
 * phone's public key can seal to it**, the relay among them, so opening proves nothing: the
 * signature, over the exact bytes that came out, is what says the check-in device sent it.
 *
 * The bytes are read as UTF-8 strictly, and a leading byte-order mark is kept: a decoder
 * that repaired or dropped a byte would give text whose hash is not the envelope's.
 */
export async function openEnvelope(
  secrets: Secrets,
  receiveKey: string,
  deviceKey: string,
  sealed: string,
): Promise<{ envelope: Signed; contents: EnvelopeContents } | NotOpened> {
  if (!isKey(deviceKey) || !isKey(receiveKey)) throw new Error('not a key')
  const lib = await ready()
  const secret = decode(secrets.receiveSecret)
  let envelope: Signed
  let contents: EnvelopeContents | string
  try {
    const plain = lib.crypto_box_seal_open(decode(sealed), decode(receiveKey), secret)
    const parts = fromSealed(plain)
    if (parts === null) return 'unopened'
    const signed = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(parts.signed)
    envelope = { signed, signature: encode(parts.signature) }
    contents = readEnvelope(signed)
  } catch {
    return 'unopened'
  } finally {
    lib.memzero(secret)
  }
  if (!(await signatureHolds(deviceKey, envelope.signed, envelope.signature))) return 'unsigned'
  // Signed by the device and still not an envelope: nothing it makes is (`envelopeBytes`).
  if (typeof contents === 'string') return 'unopened'
  return { envelope, contents }
}
