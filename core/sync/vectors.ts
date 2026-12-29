/**
 * Test vectors for the envelope, the signatures (KV-231) and pairing (KV-276): fixed keys,
 * two envelopes in one viewer's stream, one request and one pairing, with what each must
 * come to.
 *
 * Every app that signs, seals, opens or checks runs these, with its own library: the
 * desktop (`app/tests/envelope-seal.test.ts`), the relay (`relay/tests/vectors.test.ts`),
 * core itself for the bytes and the links (`core/tests/envelope.test.ts`), and the
 * caregiver client when it is built (#42). Ed25519 signatures are deterministic, so a
 * signature here is the only right one; a sealed box is not (a fresh key each time), so
 * for those only the length is fixed, and that what is sealed opens to the signature and
 * the signed text.
 *
 * Computed once with libsodium 0.8.4 and `node:crypto`, and written here as literals: a
 * vector computed by the code it checks would agree with any mistake in it.
 *
 * **These private keys are public.** Counting bytes, so anyone can see they were never
 * anyone's. Nothing may use them outside a test, and lint holds that: `kinvue/test-vectors`
 * in eslint.config.mjs refuses this module anywhere but under `tests/` (review of #277).
 */

/** One side's keys: the two secrets in hex, and the public keys they make. */
export interface VectorKeys {
  /** The Ed25519 seed: libsodium's `crypto_sign_seed_keypair` takes it, Node as PKCS#8. */
  signSeed: string
  /** The X25519 secret, used as it is: the public key is `crypto_scalarmult_base` of it. */
  receiveSecret: string
  key: string
  receiveKey: string
}

export interface EnvelopeVector {
  stream: number
  previous: string
  record: string
  /** The signed text, line by line: `envelopeBytes` must join to exactly these. */
  lines: string[]
  /** The signed text's length in UTF-8 bytes. */
  signedLength: number
  /** The device's Ed25519 signature over the signed text, base64url. */
  signature: string
  /** SHA-256 of the signed text, hex: the next envelope's `previous`. */
  link: string
  /** The sealed box's length in bytes. */
  sealedLength: number
}

export const DEVICE: VectorKeys = {
  signSeed: '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f',
  receiveSecret: '202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f',
  key: 'A6EHv_POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbg',
  receiveKey: 'NYBy1jZYgNGu6jKa35EhODhR7SGijjt16WXQ0s0WYlQ',
}

export const VIEWER: VectorKeys = {
  signSeed: '404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f',
  receiveSecret: '606162636465666768696a6b6c6d6e6f707172737475767778797a7b7c7d7e7f',
  key: 'JUO5L_EJVRFHatyDadtt3JM2ZaEZeN2hQE7hBmypVZ0',
  receiveKey: 'Z13VdO13iTELPS52gfN5C0ZsdzsVIf7PNld5WDcepS8',
}

const FIRST_RECORD =
  '{"kind":"check-in","at":"2026-12-01T09:14:00Z","verdict":"normal","note":"slept well — a walk after lunch"}'
const SECOND_RECORD = '{"kind":"check-in","at":"2026-12-02T09:02:00Z","verdict":"elevated"}'
const FIRST_LINK = '0000000000000000000000000000000000000000000000000000000000000000'
const LINK_ONE = 'daef7554e7c9d4873199a9b1f531e2ec831c4f7910dfc0ee3cd72ec4062f71e1'

/**
 * Stream 1 and 2 of `VIEWER`'s stream, signed by `DEVICE`. The first record holds an em
 * dash, three bytes in UTF-8, so a length counted in characters is caught.
 */
export const ENVELOPES: [EnvelopeVector, EnvelopeVector] = [
  {
    stream: 1,
    previous: FIRST_LINK,
    record: FIRST_RECORD,
    lines: ['kinvue-envelope/1', VIEWER.key, '1', FIRST_LINK, FIRST_RECORD],
    signedLength: 238,
    signature:
      'jqjUnkK6Ukb21MEBGbCRIhuUyb7NNnvcH2ImiYyXJ4cfgSmKfqNRj2i0GnSM9SYlflGPyy4XonbQx4uia4rfAw',
    link: LINK_ONE,
    sealedLength: 350,
  },
  {
    stream: 2,
    previous: LINK_ONE,
    record: SECOND_RECORD,
    lines: ['kinvue-envelope/1', VIEWER.key, '2', LINK_ONE, SECOND_RECORD],
    signedLength: 197,
    signature:
      'lMlrC2fF3H_S00JtqOObfEFT3PrsByX04N9E03vVq9mVIpK5T6v2n2G6tKqSysMRBQ1xJR0E_ib4mbpXXENYDg',
    link: '2b57f1761077bab6d2de51ff60556b4ad59aea39d3827be9c4e0abe4ce1dd103',
    sealedLength: 309,
  },
]

/**
 * A request `DEVICE` signs to the relay, which the relay checks with `node:crypto`: the
 * one place a libsodium signature meets another library's check.
 */
