import { beforeAll, describe, expect, it } from 'vitest'
import sodium from 'libsodium-wrappers'
import { fromSealed, MAX_SIGNED_BYTES, sealedLength } from '@kinvue/core/sync/envelope'
import { DEVICE, ENVELOPES, VIEWER, VIEWER_ENDED, type VectorKeys } from '@kinvue/core/sync/vectors'
import { type DeviceSecrets, type Entry, publicKeys, sealEnvelope, signEnding } from '../main/envelope-seal'

/**
 * The desktop's half of the test vectors (KV-231): what it signs is the vectors' signature
 * to the byte, and what it seals opens, with the viewer's key only, to that signature and
 * that text. Opened here with libsodium directly, as the caregiver client will (#42).
 */

const secretsOf = (keys: VectorKeys): DeviceSecrets => ({
  signSeed: Buffer.from(keys.signSeed, 'hex'),
  receiveSecret: Buffer.from(keys.receiveSecret, 'hex'),
})
const viewer = { key: VIEWER.key, receiveKey: VIEWER.receiveKey }
const entryOf = (v: (typeof ENVELOPES)[number]): Entry => ({
  stream: v.stream,
  previous: v.previous,
  record: v.record,
})

/** What `sealed` opens to with `keys`' receiving secret, or null if it does not. */
function open(sealed: string, keys: VectorKeys): Uint8Array | null {
  try {
    return sodium.crypto_box_seal_open(
      Buffer.from(sealed, 'base64url'),
      Buffer.from(keys.receiveKey, 'base64url'),
      Buffer.from(keys.receiveSecret, 'hex'),
    )
  } catch {
    return null
  }
}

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

beforeAll(async () => {
  await sodium.ready
})

describe('the check-in device’s keys (KV-231)', () => {
  it('are the vectors’ public keys, made from the vectors’ secrets', async () => {
    expect(await publicKeys(secretsOf(DEVICE))).toEqual({
      key: DEVICE.key,
      receiveKey: DEVICE.receiveKey,
    })
  })

  it('refuses a secret that is not 32 bytes', async () => {
    const secrets = { ...secretsOf(DEVICE), signSeed: new Uint8Array(31) }
    await expect(publicKeys(secrets)).rejects.toThrow(/signSeed: not 32 bytes/)
  })

  it('refuses a missing secret itself, rather than leaving it to libsodium', async () => {
    const secrets = { receiveSecret: secretsOf(DEVICE).receiveSecret } as DeviceSecrets
    await expect(publicKeys(secrets)).rejects.toThrow(/signSeed: not 32 bytes/)
  })

  it('takes a stored record with more fields than the two secrets', async () => {
    const stored = { ...secretsOf(DEVICE), createdAt: 1764580440000 }
    expect((await publicKeys(stored)).key).toBe(DEVICE.key)
    const { link } = await sealEnvelope(stored, viewer, entryOf(ENVELOPES[0]))
    expect(link).toBe(ENVELOPES[0].link)
  })
})

describe('signing that a viewer’s sharing ended (KV-317)', () => {
  it('comes to the vector’s signature', async () => {
    expect(await signEnding(secretsOf(DEVICE), VIEWER.key)).toBe(VIEWER_ENDED.signature)
  })

  it('signs nothing for what is not a viewer’s key', async () => {
    await expect(signEnding(secretsOf(DEVICE), 'ann')).rejects.toThrow('not a key')
  })
})

