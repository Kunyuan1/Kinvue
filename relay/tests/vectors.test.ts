import { describe, expect, it } from 'vitest'
import { requestBytes } from '@kinvue/core/sync/protocol'
import { DEVICE, ENVELOPES, REQUEST, VIEWER } from '@kinvue/core/sync/vectors'
import { hashOf, signedBy } from '../keys'

/**
 * The relay's half of the test vectors (KV-231). The devices sign with libsodium and the
 * relay checks with `node:crypto`, so this is where two libraries must agree: a request
 * the check-in device signs is one the relay lets in. The relay never opens an envelope,
 * but it checks with the same function a device would use to, so the envelopes' signatures
 * are run here too.
 */

describe('a request the device signed with libsodium (KV-231)', () => {
  it('hashes its body to the hash it signed', () => {
    expect(hashOf(Buffer.from(REQUEST.body, 'utf8'))).toBe(REQUEST.request.bodyHash)
  })

  it('is let in by the relay’s own check', () => {
    expect(signedBy(DEVICE.key, requestBytes(REQUEST.request), REQUEST.signature)).toBe(true)
  })

  it('is not, moved to another route, or claimed by another key', () => {
    const elsewhere = { ...REQUEST.request, path: '/v1/ack' }
    expect(signedBy(DEVICE.key, requestBytes(elsewhere), REQUEST.signature)).toBe(false)
    expect(signedBy(VIEWER.key, requestBytes(REQUEST.request), REQUEST.signature)).toBe(false)
  })
})

describe('an envelope’s signature, checked by node:crypto (KV-231)', () => {
  it.each(ENVELOPES)('verifies stream $stream against the device’s key', (v) => {
    expect(signedBy(DEVICE.key, v.lines.join('\n'), v.signature)).toBe(true)
  })

  it.each(ENVELOPES)('fails stream $stream with a byte of its record changed', (v) => {
    const lines = [...v.lines.slice(0, 4), v.record.replace('check-in', 'check-ix')]
    expect(signedBy(DEVICE.key, lines.join('\n'), v.signature)).toBe(false)
  })

  it('cannot pass an envelope’s signature off as a request’s', () => {
    expect(signedBy(DEVICE.key, requestBytes(REQUEST.request), ENVELOPES[0].signature)).toBe(false)
  })
})
