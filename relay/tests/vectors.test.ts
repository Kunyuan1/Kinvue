import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { endingBytes } from '@kinvue/core/sync/ending'
import { requestBytes } from '@kinvue/core/sync/protocol'
import { DEVICE, ENVELOPES, PAIRING, REQUEST, VIEWER, VIEWER_ENDED } from '@kinvue/core/sync/vectors'
import { hashOf, signedBy } from '../keys'
import { createRelayStore, RELAY_FILE_VERSION } from '../store'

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

describe('an ending the device signed, checked by node:crypto (KV-317)', () => {
  it('is the device’s, for that viewer and no other', () => {
    expect(signedBy(DEVICE.key, endingBytes(VIEWER.key), VIEWER_ENDED.signature)).toBe(true)
    expect(signedBy(DEVICE.key, endingBytes(DEVICE.key), VIEWER_ENDED.signature)).toBe(false)
    expect(signedBy(VIEWER.key, endingBytes(VIEWER.key), VIEWER_ENDED.signature)).toBe(false)
  })
})

describe('a pairing’s commitment, opened by the relay (KV-276)', () => {
  /** A relay holding the vector's pairing, joined by `VIEWER` and given the device's value. */
  async function holding(commitment: string) {
    const dir = await mkdtemp(join(tmpdir(), 'kinvue-relay-vectors-'))
    const path = join(dir, 'relay.json')
    const viewer = { key: VIEWER.key, receiveKey: VIEWER.receiveKey, commitment, value: null }
    const file = {
      version: RELAY_FILE_VERSION,
      device: DEVICE.key,
      deviceReceiveKey: DEVICE.receiveKey,
      viewers: {},
      card: null,
      voidCards: [],
      retired: [],
      ended: {},
      tokens: {},
      pairings: {
        [PAIRING.pairing]: { expiresAt: Date.now() + 60_000, viewer, deviceValue: PAIRING.deviceValue },
      },
      closedPairings: {},
    }
    await writeFile(path, JSON.stringify(file), 'utf8')
    return { store: createRelayStore(path), done: () => rm(dir, { recursive: true, force: true }) }
  }

  it('takes the vector’s reveal for the vector’s commitment', async () => {
    const { store, done } = await holding(PAIRING.commitment)
    try {
      expect(await store.reveal(PAIRING.pairing, VIEWER.key, PAIRING.viewerValue, Date.now())).toBe(
        'revealed',
      )
    } finally {
      await done()
    }
  })

  it('refuses the device’s value revealed in its place', async () => {
    const { store, done } = await holding(PAIRING.commitment)
    try {
      expect(await store.reveal(PAIRING.pairing, VIEWER.key, PAIRING.deviceValue, Date.now())).toBe(
        'mismatch',
      )
    } finally {
      await done()
    }
  })
})
