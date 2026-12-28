import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import sodium from 'libsodium-wrappers'
import { FIRST_LINK } from '@kinvue/core/sync/envelope'
import type { DeviceSealer } from '../../app/main/envelope-seal'
import { createCheckInStore, type Held } from '../check-ins'
import { newSecrets, publicKeys, sha256Hex } from '../crypto'
import { UnreadableKeptError } from '../keeping'
import { type CaregiverClient, createCaregiverClient } from '../phone'
import { createShareStore, type LiveShare } from '../shares'
import { deviceKeys, type Household, household, phone, sealAll } from './helpers'

/**
 * What the phone takes from the relay and what it refuses (KV-315, T13), through the real
 * relay's store and the check-in device's own sealing.
 */

const SHARE = '11111111-2222-4333-8444-555555555555'
/** Records no version reads as a check-in: held aside, which is enough to count them by. */
const RECORDS = ['one', 'two', 'three', 'four'].map((n) => JSON.stringify({ kind: 'test', n }))

let home: Household
let kept: ReturnType<typeof phone>
let share: LiveShare
let me: { key: string; receiveKey: string }
let client: CaregiverClient
let paths: string[]
/** What becomes of a request; undefined lets it through. */
let meddle: (path: string, through: () => Promise<Response>) => Promise<Response> | undefined

const lost = async (): Promise<Response> => {
  throw new TypeError('network')
}
const answering = (status: number, body: unknown) => async (): Promise<Response> =>
  new Response(JSON.stringify(body), { status })

const open = (): CaregiverClient =>
  createCaregiverClient({
    phone: kept,
    now: () => home.clock.at,
    fetch: (input, init) => {
      const { pathname } = new URL(String(input))
      paths.push(pathname)
      const through = () => fetch(input, init)
      return meddle(pathname, through) ?? through()
    },
  })

beforeEach(async () => {
  home = await household()
  kept = phone()
  paths = []
  meddle = () => undefined
  const secrets = await newSecrets()
  share = { id: SHARE, ended: false, address: home.base, device: home.keys, secrets }
  me = await publicKeys(secrets)
  await createShareStore(kept.secrets).add(share)
  await home.relay.enrolViewer(me.key, me.receiveKey, home.clock.at)
  client = open()
})
afterEach(() => home.close())

const post = async (envelopes: { stream: number; sealed: string }[]) => {
  const posted = envelopes.map(({ stream, sealed }) => ({ viewer: me.key, stream, sealed }))
  const answer = await home.client.postEnvelopes(posted)
  expect(answer?.status).toBe(200)
}
const held = (): Promise<Held> =>
  createCheckInStore(kept.files).load({ share: SHARE, viewer: me.key, device: home.keys.key })
const acked = async (): Promise<number | undefined> =>
  (await home.relay.deliveries(home.clock.at)).viewers[0]?.ackedThrough
const received = (added: number, trouble: unknown = null, acknowledged = true) => ({
  kind: 'received',
  added,
  trouble,
  acknowledged,
})

describe('a delivery', () => {
  it('is kept whole and in order, then acknowledged', async () => {
    const stream = await sealAll(home.sealer, me, RECORDS)
    await post(stream)
    expect(await client.receive(SHARE)).toEqual(received(4))
    expect((await held()).envelopes).toHaveLength(4)
    expect((await held()).link).toBe(stream[3]?.link)
    expect(await acked()).toBe(4)
    expect(await client.receive(SHARE)).toEqual(received(0))
  })

  it('goes on from the last one held, after the app was killed', async () => {
    const stream = await sealAll(home.sealer, me, RECORDS)
    await post(stream.slice(0, 2))
    await client.receive(SHARE)
    client = open()
    await post(stream.slice(2))
    expect(await client.receive(SHARE)).toEqual(received(2))
    expect(await acked()).toBe(4)
  })

  it('is not acknowledged unless it was kept', async () => {
    await post(await sealAll(home.sealer, me, RECORDS))
    kept.files.before = () => {
      throw new Error('disk full')
    }
    await expect(client.receive(SHARE)).rejects.toThrow('disk full')
    expect(await acked()).toBe(0)
    kept.files.before = () => undefined
    expect(await client.receive(SHARE)).toEqual(received(4))
    expect(await acked()).toBe(4)
  })

  it('is acknowledged again when the acknowledgement was lost, and kept once', async () => {
    await post(await sealAll(home.sealer, me, RECORDS))
    meddle = (path) => (path === '/v1/ack' ? lost() : undefined)
    expect(await client.receive(SHARE)).toEqual(received(4, null, false))
    const writes = kept.files.writes.length
    meddle = () => undefined
    expect(await client.receive(SHARE)).toEqual(received(0))
    expect(await acked()).toBe(4)
    expect(kept.files.writes).toHaveLength(writes)
  })

  it('is read by number, whatever order the relay lists it in', async () => {
    await post(await sealAll(home.sealer, me, RECORDS))
    meddle = (path, through) =>
      path === '/v1/envelopes'
        ? through().then(async (res) => {
            const body = (await res.json()) as { envelopes: unknown[] }
            return new Response(JSON.stringify({ envelopes: body.envelopes.reverse() }))
          })
        : undefined
    expect(await client.receive(SHARE)).toEqual(received(4))
  })
})

