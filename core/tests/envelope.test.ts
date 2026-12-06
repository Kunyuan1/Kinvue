import { createHash, createPrivateKey, createPublicKey } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  ENVELOPE,
  envelopeBytes,
  type EnvelopeContents,
  FIRST_LINK,
  fitsSealed,
  fromSealed,
  linkInput,
  MAX_SIGNED_BYTES,
  readEnvelope,
  sealedLength,
  SIGNATURE_BYTES,
  toSeal,
} from '@kinvue/core/sync/envelope'
import { MAX_SEALED_CHARS, requestBytes } from '@kinvue/core/sync/protocol'
import { DEVICE, ENVELOPES, REQUEST, VIEWER, type VectorKeys } from '@kinvue/core/sync/vectors'

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')
const contentsOf = (v: (typeof ENVELOPES)[number]): EnvelopeContents => ({
  viewer: VIEWER.key,
  stream: v.stream,
  previous: v.previous,
  record: v.record,
})

describe('the test vectors themselves (KV-231)', () => {
  // The keys are checked with node:crypto, not the libsodium they were made with, so the
  // vectors do not rest on one library agreeing with itself.
  const PKCS8 = { sign: '302e020100300506032b657004220420', receive: '302e020100300506032b656e04220420' }
  const publicOf = (prefix: string, secret: string): string =>
    createPublicKey(
      createPrivateKey({ key: Buffer.from(prefix + secret, 'hex'), format: 'der', type: 'pkcs8' }),
    )
      .export({ format: 'der', type: 'spki' })
      .subarray(12)
      .toString('base64url')

  it.each([
    ['the device', DEVICE],
    ['the viewer', VIEWER],
  ] as [string, VectorKeys][])('give %s public keys its secrets make', (_who, keys) => {
    expect(publicOf(PKCS8.sign, keys.signSeed)).toBe(keys.key)
    expect(publicOf(PKCS8.receive, keys.receiveSecret)).toBe(keys.receiveKey)
  })
})

describe('what an envelope signs (KV-231)', () => {
  it.each(ENVELOPES)('joins stream $stream to exactly the vector’s lines', (v) => {
    expect(envelopeBytes(contentsOf(v))).toBe(v.lines.join('\n'))
    expect(Buffer.byteLength(envelopeBytes(contentsOf(v)), 'utf8')).toBe(v.signedLength)
  })

  it('starts differently from what a request signs, so one signature cannot pass as the other', () => {
    expect(ENVELOPE).not.toBe(requestBytes(REQUEST.request).split('\n')[0])
    expect(typeof readEnvelope(requestBytes(REQUEST.request))).toBe('string')
  })

  it.each([
    ['viewer', { viewer: DEVICE.key }],
    ['stream', { stream: 3 }],
    ['previous', { previous: 'f'.repeat(64) }],
    ['record', { record: '{}' }],
  ])('signs the %s, so a signature cannot be moved off it', (_field, change) => {
    const contents = contentsOf(ENVELOPES[1])
    expect(envelopeBytes({ ...contents, ...change })).not.toBe(envelopeBytes(contents))
  })

  // Nothing signs or links contents it would write ambiguously, or a chain that restarts
  // partway (review of #277): `linkInput` is the same text, so the link refuses them too.
  it.each([
    ['a viewer holding a line break', { viewer: `${VIEWER.key}\nx` }, 'viewer'],
    ['stream 0', { stream: 0 }, 'stream'],
    ['a stream that is not whole', { stream: 1.5 }, 'stream'],
    ['a link holding a line break', { previous: `${'0'.repeat(63)}\n` }, 'previous: not a link'],
    ['stream 1 linking to an envelope', { stream: 1 }, 'stream 1 links to FIRST_LINK'],
    ['a later stream linking to nothing', { previous: FIRST_LINK }, 'only stream 1'],
  ])('refuses to write %s', (_what, change, says) => {
    const contents = { ...contentsOf(ENVELOPES[1]), ...change }
    expect(() => envelopeBytes(contents)).toThrow(says)
    expect(() => linkInput(contents)).toThrow(says)
  })
})