describe('sealing an envelope (KV-231)', () => {
  it.each(ENVELOPES)('signs stream $stream with the vectors’ signature, to the byte', async (v) => {
    const { envelope } = await sealEnvelope(secretsOf(DEVICE), viewer, entryOf(v))
    const split = fromSealed(open(envelope.sealed, VIEWER) ?? new Uint8Array())
    expect(Buffer.from(split?.signature ?? []).toString('base64url')).toBe(v.signature)
    expect(Buffer.from(split?.signed ?? []).toString('utf8')).toBe(v.lines.join('\n'))
  })

  it.each(ENVELOPES)('signs stream $stream so the device’s public key verifies it', async (v) => {
    const { envelope } = await sealEnvelope(secretsOf(DEVICE), viewer, entryOf(v))
    const split = fromSealed(open(envelope.sealed, VIEWER) ?? new Uint8Array())
    if (split === null) throw new Error('did not open')
    const key = Buffer.from(DEVICE.key, 'base64url')
    expect(sodium.crypto_sign_verify_detached(split.signature, split.signed, key)).toBe(true)
  })

  it.each(ENVELOPES)('seals stream $stream to $sealedLength bytes, for the relay as it is', async (v) => {
    const { envelope } = await sealEnvelope(secretsOf(DEVICE), viewer, entryOf(v))
    expect(Buffer.from(envelope.sealed, 'base64url').length).toBe(v.sealedLength)
    expect(envelope).toMatchObject({ viewer: VIEWER.key, stream: v.stream })
  })

  it.each(ENVELOPES)('gives stream $stream’s link, which the next envelope names', async (v) => {
    expect((await sealEnvelope(secretsOf(DEVICE), viewer, entryOf(v))).link).toBe(v.link)
  })

  it('signs the viewer it seals to, whatever else the entry carries', async () => {
    const row = { ...entryOf(ENVELOPES[0]), viewer: DEVICE.key }
    const { envelope, link } = await sealEnvelope(secretsOf(DEVICE), viewer, row)
    const split = fromSealed(open(envelope.sealed, VIEWER) ?? new Uint8Array())
    expect(Buffer.from(split?.signed ?? []).toString('utf8')).toBe(ENVELOPES[0].lines.join('\n'))
    expect(link).toBe(ENVELOPES[0].link)
  })

  it('opens only with the viewer’s key, not the device’s own', async () => {
    const { envelope } = await sealEnvelope(secretsOf(DEVICE), viewer, entryOf(ENVELOPES[0]))
    expect(open(envelope.sealed, VIEWER)).not.toBeNull()
    expect(open(envelope.sealed, DEVICE)).toBeNull()
  })

  it('seals the same envelope to different bytes each time, each opening the same', async () => {
    const seal = (): Promise<string> =>
      sealEnvelope(secretsOf(DEVICE), viewer, entryOf(ENVELOPES[0])).then((s) => s.envelope.sealed)
    const [a, b] = [await seal(), await seal()]
    expect(a).not.toBe(b)
    expect(Buffer.from(open(a, VIEWER) ?? [])).toEqual(Buffer.from(open(b, VIEWER) ?? []))
  })

  it.each([
    ['a viewer key that is not one', { key: 'not-a-key' }, {}, /viewer: not a key/],
    ['a receiving key that is not one', { receiveKey: 'x'.repeat(43) }, {}, /receiveKey not a key/],
    ['stream 0', {}, { stream: 0 }, /stream/],
    ['a link out of shape', {}, { previous: 'ab' }, /previous: not a link/],
    ['stream 1 linking to an envelope', {}, { previous: ENVELOPES[1].link }, /stream 1 links/],
    ['a later stream linking to nothing', {}, { stream: 2 }, /only stream 1/],
  ] as [string, Partial<typeof viewer>, Partial<Entry>, RegExp][])(
    'refuses %s rather than sealing it',
    async (_what, to, entry, says) => {
      await expect(
        sealEnvelope(secretsOf(DEVICE), { ...viewer, ...to }, { ...entryOf(ENVELOPES[0]), ...entry }),
      ).rejects.toThrow(says)
    },
  )

  it('refuses a record too long for the relay to take, and seals one that just fits', async () => {
    const overhead = Buffer.byteLength(ENVELOPES[0].lines.slice(0, 4).join('\n') + '\n', 'utf8')
    const fits = { ...entryOf(ENVELOPES[0]), record: 'x'.repeat(MAX_SIGNED_BYTES - overhead) }
    const sealed = await sealEnvelope(secretsOf(DEVICE), viewer, fits)
    expect(Buffer.from(sealed.envelope.sealed, 'base64url').length).toBe(sealedLength(MAX_SIGNED_BYTES))
    await expect(
      sealEnvelope(secretsOf(DEVICE), viewer, { ...fits, record: fits.record + 'x' }),
    ).rejects.toThrow(/too long/)
  })
})

describe('what is left in libsodium’s memory (KV-391)', () => {
  it('is no key and no check-in, once the device has signed and sealed', async () => {
    const { signSeed, receiveSecret } = secretsOf(DEVICE)
    const { privateKey } = sodium.crypto_sign_seed_keypair(signSeed)
    const marker = Buffer.from('left here by this test, to be found')
    const clear = leave(marker)
    expect(inMemory(marker)).toBe(1)
    clear()

    await publicKeys(secretsOf(DEVICE))
    await sealEnvelope(secretsOf(DEVICE), viewer, entryOf(ENVELOPES[0]))
    await signEnding(secretsOf(DEVICE), VIEWER.key)
    expect({
      signSeed: inMemory(signSeed),
      receiveSecret: inMemory(receiveSecret),
      privateKey: inMemory(privateKey),
      record: inMemory(Buffer.from(ENVELOPES[0].record, 'utf8')),
    }).toEqual({ signSeed: 0, receiveSecret: 0, privateKey: 0, record: 0 })
  })
})