describe('a second delivery at a number already held (T13)', () => {
  it('is the same one when only the box is new', async () => {
    const [first] = await sealAll(home.sealer, me, RECORDS.slice(0, 1))
    const [again] = await sealAll(home.sealer, me, RECORDS.slice(0, 1))
    expect(again?.sealed).not.toBe(first?.sealed)
    await post([first!])
    // Taken, and never acknowledged: so the device seals it again and the relay takes it.
    meddle = (path) => (path === '/v1/ack' ? lost() : undefined)
    await client.receive(SHARE)
    await post([again!])
    meddle = () => undefined
    expect(await client.receive(SHARE)).toEqual(received(0))
    expect(await acked()).toBe(1)
  })

  it('is refused when it says anything else, even signed by the device, and not acknowledged', async () => {
    const [first] = await sealAll(home.sealer, me, ['{"kind":"test","n":1}'])
    // The same fields to a parser, and other bytes: not the same envelope.
    const [other] = await sealAll(home.sealer, me, ['{"n":1,"kind":"test"}'])
    await post([first!])
    meddle = (path) => (path === '/v1/ack' ? lost() : undefined)
    await client.receive(SHARE)
    await post([other!])
    meddle = () => undefined
    const trouble = { stream: 1, what: 'changed' }
    expect(await client.receive(SHARE)).toEqual(received(0, trouble, false))
    expect(await acked()).toBe(0)
    expect((await held()).envelopes[0]?.signed).toContain('{"kind":"test","n":1}')
    // Said again after a restart, from what is kept.
    expect(await open().read(SHARE)).toMatchObject({ trouble })
  })
})

describe('an envelope already held, handed over again at another number', () => {
  it('is misplaced, not a changed copy of the one held there', async () => {
    const stream = await sealAll(home.sealer, me, RECORDS.slice(0, 2))
    await post(stream)
    meddle = (path) => (path === '/v1/ack' ? lost() : undefined)
    await client.receive(SHARE)
    await post([{ stream: 2, sealed: stream[0]!.sealed }])
    meddle = () => undefined
    expect(await client.receive(SHARE)).toEqual(received(0, { stream: 2, what: 'misplaced' }, false))
    expect(await acked()).toBe(1)
  })
})

