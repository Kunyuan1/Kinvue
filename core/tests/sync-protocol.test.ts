import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  ANSWER_WAIT_MS,
  checkAck,
  checkEnrol,
  checkJoin,
  checkPairingValue,
  checkPostEnvelopes,
  checkPutBack,
  DELIVERY_RETENTION_MS,
  ENDED,
  ENROL_TOKEN_TTL_MS,
  ENVELOPE_RETENTION_MS,
  isKey,
  isNonce,
  isPairingId,
  JOIN_POLL_MS,
  isSignature,
  MAX_BODY_BYTES,
  MAX_ENVELOPES_PER_POST,
  MAX_POST_BYTES_AT_MIN_UPLINK,
  MAX_SEALED_CHARS,
  MAX_WAITING_PER_VIEWER,
  MIN_UPLINK_BITS_PER_SECOND,
  PAIRING_TTL_MS,
  requestBytes,
  REQUEST_TIMEOUT_MS,
  REQUEST_WINDOW_MS,
} from '@kinvue/core/sync/protocol'

const KEY = 'A'.repeat(43)
const DAY = 24 * 60 * 60 * 1000

describe('what KV-33 and KV-31 fixed, as the protocol holds it (KV-39)', () => {
  it('keeps an envelope 14 days and a fetch 30', () => {
    // KV-33: ciphertext until fetched, at most 14 days; delivery records for #31's 30.
    expect(ENVELOPE_RETENTION_MS).toBe(14 * DAY)
    expect(DELIVERY_RETENTION_MS).toBe(30 * DAY)
  })

  it('accepts a request within five minutes of the relay clock', () => {
    expect(REQUEST_WINDOW_MS).toBe(5 * 60 * 1000)
  })

  it('tells an ended viewer that sharing ended, and nothing else', () => {
    // KV-31: no date, no reason, no prompt to ask.
    expect(ENDED).toEqual({ status: 'ended' })
  })
})

describe('the bytes a request is signed over', () => {
  const request = { method: 'post', path: '/v1/ack', at: 1, nonce: 'n'.repeat(16), bodyHash: 'h' }

  it('names the protocol and every field, one per line', () => {
    expect(requestBytes(request).split('\n')).toEqual([
      'kinvue-relay/1',
      'POST',
      '/v1/ack',
      '1',
      'n'.repeat(16),
      'h',
    ])
  })

  it.each([
    ['method', { method: 'GET' }],
    ['path', { path: '/v1/envelopes' }],
    ['time', { at: 2 }],
    ['nonce', { nonce: 'm'.repeat(16) }],
    ['body', { bodyHash: 'g' }],
  ])('differ when the %s does, so a signature cannot be moved', (_what, change) => {
    expect(requestBytes({ ...request, ...change })).not.toBe(requestBytes(request))
  })
})

describe('keys, nonces and signatures', () => {
  it('reads a key as 32 bytes of base64url', () => {
    expect(isKey(KEY)).toBe(true)
    expect(isKey('A'.repeat(42))).toBe(false)
    expect(isKey('A'.repeat(42) + '=')).toBe(false)
    expect(isKey(`${'A'.repeat(42)}+`)).toBe(false)
    expect(isKey(null)).toBe(false)
  })

  it('reads one keypair under one spelling only (review of #216)', () => {
    // 43 characters carry 258 bits for a 256-bit key; the last one's low two bits are
    // spare. Allowed to vary, one key has four names, and a lookup by name misses three.
    const canonical = '3Y58F-UXL_AhxDeWCiU1wo3qehCnYrYaIfsFA7LGDeA'
    expect(isKey(canonical)).toBe(true)
    for (const last of ['B', 'C', 'D']) expect(isKey(canonical.slice(0, -1) + last)).toBe(false)
    expect(isKey(canonical.slice(0, -1) + 'E')).toBe(true)
  })

  it('agrees with decoding: every 32 bytes pass, and nothing that decodes elsewhere', () => {
    for (let i = 0; i < 500; i += 1) {
      const text = randomBytes(32).toString('base64url')
      expect(isKey(text), text).toBe(true)
      const variant = text.slice(0, -1) + (text.endsWith('A') ? 'B' : 'A')
      const roundTrip = Buffer.from(variant, 'base64url').toString('base64url')
      expect(isKey(variant), variant).toBe(roundTrip === variant)
    }
  })

  it('reads a nonce as 16 to 64 characters', () => {
    expect(isNonce('a'.repeat(15))).toBe(false)
    expect(isNonce('a'.repeat(16))).toBe(true)
    expect(isNonce('a'.repeat(64))).toBe(true)
    expect(isNonce('a'.repeat(65))).toBe(false)
  })

  it('reads a signature as 64 bytes of base64url', () => {
    expect(isSignature('a'.repeat(86))).toBe(true)
    expect(isSignature('a'.repeat(85))).toBe(false)
  })
})

