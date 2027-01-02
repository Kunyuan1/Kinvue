import { describe, expect, it } from 'vitest'
import { MAX_SIGNED_BYTES, toSeal } from '@kinvue/core/sync/envelope'
import { codeInput, codeOf, commitmentInput } from '@kinvue/core/sync/pairing'
import { DEVICE, ENVELOPES, PAIRING, REQUEST, VIEWER, VIEWER_ENDED, type VectorKeys } from '@kinvue/core/sync/vectors'
import sodium from 'libsodium-wrappers'
import {
  openEnvelope,
  openFromStorage,
  publicKeys,
  sealForStorage,
  type Secrets,
  sha256,
  sha256Hex,
  signRequest,
} from '../crypto'
import { endedBy } from '../relay-client'

/**
 * The phone's half of the test vectors (KV-231, KV-276): its own code over its own library
 * comes to the bytes every other app comes to.
 */

const bytes = (hex: string): Buffer => Buffer.from(hex, 'hex')
const secretsOf = (keys: VectorKeys): Secrets => ({
  signSeed: bytes(keys.signSeed).toString('base64url'),
  receiveSecret: bytes(keys.receiveSecret).toString('base64url'),
})
const viewer = secretsOf(VIEWER)

/** What the device seals: `signature` over `signed`, in a box to `to`. */
async function boxed(signature: string, signed: string | Uint8Array, to = VIEWER.receiveKey) {
  await sodium.ready
  const text = typeof signed === 'string' ? Buffer.from(signed, 'utf8') : signed
  const plain = toSeal(Buffer.from(signature, 'base64url'), text)
  const box = sodium.crypto_box_seal(plain, Buffer.from(to, 'base64url'))
  return Buffer.from(box).toString('base64url')
}
const open = (sealed: string, device = DEVICE.key) =>
  openEnvelope(viewer, VIEWER.receiveKey, device, sealed)

/**
 * How often `bytes` stands in libsodium's own memory, which it copies every key and text through.
 * Not in its types, and named here alone.
 */
const inMemory = (bytes: Uint8Array): number => {
  const { HEAPU8 } = (sodium as unknown as { libsodium: { HEAPU8: Uint8Array } }).libsodium
  const memory = Buffer.from(HEAPU8.buffer, HEAPU8.byteOffset, HEAPU8.length)
  let found = 0
  for (let at = memory.indexOf(bytes); at !== -1; at = memory.indexOf(bytes, at + 1)) found++
  return found
}

/** Puts `bytes` there, as a call does before it wipes them: shows that `inMemory` can find some. */
const leave = (bytes: Uint8Array): (() => void) => {
  const lib = (sodium as unknown as {
    libsodium: { HEAPU8: Uint8Array; _malloc(size: number): number; _free(at: number): void }
  }).libsodium
  const at = lib._malloc(bytes.length)
  lib.HEAPU8.set(bytes, at)
  return () => {
    lib.HEAPU8.fill(0, at, at + bytes.length)
    lib._free(at)
  }
}

describe('the phone against the test vectors', () => {
  it('makes the viewer’s public keys from its secrets', async () => {
    expect(await publicKeys(viewer)).toEqual({ key: VIEWER.key, receiveKey: VIEWER.receiveKey })
  })

  it('signs a request to the vector’s signature, over the vector’s body hash', async () => {
    expect(await sha256Hex(REQUEST.body)).toBe(REQUEST.request.bodyHash)
    expect(await signRequest(secretsOf(DEVICE), REQUEST.request)).toBe(REQUEST.signature)
  })

  it.each(ENVELOPES)('opens stream $stream to its signed text, contents and link', async (v) => {
    const signed = v.lines.join('\n')
    const sealed = await boxed(v.signature, signed)
    expect(Buffer.from(sealed, 'base64url').length).toBe(v.sealedLength)
    expect(await open(sealed)).toEqual({
      envelope: { signed, signature: v.signature },
      contents: { viewer: VIEWER.key, stream: v.stream, previous: v.previous, record: v.record },
    })
    expect(await sha256Hex(signed)).toBe(v.link)
  })

  it('commits to the vector’s commitment and derives the vector’s code', async () => {
    const { pairing, viewerValue: value, deviceValue, commitment, code } = PAIRING
    const keys = await publicKeys(viewer)
    expect(await sha256Hex(commitmentInput({ pairing, viewer: keys, value }))).toBe(commitment)
    const input = codeInput({ pairing, device: DEVICE, viewer: keys, deviceValue, viewerValue: value })
    expect(codeOf(await sha256(input))).toBe(code)
  })
})