describe('a stream that was dropped from, reordered or forged (T13)', () => {
  it('stops at a missing one, keeps those before it, and mends when it comes', async () => {
    const stream = await sealAll(home.sealer, me, RECORDS)
    await post([stream[0]!, stream[2]!, stream[3]!])
    const trouble = { stream: 2, what: 'missing' }
    expect(await client.receive(SHARE)).toEqual(received(1, trouble))
    expect(await acked()).toBe(1)
    await post([stream[1]!])
    expect(await client.receive(SHARE)).toEqual(received(3))
    expect(await acked()).toBe(4)
  })

  it('refuses the relay’s renumbering of one', async () => {
    const stream = await sealAll(home.sealer, me, RECORDS)
    await post([{ stream: 1, sealed: stream[1]!.sealed }])
    expect(await client.receive(SHARE)).toEqual(received(0, { stream: 1, what: 'misplaced' }))
    expect(await acked()).toBe(0)
  })

  it('refuses one that links to another history', async () => {
    const [first] = await sealAll(home.sealer, me, RECORDS.slice(0, 1))
    const other = await sealAll(home.sealer, me, ['another', RECORDS[1]!])
    await post([first!, other[1]!])
    expect(await client.receive(SHARE)).toEqual(received(1, { stream: 2, what: 'misplaced' }))
    expect(await acked()).toBe(1)
  })

  it('refuses one signed for another viewer, though sealed to this phone', async () => {
    // Another viewer's envelope, opened by someone who holds their phone and sealed on.
    await sodium.ready
    const box = sodium.crypto_box_keypair()
    const other = await publicKeys(await newSecrets())
    const theirs = { ...other, receiveKey: Buffer.from(box.publicKey).toString('base64url') }
    const [envelope] = await sealAll(home.sealer, theirs, RECORDS.slice(0, 1))
    const plain = sodium.crypto_box_seal_open(
      Buffer.from(envelope!.sealed, 'base64url'),
      box.publicKey,
      box.privateKey,
    )
    const sealed = sodium.crypto_box_seal(plain, Buffer.from(me.receiveKey, 'base64url'))
    await post([{ stream: 1, sealed: Buffer.from(sealed).toString('base64url') }])
    expect(await client.receive(SHARE)).toEqual(received(0, { stream: 1, what: 'misplaced' }))
  })

  it('refuses one another device made', async () => {
    const impostor: DeviceSealer = (await deviceKeys()).sealer
    await post(await sealAll(impostor, me, RECORDS))
    expect(await client.receive(SHARE)).toEqual(received(0, { stream: 1, what: 'unsigned' }))
    expect(kept.files.kept.size).toBe(1)
    expect((await held()).envelopes).toEqual([])
  })

  it('refuses what does not open, and takes the real one when it comes', async () => {
    const [first] = await sealAll(home.sealer, me, RECORDS.slice(0, 1))
    await post([{ stream: 1, sealed: 'AAAA' }])
    const trouble = { stream: 1, what: 'unopened' }
    expect(await client.receive(SHARE)).toEqual(received(0, trouble))
    // An empty mailbox says nothing about it, so it is still said.
    meddle = (path) => (path === '/v1/envelopes' ? answering(200, { envelopes: [] })() : undefined)
    expect(await client.receive(SHARE)).toEqual(received(0, trouble))
    meddle = () => undefined
    await post([first!])
    expect(await client.receive(SHARE)).toEqual(received(1))
    expect(await client.read(SHARE)).toMatchObject({ trouble: null })
  })
})

describe('sharing that has ended (T5, T12)', () => {
  const give = async () => {
    await post(await sealAll(home.sealer, me, RECORDS))
    await client.receive(SHARE)
    expect(kept.files.kept.size).toBe(1)
  }

  it('deletes the check-ins and the keys, and says only that', async () => {
    await give()
    await home.client.endViewer(me.key)
    expect(await client.receive(SHARE)).toEqual({ kind: 'ended' })
    expect(kept.files.kept.size).toBe(0)
    expect(kept.secrets.kept.get('shares')).toBe(
      JSON.stringify({ version: 1, shares: [{ id: SHARE, ended: true }] }),
    )
    expect(await client.shares()).toEqual([{ id: SHARE, ended: true }])
    expect(await client.read(SHARE)).toEqual({ ended: true })
    const asked = paths.length
    expect(await client.receive(SHARE)).toEqual({ kind: 'ended' })
    expect(paths).toHaveLength(asked)
    await client.forget(SHARE)
    expect(await client.shares()).toEqual([])
  })

  it('deletes them when it ends between the delivery and its acknowledgement', async () => {
    await post(await sealAll(home.sealer, me, RECORDS))
    meddle = (path) => {
      if (path !== '/v1/ack') return undefined
      return answering(410, { status: 'ended' })()
    }
    expect(await client.receive(SHARE)).toEqual({ kind: 'ended' })
    expect(kept.files.kept.size).toBe(0)
  })

  it('shows none of them when killed before they were gone, and deletes them next time', async () => {
    await give()
    await home.client.endViewer(me.key)
    kept.files.before = () => {
      throw new Error('killed')
    }
    await expect(client.receive(SHARE)).rejects.toThrow('killed')
    kept.files.before = () => undefined
    client = open()
    expect(kept.files.kept.size).toBe(1)
    expect(await client.read(SHARE)).toEqual({ ended: true })
    expect(await client.receive(SHARE)).toEqual({ kind: 'ended' })
    expect(kept.files.kept.size).toBe(0)
  })

  it('deletes a copy this app cannot read, without fetching anything for it', async () => {
    await give()
    kept.files.kept.set(`check-ins-${SHARE}`, '{"version":2}')
    paths.length = 0
    await expect(client.receive(SHARE)).rejects.toThrow('newer version')
    expect(paths).toEqual(['/v1/deliveries'])
    expect(kept.files.kept.size).toBe(1)
    await home.client.endViewer(me.key)
    expect(await client.receive(SHARE)).toEqual({ kind: 'ended' })
    expect(kept.files.kept.size).toBe(0)
  })

  it.each([
    ['a 410 with no such body', 410, null, 'refused'],
    ['a proxy’s 410', 410, { error: 'gone' }, 'refused'],
    ['a 404', 404, { status: 'ended' }, 'refused'],
    ['a phone the relay does not know (T21)', 401, { error: 'not enrolled' }, 'not-known'],
    ['a clock that has drifted', 401, { error: 'outside the time window' }, 'clock'],
    ['a server that failed', 500, { status: 'ended' }, 'unreachable'],
  ])('is not what %s says: nothing is deleted', async (_what, status, body, kind) => {
    await give()
    meddle = answering(status, body)
    expect(await client.receive(SHARE)).toMatchObject({ kind })
    expect((await held()).envelopes).toHaveLength(4)
    expect(await client.shares()).toEqual([{ id: SHARE, ended: false }])
  })

  it('does not let a share still live be taken off the list', async () => {
    await expect(client.forget(SHARE)).rejects.toThrow('has ended')
    expect(await client.shares()).toHaveLength(1)
  })
})