describe('checkPostEnvelopes', () => {
  const envelope = { viewer: KEY, stream: 1, sealed: 'abc_-' }

  it('passes envelopes for viewers', () => {
    expect(checkPostEnvelopes({ envelopes: [envelope] })).toBeNull()
  })

  it.each([
    ['no list', {}, 'envelopes: not a list'],
    ['an empty list', { envelopes: [] }, 'envelopes: empty'],
    ['a viewer that is not a key', { envelopes: [{ ...envelope, viewer: 'x' }] }, 'viewer'],
    ['stream 0', { envelopes: [{ ...envelope, stream: 0 }] }, 'stream'],
    ['a fractional stream', { envelopes: [{ ...envelope, stream: 1.5 }] }, 'stream'],
    ['a stream as text', { envelopes: [{ ...envelope, stream: '1' }] }, 'stream'],
    ['an empty seal', { envelopes: [{ ...envelope, sealed: '' }] }, 'sealed'],
    ['a seal that is not base64url', { envelopes: [{ ...envelope, sealed: 'a+b' }] }, 'sealed'],
    [
      'a seal too long',
      { envelopes: [{ ...envelope, sealed: 'a'.repeat(MAX_SEALED_CHARS + 1) }] },
      'longer',
    ],
  ])('refuses %s', (_what, body, says) => {
    expect(checkPostEnvelopes(body)).toContain(says)
  })
})

describe('the limits on a post (review of #216)', () => {
  it('fit the largest post the envelope limits allow inside the body limit', () => {
    const sealedBytes = 'a'.repeat(MAX_SEALED_CHARS)
    const envelope = { viewer: KEY, stream: Number.MAX_SAFE_INTEGER, sealed: sealedBytes }
    const largest = { envelopes: Array.from({ length: MAX_ENVELOPES_PER_POST }, () => envelope) }
    expect(checkPostEnvelopes(largest)).toBeNull()
    expect(Buffer.byteLength(JSON.stringify(largest))).toBeLessThanOrEqual(MAX_BODY_BYTES)
  })

  it('send six weeks of one viewer’s check-ins in one post', () => {
    expect(MAX_ENVELOPES_PER_POST).toBeGreaterThanOrEqual(42)
  })

  it('refuses a post with more envelopes than that', () => {
    const envelope = { viewer: KEY, stream: 1, sealed: 'a' }
    const length = MAX_ENVELOPES_PER_POST + 1
    const tooMany = { envelopes: Array.from({ length }, () => envelope) }
    expect(checkPostEnvelopes(tooMany)).toBe(`envelopes: more than ${MAX_ENVELOPES_PER_POST}`)
  })
})

describe('what one mailbox may hold (review of #218)', () => {
  it('is stated in bytes as well as envelopes: 16 MiB', () => {
    // The figure the ceiling's comment gives: the two limits together, 16 MiB a viewer.
    expect(MAX_WAITING_PER_VIEWER * MAX_SEALED_CHARS).toBe(16 * 1024 * 1024)
  })
})

describe('the time a request may take (review of #218)', () => {
  it('keeps a request to a minute, for the routes strangers can reach', () => {
    expect(REQUEST_TIMEOUT_MS).toBe(60 * 1000)
  })

  it('has a client wait for an answer longer than the relay waits for a request (review of #284)', () => {
    // Equal, a request that arrived late in the relay's minute is carried out and its
    // answer abandoned.
    expect(ANSWER_WAIT_MS).toBeGreaterThan(REQUEST_TIMEOUT_MS)
  })

  it('has a waiting viewer ask its join again every 5 seconds at most (review of #285)', () => {
    // The device's wait for the reveal is sized by it (`REVEAL_WAIT_MS`).
    expect(JOIN_POLL_MS).toBe(5 * 1000)
  })

  it('names the post a slow line can send inside it, with room to spare', () => {
    const ms = (MAX_POST_BYTES_AT_MIN_UPLINK * 8 * 1000) / MIN_UPLINK_BITS_PER_SECOND
    expect(ms).toBeLessThan(REQUEST_TIMEOUT_MS)
    expect(MAX_POST_BYTES_AT_MIN_UPLINK).toBeLessThan(MAX_BODY_BYTES)
  })

  it('still lets a slow line send a catch-up post of ordinary check-ins whole', () => {
    // 64 envelopes of 8 KB each: a sealed record is a few KB, the pain note included.
    const ordinary = MAX_ENVELOPES_PER_POST * (8 * 1024 + 128)
    expect(ordinary).toBeLessThan(MAX_POST_BYTES_AT_MIN_UPLINK)
  })

  it('names a slow line, not a fast one', () => {
    expect(MIN_UPLINK_BITS_PER_SECOND).toBeLessThanOrEqual(512 * 1000)
  })
})