describe('the chain (KV-231)', () => {
  it('starts from a link no envelope makes', () => {
    expect(ENVELOPES[0].previous).toBe(FIRST_LINK)
    expect(FIRST_LINK).toMatch(/^0{64}$/)
  })

  it.each(ENVELOPES)('links stream $stream by the SHA-256 of its signed text', (v) => {
    expect(sha256(linkInput(contentsOf(v)))).toBe(v.link)
  })

  it('names each envelope’s link in the next one', () => {
    expect(ENVELOPES[1].previous).toBe(ENVELOPES[0].link)
  })
})

describe('reading an envelope back (KV-231)', () => {
  it.each(ENVELOPES)('reads stream $stream back as what was signed', (v) => {
    expect(readEnvelope(v.lines.join('\n'))).toEqual(contentsOf(v))
  })

  it('reads a record holding line breaks whole, since it is last', () => {
    const contents = { ...contentsOf(ENVELOPES[0]), record: 'one\ntwo\n' }
    expect(readEnvelope(envelopeBytes(contents))).toEqual(contents)
  })

  const lines = ENVELOPES[0].lines
  const with_ = (i: number, line: string): string => lines.map((l, j) => (j === i ? line : l)).join('\n')
  it.each([
    ['another first line', with_(0, 'kinvue-envelope/2'), 'does not start'],
    ['a viewer that is not a key', with_(1, 'not-a-key'), 'viewer'],
    ['stream 0', with_(2, '0'), 'stream'],
    ['a stream spelled 01', with_(2, '01'), 'stream'],
    ['a stream with a sign', with_(2, '+1'), 'stream'],
    ['a short link', with_(3, 'ab'), 'previous'],
    ['a link in capitals', with_(3, ENVELOPES[1].link.toUpperCase()), 'previous'],
    ['stream 1 linking to an envelope', with_(3, ENVELOPES[1].link), 'stream 1 links'],
    ['a later stream linking to nothing', with_(2, '2'), 'only stream 1'],
    ['four lines', lines.slice(0, 4).join('\n'), 'fewer than five'],
  ])('refuses %s', (_what, text, says) => {
    const read = readEnvelope(text)
    expect(typeof read).toBe('string')
    expect(read).toContain(says)
  })
})

describe('what is sealed (KV-231)', () => {
  it.each(ENVELOPES)('is $sealedLength bytes for stream $stream', (v) => {
    expect(sealedLength(v.signedLength)).toBe(v.sealedLength)
  })

  it('is the signature, then the signed text, and splits back by position', () => {
    const signature = Buffer.from(ENVELOPES[0].signature, 'base64url')
    const signed = Buffer.from(ENVELOPES[0].lines.join('\n'), 'utf8')
    const plain = toSeal(signature, signed)
    expect(Buffer.from(plain.subarray(0, SIGNATURE_BYTES))).toEqual(signature)
    expect(Buffer.from(plain.subarray(SIGNATURE_BYTES))).toEqual(signed)
    const split = fromSealed(plain)
    expect(Buffer.from(split?.signature ?? [])).toEqual(signature)
    expect(Buffer.from(split?.signed ?? [])).toEqual(signed)
  })

  it('refuses a signature of the wrong length, and an opened box with nothing signed in it', () => {
    expect(() => toSeal(new Uint8Array(63), new Uint8Array(1))).toThrow(/64 bytes/)
    expect(fromSealed(new Uint8Array(SIGNATURE_BYTES))).toBeNull()
  })

  it('knows the longest signed text the relay still takes, to the byte', () => {
    const chars = (signed: number): number =>
      Buffer.alloc(sealedLength(signed)).toString('base64url').length
    expect(chars(MAX_SIGNED_BYTES)).toBeLessThanOrEqual(MAX_SEALED_CHARS)
    expect(chars(MAX_SIGNED_BYTES + 1)).toBeGreaterThan(MAX_SEALED_CHARS)
    expect(fitsSealed(MAX_SIGNED_BYTES)).toBe(true)
    expect(fitsSealed(MAX_SIGNED_BYTES + 1)).toBe(false)
  })
})