describe('an answer that is not a mailbox', () => {
  it.each([
    ['no list', { envelopes: 'none' }],
    ['a number that is not one', { envelopes: [{ stream: 0, sealed: 'AAAA', postedAt: 1 }] }],
    ['a box that is not base64url', { envelopes: [{ stream: 1, sealed: '!', postedAt: 1 }] }],
  ])('is refused whole: %s', async (_what, body) => {
    meddle = answering(200, body)
    expect(await client.receive(SHARE)).toEqual({ kind: 'refused', status: 200 })
    expect(kept.files.kept.size).toBe(0)
  })

  it('is unreachable when nothing came', async () => {
    meddle = lost
    expect(await client.receive(SHARE)).toEqual({ kind: 'unreachable' })
  })
})

describe('what is kept, read back', () => {
  const NAME = `check-ins-${SHARE}`
  const file = () =>
    JSON.parse(kept.files.kept.get(NAME) ?? '') as {
      version: number
      envelopes: { signed: string; signature: string }[]
      trouble: unknown
    }
  beforeEach(async () => {
    await post(await sealAll(home.sealer, me, RECORDS))
    await client.receive(SHARE)
  })

  it.each<[string, (f: ReturnType<typeof file>) => void]>([
    ['one changed', (f) => (f.envelopes[1]!.signed = f.envelopes[1]!.signed.replace('two', 'ten'))],
    ['the last one changed', (f) => (f.envelopes[3]!.signed += ' ')],
    ['one missing', (f) => f.envelopes.splice(1, 1)],
    ['the last signature another’s', (f) => (f.envelopes[3]!.signature = f.envelopes[0]!.signature)],
    ['a signature that is not one', (f) => (f.envelopes[0]!.signature = 'x')],
    ['trouble that is not one', (f) => (f.trouble = { stream: 1, what: 'odd' })],
  ])('is refused with %s, and left as it is', async (_what, change) => {
    const f = file()
    change(f)
    const text = JSON.stringify(f)
    kept.files.kept.set(NAME, text)
    await expect(client.read(SHARE)).rejects.toThrow(UnreadableKeptError)
    await expect(client.receive(SHARE)).rejects.toThrow(UnreadableKeptError)
    expect(kept.files.kept.get(NAME)).toBe(text)
  })

  it('is refused under another device’s key', async () => {
    const store = createCheckInStore(kept.files)
    const { keys } = await deviceKeys()
    await expect(store.load({ share: SHARE, viewer: me.key, device: keys.key })).rejects.toThrow('not signed')
  })

  it('names what each link rests on: the exact text', async () => {
    const { envelopes } = file()
    expect(envelopes[0]?.signed.split('\n')[3]).toBe(FIRST_LINK)
    for (const [i, { signed }] of envelopes.slice(1).entries()) {
      expect(signed.split('\n')[3]).toBe(await sha256Hex(envelopes[i]!.signed))
    }
  })
})
