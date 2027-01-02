import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import sodium from 'libsodium-wrappers'
import { cardCheckInput, cardCheckOf, cardRandom, cardSeedInput, showCard } from '@kinvue/core/sync/card'
import { DEVICE, ENVELOPES, REQUEST, VIEWER } from '@kinvue/core/sync/vectors'
import { type Watch, watchLibrary } from '../../core/tests/library-memory'
import { publicKeys, sealEnvelope, signEnding, signRequest } from '../main/envelope-seal'
import { cardKeyOf } from '../main/recovery-card'

/**
 * That libsodium keeps no copy of a key or a check-in the desktop app gave it (KV-391), over
 * every call the app makes to it. On the CommonJS build, which the built app loads: a test
 * would import the other one (review of #392).
 */

const require = createRequire(import.meta.url)
vi.mock('libsodium-wrappers', async () => {
  const { createRequire: from } = await import('node:module')
  return { default: from(import.meta.url)('libsodium-wrappers') as unknown }
})

const hex = (text: string): Buffer => Buffer.from(text, 'hex')
const sha256 = (text: string): Buffer => createHash('sha256').update(text, 'utf8').digest()
const device = () => ({ signSeed: hex(DEVICE.signSeed), receiveSecret: hex(DEVICE.receiveSecret) })
const viewer = { key: VIEWER.key, receiveKey: VIEWER.receiveKey }
const { stream, previous, record } = ENVELOPES[0]
const entry = { stream, previous, record }
/** An Ed25519 private key as libsodium writes it. Put together here, so the app alone is watched making it. */
const privateKey = (seed: Uint8Array, key: string): Buffer =>
  Buffer.concat([seed, Buffer.from(key, 'base64url')])

let watch: Watch
beforeEach(async () => {
  await sodium.ready
  watch = watchLibrary(sodium)
})
afterEach(() => {
  watch.stop()
})

describe('what libsodium keeps of what the desktop app gives it (KV-391)', () => {
  it('is asked of the build the app ships', () => {
    expect(require.resolve('libsodium-wrappers').replaceAll('\\', '/')).toMatch(/\/dist\/modules\/libsodium-wrappers\.js$/)
    expect(sodium).toBe(require('libsodium-wrappers'))
  })

  it('is nothing, once the device has signed and sealed', async () => {
    await publicKeys(device())
    await sealEnvelope(device(), viewer, entry)
    await signRequest(device(), REQUEST.request)
    await signEnding(device(), VIEWER.key)
    expect(
      watch.found({
        ...device(),
        privateKey: privateKey(device().signSeed, DEVICE.key),
        record: Buffer.from(record, 'utf8'),
      }),
    ).toEqual({ left: [], unseen: [] })
  })

  it('is nothing when it refuses to seal', async () => {
    const nobody = { ...viewer, receiveKey: Buffer.alloc(32).toString('base64url') }
    await expect(sealEnvelope(device(), nobody, entry)).rejects.toThrow()
    expect(
      watch.found({
        signSeed: device().signSeed,
        privateKey: privateKey(device().signSeed, DEVICE.key),
        record: Buffer.from(record, 'utf8'),
      }),
    ).toEqual({ left: [], unseen: [] })
  })

  it('is nothing of a recovery card, once it has signed', async () => {
    const random = cardRandom(Buffer.from(Array.from({ length: 26 }, (_, i) => i * 7)))
    const card = await cardKeyOf(showCard(random, cardCheckOf(sha256(cardCheckInput(random)))))
    await card?.sign('what a card signs')
    const seed = sha256(cardSeedInput(random))
    expect(watch.found({ seed, privateKey: privateKey(seed, card?.key ?? '') })).toEqual({ left: [], unseen: [] })
  })
})
