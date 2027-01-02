import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import sodium from 'libsodium-wrappers'
import { toSeal } from '@kinvue/core/sync/envelope'
import { DEVICE, ENVELOPES, REQUEST, VIEWER, type VectorKeys } from '@kinvue/core/sync/vectors'
import { type Watch, watchLibrary } from '../../core/tests/library-memory'
import { newSecrets, openEnvelope, openFromStorage, publicKeys, sealForStorage, type Secrets, signRequest } from '../crypto'

/**
 * That libsodium keeps no copy of a key or a check-in the phone gave it (KV-391), over every
 * call the phone makes to it, those it refuses among them: anyone who knows a phone's public
 * key can send it something that will not open (review of #392).
 */

const text = (hex: string): string => Buffer.from(hex, 'hex').toString('base64url')
const secretsOf = (keys: VectorKeys): Secrets => ({
  signSeed: text(keys.signSeed),
  receiveSecret: text(keys.receiveSecret),
})
const viewer = secretsOf(VIEWER)
const [first] = ENVELOPES
const record = Buffer.from(first.record, 'utf8')
const KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => 200 - i * 3)).toString('base64url')
const bytes = (base64url: string): Buffer => Buffer.from(base64url, 'base64url')

/** The first envelope, sealed to `to`. Made before the watch starts: the device's work, not the phone's. */
const sealedTo = (to: string): string =>
  Buffer.from(
    sodium.crypto_box_seal(
      toSeal(bytes(first.signature), Buffer.from(first.lines.join('\n'), 'utf8')),
      bytes(to),
    ),
  ).toString('base64url')
/** `sealed` with its last byte changed. */
const changed = (sealed: string): string => {
  const box = bytes(sealed)
  box.writeUInt8(box.readUInt8(box.length - 1) ^ 1, box.length - 1)
  return box.toString('base64url')
}

let ours: string
let another: string
let watch: Watch
beforeEach(async () => {
  await sodium.ready
  ours = sealedTo(VIEWER.receiveKey)
  another = sealedTo(DEVICE.receiveKey)
  watch = watchLibrary(sodium)
})
afterEach(() => {
  watch.stop()
})

describe('what libsodium keeps of what the phone gives it (KV-391)', () => {
  it('is nothing of fresh secrets, as bytes or as text', async () => {
    const fresh = await newSecrets()
    expect(
      watch.found({
        signSeed: bytes(fresh.signSeed),
        receiveSecret: bytes(fresh.receiveSecret),
        'signSeed as text': Buffer.from(fresh.signSeed),
        'receiveSecret as text': Buffer.from(fresh.receiveSecret),
      }),
    ).toEqual({ left: [], unseen: [] })
  })

  it('is nothing, once the phone has signed and opened a check-in', async () => {
    await publicKeys(viewer)
    await signRequest(viewer, REQUEST.request)
    expect(await openEnvelope(viewer, VIEWER.receiveKey, DEVICE.key, ours)).toMatchObject({
      contents: { record: first.record },
    })
    const signSeed = bytes(viewer.signSeed)
    // As libsodium writes one, put together here so that the phone alone is watched making it.
    const privateKey = Buffer.concat([signSeed, bytes(VIEWER.key)])
    expect(
      watch.found({ signSeed, receiveSecret: bytes(viewer.receiveSecret), privateKey, record }),
    ).toEqual({ left: [], unseen: [] })
  })

  it.each([
    ['sealed to someone else', () => another],
    ['with a changed byte', () => changed(ours)],
  ])('is nothing when it refuses an envelope %s', async (_what, sealed) => {
    expect(await openEnvelope(viewer, VIEWER.receiveKey, DEVICE.key, sealed())).toBe('unopened')
    expect(watch.found({ receiveSecret: bytes(viewer.receiveSecret) })).toEqual({ left: [], unseen: [] })
  })

  it('is nothing of the phone’s own storage, opened or refused', async () => {
    const wrong = viewer.signSeed
    const kept = await sealForStorage(KEY, first.record)
    expect(await openFromStorage(KEY, kept)).toBe(first.record)
    expect(await openFromStorage(wrong, kept)).toBeNull()
    expect(await openFromStorage(KEY, changed(kept))).toBeNull()
    expect(watch.found({ key: bytes(KEY), wrong: bytes(wrong), record })).toEqual({ left: [], unseen: [] })
  })
})