describe('an ending (KV-317)', () => {
  const said = (ending?: unknown) => ({ status: 410, body: { status: 'ended', ending } })
  const whose = { viewer: VIEWER.key, device: DEVICE.key, voidCards: [] }

  it('is one with the vector’s signature, from this phone’s device and for this phone', async () => {
    expect(await endedBy(said(VIEWER_ENDED.signature), whose, 0)).toBe('ended')
    const elsewhere = [{ ...whose, viewer: DEVICE.key }, { ...whose, device: VIEWER.key }]
    for (const other of elsewhere) {
      expect(await endedBy(said(VIEWER_ENDED.signature), other, 0)).toBe('ended-unconfirmed')
    }
  })

  it.each([undefined, null, 7, '', 'x', ENVELOPES[0].signature, REQUEST.signature])(
    'is only the relay’s word with %j for a signature',
    async (ending) => {
      expect(await endedBy(said(ending), whose, 0)).toBe('ended-unconfirmed')
    },
  )

  it('is not said by an answer that does not say it, whatever is signed', async () => {
    const ending = VIEWER_ENDED.signature
    expect(await endedBy({ status: 410, body: { ending } }, whose, 0)).toBeNull()
    expect(await endedBy({ status: 200, body: { status: 'ended', ending } }, whose, 0)).toBeNull()
  })
})

describe('an envelope that is not the check-in device’s', () => {
  const [first, second] = ENVELOPES
  const text = first.lines.join('\n')

  it('is refused when a byte of its text was changed', async () => {
    const changed = text.replace('"normal"', '"elevated"')
    expect(changed).not.toBe(text)
    expect(await open(await boxed(first.signature, changed))).toBe('unsigned')
  })

  it('is refused under another envelope’s signature, or another device’s key', async () => {
    expect(await open(await boxed(second.signature, text))).toBe('unsigned')
    expect(await open(await boxed(first.signature, text), VIEWER.key)).toBe('unsigned')
  })

  it('is refused sealed to someone else, cut short, or not a box', async () => {
    expect(await open(await boxed(first.signature, text, DEVICE.receiveKey))).toBe('unopened')
    const sealed = await boxed(first.signature, text)
    expect(await open(sealed.slice(0, -8))).toBe('unopened')
    expect(await open('AAAA')).toBe('unopened')
  })

  it('is refused holding bytes that are not UTF-8, never repaired', async () => {
    const broken = Buffer.concat([Buffer.from(text, 'utf8'), Buffer.from([0xff])])
    expect(await open(await boxed(first.signature, broken))).toBe('unopened')
  })

  it('keeps a leading byte-order mark, so the text is the bytes that were signed', async () => {
    // Dropped, the mark would leave text that hashes to a link the device never made.
    const marked = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')])
    expect(await open(await boxed(first.signature, marked))).toBe('unsigned')
  })

  it('is refused signed by the device and still not an envelope', async () => {
    // A request's signature is over a text that opens another way, and proves nothing here.
    const { request, signature } = REQUEST
    const lines = ['kinvue-relay/1', request.method, request.path, String(request.at), request.nonce, request.bodyHash]
    expect(await open(await boxed(signature, lines.join('\n')))).toBe('unopened')
  })

  it('opens at the longest text the device will seal', async () => {
    await sodium.ready
    const lines = [...first.lines.slice(0, 4), '']
    const long = lines.join('\n') + 'x'.repeat(MAX_SIGNED_BYTES - Buffer.byteLength(lines.join('\n')))
    const pair = sodium.crypto_sign_seed_keypair(bytes(DEVICE.signSeed))
    const signature = Buffer.from(sodium.crypto_sign_detached(long, pair.privateKey)).toString('base64url')
    expect(await open(await boxed(signature, long))).toMatchObject({ contents: { stream: 1 } })
  })
})

describe('what is left in libsodium’s memory (KV-391)', () => {
  it('is no key and no check-in, as bytes or as text, once the phone has used them', async () => {
    await sodium.ready
    const [first] = ENVELOPES
    const key = Buffer.from(Array.from({ length: 32 }, (_, i) => 200 - i * 3))
    const marker = Buffer.from('left here by this test, to be found')
    const clear = leave(marker)
    expect(inMemory(marker)).toBe(1)
    clear()

    await publicKeys(viewer)
    await signRequest(viewer, REQUEST.request)
    const sealed = await boxed(first.signature, first.lines.join('\n'))
    expect(await open(sealed)).toMatchObject({ contents: { record: first.record } })
    const kept = await sealForStorage(key.toString('base64url'), first.record)
    expect(await openFromStorage(key.toString('base64url'), kept)).toBe(first.record)

    const { privateKey } = sodium.crypto_sign_seed_keypair(bytes(VIEWER.signSeed))
    const secrets = { signSeed: bytes(VIEWER.signSeed), receiveSecret: bytes(VIEWER.receiveSecret), privateKey, key }
    const left = Object.entries(secrets).flatMap(([name, secret]) => [
      `${name}: ${inMemory(secret)}`,
      `${name} as text: ${inMemory(Buffer.from(Buffer.from(secret).toString('base64url')))}`,
    ])
    left.push(`record: ${inMemory(Buffer.from(first.record, 'utf8'))}`)
    expect(left.filter((line) => !line.endsWith(': 0'))).toEqual([])
  })
})
