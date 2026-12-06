import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { ENVELOPE } from '@kinvue/core/sync/envelope'
import {
  CODE,
  CODE_DIGITS,
  codeInput,
  codeOf,
  COMMIT,
  commitmentInput,
  showCode,
} from '@kinvue/core/sync/pairing'
import { isCommitment, isPairingId, isPairingValue, PROTOCOL } from '@kinvue/core/sync/protocol'
import { DEVICE, PAIRING, VIEWER } from '@kinvue/core/sync/vectors'

/**
 * A pairing's bytes (KV-276), against the vector: what the viewer commits to, what the
 * code is derived from, and the code. Hashed here with `node:crypto`; the vector was
 * written from it and from Python's hashlib, so it does not rest on one library.
 */

const sha256 = (text: string): Buffer => createHash('sha256').update(text, 'utf8').digest()
const keysOf = (k: typeof DEVICE) => ({ key: k.key, receiveKey: k.receiveKey })
const commitment = {
  pairing: PAIRING.pairing,
  viewer: keysOf(VIEWER),
  value: PAIRING.viewerValue,
}
const code = {
  pairing: PAIRING.pairing,
  device: keysOf(DEVICE),
  viewer: keysOf(VIEWER),
  deviceValue: PAIRING.deviceValue,
  viewerValue: PAIRING.viewerValue,
}

describe('the pairing vector (KV-276)', () => {
  it('is made of a real pairing id, two values and a commitment in their shapes', () => {
    expect(isPairingId(PAIRING.pairing)).toBe(true)
    expect(isPairingValue(PAIRING.deviceValue)).toBe(true)
    expect(isPairingValue(PAIRING.viewerValue)).toBe(true)
    expect(isCommitment(PAIRING.commitment)).toBe(true)
  })
})

describe('what the viewer commits to (KV-276)', () => {
  it('is the vector’s commitment, hashed', () => {
    expect(sha256(commitmentInput(commitment)).toString('hex')).toBe(PAIRING.commitment)
  })

  it('is one field per line, the tag first and the value last', () => {
    expect(commitmentInput(commitment).split('\n')).toEqual([
      COMMIT,
      PAIRING.pairing,
      VIEWER.key,
      VIEWER.receiveKey,
      PAIRING.viewerValue,
    ])
  })

  it.each([
    ['the pairing', { pairing: '0000000000' }],
    ['the viewer’s signing key', { viewer: { ...keysOf(VIEWER), key: DEVICE.key } }],
    ['the viewer’s receiving key', { viewer: { ...keysOf(VIEWER), receiveKey: DEVICE.receiveKey } }],
    ['the value', { value: PAIRING.deviceValue }],
  ])('covers %s, so a commitment opens for nothing else', (_what, change) => {
    expect(commitmentInput({ ...commitment, ...change })).not.toBe(commitmentInput(commitment))
  })
})

describe('what the code is derived from (KV-276)', () => {
  it('is the vector’s digest, hashed', () => {
    expect(sha256(codeInput(code)).toString('hex')).toBe(PAIRING.codeDigest)
  })

  it('is one field per line: the tag, the pairing, four keys and two values', () => {
    expect(codeInput(code).split('\n')).toEqual([
      CODE,
      PAIRING.pairing,
      DEVICE.key,
      DEVICE.receiveKey,
      VIEWER.key,
      VIEWER.receiveKey,
      PAIRING.deviceValue,
      PAIRING.viewerValue,
    ])
  })

  // A relay in the middle hands each side keys and a value of its own. Every one of them
  // is in the code, so any it changed changes the code (KV-33, KV-276).
  it.each([
    ['the pairing', { pairing: '0000000000' }],
    ['the device’s signing key', { device: { ...keysOf(DEVICE), key: VIEWER.key } }],
    ['the device’s receiving key', { device: { ...keysOf(DEVICE), receiveKey: VIEWER.receiveKey } }],
    ['the viewer’s signing key', { viewer: { ...keysOf(VIEWER), key: DEVICE.key } }],
    ['the viewer’s receiving key', { viewer: { ...keysOf(VIEWER), receiveKey: DEVICE.receiveKey } }],
    ['the device’s value', { deviceValue: PAIRING.viewerValue }],
    ['the viewer’s value', { viewerValue: PAIRING.deviceValue }],
  ])('covers %s', (_what, change) => {
    const changed = codeOf(sha256(codeInput({ ...code, ...change })))
    expect(codeInput({ ...code, ...change })).not.toBe(codeInput(code))
    expect(changed).not.toBe(PAIRING.code)
  })

  it('starts differently from a commitment, an envelope and a request, so no hash stands for another', () => {
    expect(new Set([CODE, COMMIT, ENVELOPE, PROTOCOL]).size).toBe(4)
  })
})

describe('the code (KV-276)', () => {
  it('is the vector’s, from its digest', () => {
    expect(codeOf(Buffer.from(PAIRING.codeDigest, 'hex'))).toBe(PAIRING.code)
  })

  it(`is ${CODE_DIGITS} digits, kept when it starts with zeros`, () => {
    expect(CODE_DIGITS).toBe(6)
    expect(codeOf(new Uint8Array(32))).toBe('000000')
    const seven = new Uint8Array(32)
    seven[7] = 7
    expect(codeOf(seven)).toBe('000007')
  })

  it('reads the first 8 bytes, big-endian, modulo a million, and nothing after them', () => {
    const digest = Buffer.alloc(32, 0xff)
    // 2^64 − 1 = 18446744073709551615, which ends 551615.
    expect(codeOf(digest)).toBe('551615')
    digest.fill(0, 8)
    expect(codeOf(digest)).toBe('551615')
    const shifted = Buffer.alloc(32)
    shifted[6] = 1 // 256
    expect(codeOf(shifted)).toBe('000256')
  })

  it('reads a digest where it sits, not from the start of the memory under it', () => {
    const memory = Buffer.alloc(40, 0xff)
    memory.fill(0, 8)
    expect(codeOf(memory.subarray(8))).toBe('000000')
  })

  it('refuses what is not a SHA-256', () => {
    expect(() => codeOf(new Uint8Array(31))).toThrow(/32 bytes/)
  })

  it('is shown in two groups of three, as a person reads it', () => {
    expect(showCode(PAIRING.code)).toBe(PAIRING.shown)
    expect(showCode('000007')).toBe('000 007')
    expect(() => showCode('12345')).toThrow(/6 digits/)
    expect(() => showCode('12345a')).toThrow(/6 digits/)
  })
})