describe('letting someone in (KV-39)', () => {
  it('keeps a token 15 minutes and a pairing 10', () => {
    expect(ENROL_TOKEN_TTL_MS).toBe(15 * 60 * 1000)
    expect(PAIRING_TTL_MS).toBe(10 * 60 * 1000)
  })

  it('reads a pairing id as ten characters of Crockford base32', () => {
    expect(isPairingId('0123456789')).toBe(true)
    expect(isPairingId('ABCDEFGHJK')).toBe(true)
    // I, L, O and U are left out, so a code read aloud is not misheard.
    for (const letter of ['I', 'L', 'O', 'U']) {
      expect(isPairingId(`ABCDEFGHJ${letter}`)).toBe(false)
    }
    expect(isPairingId('abcdefghjk')).toBe(false)
    expect(isPairingId('ABCDEFGHJ')).toBe(false)
  })

  it('checks what the device enrols with', () => {
    expect(checkEnrol({ token: 'A'.repeat(22), receiveKey: KEY })).toBeNull()
    expect(checkEnrol({ token: 'short', receiveKey: KEY })).toContain('token')
    expect(checkEnrol({ token: 'A'.repeat(22), receiveKey: 'x' })).toContain('receiveKey')
    expect(checkEnrol(null)).not.toBeNull()
  })

  it('checks what a viewer joins with: its receiving key and its commitment (KV-276)', () => {
    const commitment = 'a'.repeat(64)
    expect(checkJoin({ receiveKey: KEY, commitment })).toBeNull()
    expect(checkJoin({ receiveKey: 'x', commitment })).toContain('receiveKey')
    expect(checkJoin({ receiveKey: KEY })).toContain('commitment')
    expect(checkJoin({ receiveKey: KEY, commitment: 'A'.repeat(64) })).toContain('commitment')
    expect(checkJoin({ receiveKey: KEY, commitment: 'a'.repeat(63) })).toContain('commitment')
    expect(checkJoin([])).not.toBeNull()
  })

  it('checks a side’s value: 32 bytes, as a key is written (KV-276)', () => {
    const value = randomBytes(32).toString('base64url')
    expect(checkPairingValue({ value })).toBeNull()
    expect(checkPairingValue({ value: randomBytes(31).toString('base64url') })).toContain('value')
    expect(checkPairingValue({ value: 'a'.repeat(64) })).toContain('value')
    expect(checkPairingValue({})).toContain('value')
    expect(checkPairingValue(null)).not.toBeNull()
  })
})

describe('checkPutBack', () => {
  const receiveKey = 'A'.repeat(43)

  it.each([0, 1, 41])('passes a viewer who has %j', (ackedThrough) => {
    expect(checkPutBack({ receiveKey, ackedThrough })).toBeNull()
  })

  it.each([
    [{ receiveKey }],
    [{ receiveKey, ackedThrough: -1 }],
    [{ receiveKey, ackedThrough: 1.5 }],
    [{ receiveKey, ackedThrough: '1' }],
    [{ receiveKey: 'x', ackedThrough: 0 }],
    [{ ackedThrough: 0 }],
    [null],
    [[]],
  ])('refuses %j', (body) => {
    expect(checkPutBack(body)).not.toBeNull()
  })
})

describe('checkAck', () => {
  it('passes a stream number', () => {
    expect(checkAck({ through: 3 })).toBeNull()
  })

  it.each([[{}], [{ through: 0 }], [{ through: -1 }], [null], [[]]])('refuses %j', (body) => {
    expect(checkAck(body)).not.toBeNull()
  })
})