export const REQUEST = {
  request: {
    method: 'POST',
    path: '/v1/envelopes',
    at: 1764580440000,
    nonce: 'bm9uY2Utbm9uY2Utbm9uY2U',
    bodyHash: '00e117c0b667aec6c72af889a903c201cc31fb23c947b7c9509aee634eff89c9',
  },
  /** The body `bodyHash` is the SHA-256 of. */
  body: '{"envelopes":[]}',
  signature:
    'D-_RM4o6-1NA9--kShjGRgLsHPOYYeZKobqlAUEIf6uNQ89Tv1bHlKCrlAyiTUK3hsl4LGwxvlZ1wlJ5cTi-AA',
}

/**
 * `DEVICE` ending `VIEWER`'s sharing (KV-317): the device signs it, the relay checks it, and
 * the phone checks it again. Signed with `node:crypto` and with libsodium, which agree.
 */
export const VIEWER_ENDED = {
  lines: ['kinvue-ending/1', VIEWER.key],
  signature:
    'xG70BG6jbeMvzdQr432a3-b2aP4rGLffLaqyURVr0L22dPuBbcuZOu6t2PQgl-rOji-yuMUbx1w9zCv-uZDEDQ',
}

/**
 * A recovery card `DEVICE` made, and used to end `VIEWER`'s sharing (KV-332): its characters
 * are the first 26 of the alphabet, so anyone can see it was never anyone's. The hashes are
 * from `node:crypto` and Python's hashlib, the signatures from `node:crypto` and libsodium,
 * and each pair agrees.
 */
export const CARD_USED = {
  shown: '0123-4567-89AB-CDEF-GHJK-MNPQ-RS0V',
  random: '0123456789ABCDEFGHJKMNPQRS',
  check: '0V',
  /** SHA-256 of `cardSeedInput`, hex. */
  seed: '5f11187aa2d38edcfff4647c73b6693e1e8ed0b083a9622fb73927c9e00a8979',
  vouchLines: ['kinvue-card/1', '1tWpbItxxHOpQSJT9Kxb-lw13ZYDGEG5pjF0NN1ilKA'],
  endingLines: ['kinvue-card-ending/1', VIEWER.key, '1764580440000'],
  /** What the relay hands `VIEWER`: `DEVICE`'s signature, then the card's. */
  proof: {
    card: '1tWpbItxxHOpQSJT9Kxb-lw13ZYDGEG5pjF0NN1ilKA',
    vouch: 'HOC3LrMPSQXIJszCTtw63giQbAp5tiwLaChU75xXjJ3wbSQNZlFjJ5XPYm6YiDTN9K2DfIStoD9n15stbQg7Cg',
    at: 1764580440000,
    ending: 'vAi2cuC8la3q0VEAy4JcFRyb-Xqe0TKPWTQ8_IzXa559TVIrx2jNkc8TPhTJ1Z4oxFKZWf_Ou4RFaR6JhO9QDA',
  },
  /** What the card signs for `DEVICE`, which cancels no use without it (KV-336). */
  useLines: ['kinvue-card-use/1', '1764580440000'],
  useSignature:
    '_jP-ROdt7lJU1J295OiLLZ0f95Firq_EHqqJHC8uIoTl3A9L7HfT4PNITrGdHGin7yXV9JWr436F81CK-qqvDA',
  voidLines: ['kinvue-card-void/1', '1tWpbItxxHOpQSJT9Kxb-lw13ZYDGEG5pjF0NN1ilKA'],
  /** What the relay hands `VIEWER` once `DEVICE` has replaced or cancelled it (KV-336). */
  voidCard: {
    card: '1tWpbItxxHOpQSJT9Kxb-lw13ZYDGEG5pjF0NN1ilKA',
    signature:
      'XObRnDCr7Z9NTie52r2UOX-JI0qCNUvF_v16PFCqkJ2Y8qLPsBF8X-xfEzbctMSiytKom0gQSlhamXM78GUYCQ',
  },
}

/**
 * A pairing between `DEVICE` and `VIEWER` (KV-276): each side's random value, the viewer's
 * commitment and the code both screens show. Computed with `node:crypto` and checked with
 * a second implementation (Python's hashlib) before being written here. The values are
 * 32 counting bytes each, so anyone can see they were never chosen at random.
 */
export const PAIRING = {
  pairing: '7KM3QXR9D2',
  /** Bytes 0x80 to 0x9f. */
  deviceValue: 'gIGCg4SFhoeIiYqLjI2Oj5CRkpOUlZaXmJmam5ydnp8',
  /** Bytes 0xa0 to 0xbf. */
  viewerValue: 'oKGio6SlpqeoqaqrrK2ur7CxsrO0tba3uLm6u7y9vr8',
  /** SHA-256 of `commitmentInput`, hex. */
  commitment: '8e793864bfa5ab51d88fc3ec9cc98a65461c1e0d71ceae5037f33c26c792048b',
  /** SHA-256 of `codeInput`, hex: what `codeOf` reads. */
  codeDigest: '6a989e2e0bb65b3decff6bc2a5163a1e0f64e2fd70878d4627e34df52265bbb6',
  code: '565437',
  shown: '565 437',
}
