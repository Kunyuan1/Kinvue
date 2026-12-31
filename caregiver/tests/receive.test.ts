import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import sodium from 'libsodium-wrappers'
import { FIRST_LINK } from '@kinvue/core/sync/envelope'
import { deletionMessage } from '@kinvue/core/sync/message'
import { type DeviceSealer, signEnding } from '../../app/main/envelope-seal'
import { CHECK_INS_VERSION, createCheckInStore, type Held, whoseOf } from '../check-ins'
import {
  newSecrets,
  openFromStorage,
  publicKeys,
  random32,
  sealForStorage,
  sha256Hex,
} from '../crypto'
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
    thisMachine: true,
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
  const filesKey = await random32()
  share = { id: SHARE, ended: false, name: null, pairedAt: null, address: home.base, device: home.keys, secrets, filesKey, voidCards: [], countdown: null, lost: null }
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
const held = async (): Promise<Held> =>
  createCheckInStore(kept.files).load(await whoseOf(share))
const acked = async (): Promise<number | undefined> =>
  (await home.relay.deliveries(home.clock.at)).viewers[0]?.ackedThrough
const received = (added: number, trouble: unknown = null, ack = 'done') => ({
  kind: 'received',
  added,
  trouble,
  ack,
})
/** The relay as it chooses to answer the mailbox: these, whatever it holds. */
const serving = (...envelopes: { stream: number; sealed: string }[]) => {
  meddle = (path) =>
    path === '/v1/envelopes'
      ? answering(200, { envelopes: envelopes.map(({ stream, sealed }) => ({ stream, sealed })) })()
      : undefined
}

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
    expect(await client.receive(SHARE)).toEqual(received(4, null, 'owed'))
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
    expect(await client.receive(SHARE)).toEqual(received(0, trouble, 'owed'))
    expect(await acked()).toBe(0)
    expect(JSON.stringify((await held()).envelopes[0])).toContain(JSON.stringify('{"kind":"test","n":1}').slice(1, -1))
    // Said again after a restart, from what is kept.
    expect(await open().read(SHARE)).toMatchObject({ trouble })
  })
})

describe('a check-in deleted at the check-in computer (KV-325)', () => {
  const [ONE, TWO, THREE, FOUR] = ['one', 'two', 'three', 'four'].map((id) => JSON.stringify({ kind: 'check-in', record: { id, said: `${id}!` } }))

  it('is gone from what is kept when the deletion is acknowledged, and what follows is held to its link', async () => {
    const stream = await sealAll(home.sealer, me, [ONE!, TWO!, deletionMessage('one'), RECORDS[0]!])
    await post(stream.slice(0, 2))
    expect(await client.receive(SHARE)).toEqual(received(2))
    await post(stream.slice(2, 3))
    expect(await client.receive(SHARE)).toEqual(received(1))
    expect(await acked()).toBe(3)
    const { envelopes } = await held()
    expect(envelopes[0]).toEqual({ deleted: stream[0]!.link })
    expect(JSON.stringify(envelopes)).not.toContain('one!')
    expect(JSON.stringify(envelopes)).toContain('two!')
    client = open()
    await post(stream.slice(3))
    expect(await client.receive(SHARE)).toEqual(received(1))
  })

  it('is known again by its link, and anything else at its number is refused', async () => {
    const stream = await sealAll(home.sealer, me, [ONE!, deletionMessage('one')])
    const [other] = await sealAll(home.sealer, me, [TWO!])
    await post(stream)
    await client.receive(SHARE)
    serving(stream[0]!)
    expect(await client.receive(SHARE)).toMatchObject({ trouble: null })
    serving(other!)
    expect(await client.receive(SHARE)).toMatchObject({ trouble: { stream: 1, what: 'changed' } })
  })

  it('is refused, read back, with a link that is not one or that the next does not name', async () => {
    const stream = await sealAll(home.sealer, me, [ONE!, TWO!, deletionMessage('one')])
    await post(stream)
    await client.receive(SHARE)
    const good = await held()
    const store = createCheckInStore(kept.files)
    for (const deleted of ['x', 'f'.repeat(64)]) {
      await store.save(await whoseOf(share), { ...good, envelopes: [{ deleted }, ...good.envelopes.slice(1)] })
      await expect(held()).rejects.toThrow('does not check')
    }
    // With nothing after it to name its link, it still has to be one.
    await store.save(await whoseOf(share), { ...good, envelopes: [{ deleted: 'x' }] })
    await expect(held()).rejects.toThrow('does not check')
    await store.save(await whoseOf(share), good)
    expect(await held()).toEqual(good)
  })

  it('is refused, read back, with a text before a deleted one that the check-in device did not sign (review of #326)', async () => {
    // Two apart, so that each run of texts has one deleted after it, and none is the last.
    const stream = await sealAll(home.sealer, me, [ONE!, TWO!, THREE!, FOUR!, deletionMessage('two'), deletionMessage('four')])
    await post(stream)
    await client.receive(SHARE)
    const good = await held()
    expect(good.envelopes.map((e) => 'deleted' in e)).toEqual([false, true, false, true, false, false])
    const store = createCheckInStore(kept.files)
    const { signed, signature } = good.envelopes[0] as { signed: string; signature: string }
    for (const [at, was, now] of [[0, 'one!', 'fine'], [2, 'three!', 'finest']] as const) {
      const one = good.envelopes[at] as { signed: string; signature: string }
      expect(one.signed).toContain(was)
      const changed = { ...one, signed: one.signed.replace(was, now) }
      // Whoever holds the key it is sealed under can write this, and every link still holds.
      await store.save(await whoseOf(share), { ...good, envelopes: good.envelopes.with(at, changed) })
      await expect(held()).rejects.toThrow(`number ${at + 1} is not signed`)
    }
    // A signature of the device's, but not over this text.
    const other = { ...(good.envelopes[2] as { signed: string; signature: string }), signature }
    expect(signed).not.toBe(other.signed)
    await store.save(await whoseOf(share), { ...good, envelopes: good.envelopes.with(2, other) })
    await expect(held()).rejects.toThrow('number 3 is not signed')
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
    expect(await client.receive(SHARE)).toEqual(received(0, { stream: 2, what: 'misplaced' }, 'owed'))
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

describe('what stopped a delivery, once recorded (review of #316)', () => {
  it('is not cleared by copies of what is already held, which say nothing about it', async () => {
    const stream = await sealAll(home.sealer, me, RECORDS)
    const forged = await sealAll((await deviceKeys()).sealer, me, RECORDS)
    await post(stream)
    serving(stream[0]!, stream[1]!)
    expect(await client.receive(SHARE)).toMatchObject({ added: 2, trouble: null })
    serving(forged[2]!)
    const trouble = { stream: 3, what: 'unsigned' }
    expect(await client.receive(SHARE)).toMatchObject({ added: 0, trouble })
    serving(stream[0]!, stream[1]!)
    expect(await client.receive(SHARE)).toMatchObject({ added: 0, trouble })
    expect(await open().read(SHARE)).toMatchObject({ trouble })
    // Only the real third one clears it.
    serving(stream[2]!)
    expect(await client.receive(SHARE)).toMatchObject({ added: 1, trouble: null })
  })

  it('is cleared when the genuine copy of a changed one comes', async () => {
    const [first] = await sealAll(home.sealer, me, RECORDS.slice(0, 1))
    const [other] = await sealAll(home.sealer, me, RECORDS.slice(1, 2))
    serving(first!)
    await client.receive(SHARE)
    serving(other!)
    expect(await client.receive(SHARE)).toMatchObject({ trouble: { stream: 1, what: 'changed' } })
    serving(first!)
    expect(await client.receive(SHARE)).toMatchObject({ added: 0, trouble: null })
  })
})

describe('an acknowledgement the relay refuses', () => {
  it('is told apart from one that was lost', async () => {
    // The relay let the first go by its own retention while the phone held it unacknowledged.
    const stream = await sealAll(home.sealer, me, RECORDS.slice(0, 2))
    await post([stream[1]!])
    serving(stream[0]!, stream[1]!)
    expect(await client.receive(SHARE)).toEqual(received(2, null, 'refused'))
    meddle = (path) => (path === '/v1/ack' ? lost() : undefined)
    expect(await client.receive(SHARE)).toEqual(received(0, null, 'owed'))
  })
})

describe('what the caregiver calls someone (KV-318)', () => {
  it('is kept, and is refused in words when it is no name or someone else’s here', async () => {
    const other = '99999999-2222-4333-8444-555555555555'
    const { shares } = JSON.parse(kept.secrets.kept.get('shares')!) as { shares: object[] }
    kept.secrets.kept.set(
      'shares',
      JSON.stringify({ version: 1, shares: [...shares, { ...shares[0], id: other, name: 'Dad' }] }),
    )
    client = open()
    expect(await client.rename(SHARE, 'Mum')).toEqual({ ok: true })
    // Its own name again is no clash; another's is, however it is written.
    expect(await client.rename(SHARE, 'MUM')).toEqual({ ok: true })
    expect(await client.rename(SHARE, ' dad')).toMatchObject({ ok: false, words: expect.stringContaining('already follow') as unknown })
    expect(await client.rename(SHARE, ' ')).toMatchObject({ ok: false })
    expect((await client.shares()).map((s) => s.name)).toEqual(['MUM', 'Dad'])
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
      JSON.stringify({ version: 2, shares: [{ id: SHARE, ended: true, name: null }] }),
    )
    expect(await client.shares()).toEqual([{ id: SHARE, ended: true, name: null, pairedAt: null }])
    expect(await client.read(SHARE)).toEqual({ ended: true })
    const asked = paths.length
    expect(await client.receive(SHARE)).toEqual({ kind: 'ended' })
    expect(paths).toHaveLength(asked)
    await client.forget(SHARE)
    expect(await client.shares()).toEqual([])
  })

  it('deletes them when it ends between the delivery and its acknowledgement', async () => {
    await post(await sealAll(home.sealer, me, RECORDS))
    const over = { status: 'ended', ending: await signEnding(home.secrets, me.key) }
    meddle = (path) => {
      if (path !== '/v1/ack') return undefined
      return answering(410, over)()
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
    // Reading it is asking about it, and a screen may never ask to receive it again.
    expect(await client.read(SHARE)).toEqual({ ended: true })
    expect(kept.files.kept.size).toBe(0)
  })

  it('says it ended though the check-ins cannot be deleted yet, and tries again', async () => {
    await give()
    await home.client.endViewer(me.key)
    kept.files.before = () => {
      throw new Error('busy')
    }
    await expect(client.receive(SHARE)).rejects.toThrow('busy')
    expect(await client.read(SHARE)).toEqual({ ended: true })
    kept.files.before = () => undefined
    expect(await client.receive(SHARE)).toEqual({ kind: 'ended' })
    expect(kept.files.kept.size).toBe(0)
  })

  it('deletes a copy this app cannot read, without fetching anything for it', async () => {
    await give()
    kept.files.kept.set(`check-ins-${SHARE}`, '{"version":99}')
    paths.length = 0
    await expect(client.receive(SHARE)).rejects.toThrow('newer version')
    expect(paths).toEqual(['/v1/standing'])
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
    expect(await client.shares()).toEqual([{ id: SHARE, ended: false, name: null, pairedAt: null }])
  })

  describe('said by the relay, and not signed by the check-in device (KV-317, T13)', () => {
    const UNCONFIRMED = { kind: 'ended-unconfirmed' }
    const saysEnded = async () => {
      meddle = answering(410, { status: 'ended' })
      expect(await client.receive(SHARE)).toEqual(UNCONFIRMED)
    }
    const nothingGone = async () => {
      expect((await held()).envelopes).toHaveLength(4)
      expect(await client.read(SHARE)).toMatchObject({ ended: false })
      expect(kept.secrets.kept.get('shares')).toContain(share.filesKey)
    }

    it.each<[string, () => Promise<unknown>]>([
      ['with nothing to show for it', async () => undefined],
      ['with something that is no signature', async () => 'signed'],
      ['signed by whoever runs the relay', async () => signEnding((await deviceKeys()).secrets, me.key)],
      ['signed for another phone', async () => signEnding(home.secrets, home.keys.key)],
      ['signed by this phone itself', async () => signEnding({
        signSeed: Buffer.from(share.secrets.signSeed, 'base64url'),
        receiveSecret: Buffer.from(share.secrets.receiveSecret, 'base64url'),
      }, me.key)],
    ])('deletes nothing: %s', async (_what, ending) => {
      await give()
      meddle = answering(410, { status: 'ended', ending: await ending() })
      expect(await client.receive(SHARE)).toEqual(UNCONFIRMED)
      await nothingGone()
      // The relay honest again, or never having ended anything: it goes on as it was.
      meddle = () => undefined
      expect(await client.receive(SHARE)).toEqual(received(0))
    })

    it('deletes nothing for the real relay’s own word, and does once the signature comes', async () => {
      await give()
      await home.relay.revoke(me.key, home.clock.at)
      expect(await client.receive(SHARE)).toEqual(UNCONFIRMED)
      await nothingGone()
      await home.client.endViewer(me.key)
      expect(await client.receive(SHARE)).toEqual({ kind: 'ended' })
      expect(kept.files.kept.size).toBe(0)
    })

    it('keeps what had just come, when it is said to the acknowledgement', async () => {
      await post(await sealAll(home.sealer, me, RECORDS))
      meddle = (path) => (path === '/v1/ack' ? answering(410, { status: 'ended' })() : undefined)
      expect(await client.receive(SHARE)).toEqual(UNCONFIRMED)
      await nothingGone()
    })

    it('leaves a copy this app cannot read, which a newer one might', async () => {
      await give()
      kept.files.kept.set(`check-ins-${SHARE}`, '{"version":99}')
      await expect(client.receive(SHARE)).rejects.toThrow('newer version')
      await home.relay.revoke(me.key, home.clock.at)
      expect(await client.receive(SHARE)).toEqual(UNCONFIRMED)
      expect(kept.files.kept.size).toBe(1)
      await expect(client.read(SHARE)).rejects.toThrow('newer version')
      // And the caregiver may let it go, as any other (review of #324).
      await client.stopFollowing(SHARE)
      expect(kept.files.kept.size).toBe(0)
      expect(await client.shares()).toEqual([])
    })

    it('still says what stopped a delivery the relay ended partway (review of #324)', async () => {
      const stream = await sealAll(home.sealer, me, RECORDS)
      const waiting = [stream[0], stream[2]].map((e) => ({ stream: e?.stream, sealed: e?.sealed }))
      meddle = (path) =>
        path === '/v1/ack'
          ? answering(410, { status: 'ended' })()
          : answering(200, { envelopes: waiting })()
      expect(await client.receive(SHARE)).toEqual(UNCONFIRMED)
      expect((await held()).envelopes).toHaveLength(1)
      expect(await client.read(SHARE)).toMatchObject({ trouble: { stream: 2, what: 'missing' } })
    })

    it('is remembered until the relay hands over a mailbox, not for one answer (review of #324)', async () => {
      await give()
      expect(client.saidEnded(SHARE)).toBe(false)
      await saysEnded()
      for (const status of [500, 404]) {
        meddle = answering(status, {})
        await client.receive(SHARE)
        expect(client.saidEnded(SHARE)).toBe(true)
      }
      meddle = () => undefined
      expect(await client.receive(SHARE)).toMatchObject({ kind: 'received' })
      expect(client.saidEnded(SHARE)).toBe(false)
    })

    it('is the only live share the caregiver can leave from here (review of #324)', async () => {
      await give()
      await expect(client.stopFollowing(SHARE)).resolves.toBe(false)
      expect(await client.read(SHARE)).toMatchObject({ ended: false })
    })

    it('goes when the caregiver says so: check-ins, keys and the line in the list', async () => {
      await give()
      await saysEnded()
      await client.stopFollowing(SHARE)
      expect(kept.files.kept.size).toBe(0)
      expect(await client.shares()).toEqual([])
      expect(JSON.stringify([...kept.secrets.kept])).not.toContain(share.filesKey)
    })

    it('never shows them again once that began, though it was killed partway', async () => {
      await give()
      await saysEnded()
      kept.files.before = () => {
        throw new Error('killed')
      }
      await expect(client.stopFollowing(SHARE)).rejects.toThrow('killed')
      expect(kept.secrets.kept.get('shares')).not.toContain(share.filesKey)
      // That they left, and not that sharing ended, after a restart too (review of #366).
      client = open()
      expect(await client.read(SHARE)).toEqual({ ended: true, left: true })
      expect(await client.shares()).toEqual([{ id: SHARE, ended: true, left: true, name: null, pairedAt: null }])
      kept.files.before = () => undefined
      await client.stopFollowing(SHARE)
      expect(kept.files.kept.size).toBe(0)
      expect(await client.shares()).toEqual([])
    })
  })

  describe('from a relay that has been no use for a week (KV-364)', () => {
    const DAY = 24 * 60 * 60 * 1000
    /** Asked once a day, for so many days more. */
    const daily = async (days: number): Promise<void> => {
      for (let day = 0; day < days; day++) {
        home.clock.at += DAY
        await client.receive(SHARE).catch(() => undefined)
      }
    }

    it.each<[string, () => Promise<Response>]>([
      ['does not answer', lost],
      ['does not know this phone', answering(401, { error: 'not enrolled' })],
      ['is somebody else’s site by now', answering(200, 'For sale')],
      ['fails', answering(500, {})],
    ])('one that %s may be left then, and not before, after a restart too', async (_what, answer) => {
      await give()
      meddle = answer
      const first = home.clock.at + DAY
      await daily(7)
      expect(await client.lostSince(SHARE)).toBeNull()
      await expect(client.stopFollowing(SHARE)).resolves.toBe(false)
      expect((await held()).envelopes).toHaveLength(4)
      await daily(1)
      client = open()
      expect(await client.lostSince(SHARE)).toBe(first)
      await client.stopFollowing(SHARE)
      expect(kept.files.kept.size).toBe(0)
      expect(await client.shares()).toEqual([])
      expect(JSON.stringify([...kept.secrets.kept])).not.toContain(share.filesKey)
    })

    it('does nothing when the relay answers while it waits its turn (review of #366)', async () => {
      await give()
      meddle = lost
      await daily(8)
      // Nothing is meddled with now: this ask is answered.
      meddle = () => undefined
      const asking = client.receive(SHARE)
      expect(await client.stopFollowing(SHARE)).toBe(false)
      expect(await asking).toEqual(received(0))
      expect(await client.shares()).toMatchObject([{ id: SHARE, ended: false }])
      expect((await held()).envelopes).toHaveLength(4)
    })

    it('is not offered while it receives, though that cannot be written (review of #366)', async () => {
      await give()
      meddle = lost
      await daily(8)
      kept.secrets.before = () => {
        throw new Error('disk full')
      }
      meddle = () => undefined
      expect(await client.receive(SHARE)).toEqual(received(0))
      expect(await client.lostSince(SHARE)).toBeNull()
      expect(await client.stopFollowing(SHARE)).toBe(false)
      // Written at the next ask that can be, with nothing new to say.
      kept.secrets.before = () => undefined
      await client.receive(SHARE)
      expect(await open().lostSince(SHARE)).toBeNull()
    })

    it('counts on from what could not be written', async () => {
      kept.secrets.before = () => {
        throw new Error('disk full')
      }
      meddle = lost
      await daily(8)
      expect(await client.lostSince(SHARE)).not.toBeNull()
      expect(await open().lostSince(SHARE)).toBeNull()
      // And lets go of it, with nothing kept to change.
      meddle = () => undefined
      await client.receive(SHARE)
      expect(await client.lostSince(SHARE)).toBeNull()
    })

    it('is known while an ask of the relay hangs (review of #366)', async () => {
      meddle = lost
      await daily(8)
      let giveUp = (_why: Error): void => undefined
      let asking: Promise<unknown> | undefined
      await new Promise<void>((begun) => {
        meddle = () =>
          new Promise<Response>((_answer, fail) => {
            giveUp = fail
            begun()
          })
        asking = client.receive(SHARE)
      })
      expect(await client.lostSince(SHARE)).not.toBeNull()
      giveUp(new Error('gave up'))
      expect(await asking).toEqual({ kind: 'unreachable' })
    })

    it('takes it back at the first mailbox, and counts from the beginning', async () => {
      await give()
      meddle = lost
      await daily(8)
      expect(await client.lostSince(SHARE)).not.toBeNull()
      meddle = () => undefined
      expect(await client.receive(SHARE)).toEqual(received(0))
      expect(await client.lostSince(SHARE)).toBeNull()
      await expect(client.stopFollowing(SHARE)).resolves.toBe(false)
      meddle = lost
      await daily(7)
      expect(await client.lostSince(SHARE)).toBeNull()
    })

    it.each<[string, () => Promise<Response>, boolean]>([
      ['a clock that has drifted', answering(401, { error: 'outside the time window' }), true],
      ['an ending nobody signed', answering(410, { status: 'ended' }), true],
      ['that clock, with check-ins that do not open', answering(401, { error: 'outside the time window' }), false],
      ['that ending, with check-ins that do not open', answering(410, { status: 'ended' }), false],
    ])('neither counts %s, nor starts again at it', async (_what, answer, opens) => {
      await give()
      if (!opens) kept.files.kept.set(`check-ins-${SHARE}`, '{"version":99}')
      meddle = answer
      await daily(9)
      expect(await client.lostSince(SHARE)).toBeNull()
      meddle = lost
      await daily(4)
      meddle = answer
      await daily(1)
      meddle = lost
      await daily(3)
      expect(await client.lostSince(SHARE)).not.toBeNull()
    })

    it('counts, and lets go, where the check-ins do not open either', async () => {
      await give()
      kept.files.kept.set(`check-ins-${SHARE}`, '{"version":99}')
      await daily(9)
      expect(await client.lostSince(SHARE)).toBeNull()
      meddle = lost
      await daily(8)
      expect(await client.lostSince(SHARE)).not.toBeNull()
      await client.stopFollowing(SHARE)
      expect(kept.files.kept.size).toBe(0)
    })

    it('writes nothing for an ask that adds nothing, and hides no answer when it cannot be kept', async () => {
      meddle = lost
      await client.receive(SHARE)
      const before = kept.secrets.writes.length
      await client.receive(SHARE)
      meddle = () => undefined
      await client.receive(SHARE)
      expect(kept.secrets.writes.length).toBe(before + 1)
      await client.receive(SHARE)
      expect(kept.secrets.writes.length).toBe(before + 1)
      kept.secrets.before = () => {
        throw new Error('disk full')
      }
      meddle = lost
      expect(await client.receive(SHARE)).toEqual({ kind: 'unreachable' })
    })

    it('leaves the others followed on this phone, and frees the name', async () => {
      const store = createShareStore(kept.secrets)
      const other = { ...share, id: '22222222-2222-4333-8444-555555555555', secrets: await newSecrets() }
      await store.add(other)
      await client.rename(SHARE, 'Mum')
      expect(await client.rename(other.id, 'Mum')).toMatchObject({ ok: false })
      meddle = lost
      await daily(8)
      await client.stopFollowing(SHARE)
      expect((await client.shares()).map((s) => s.id)).toEqual([other.id])
      expect(await client.rename(other.id, 'Mum')).toEqual({ ok: true })
    })
  })

  it('does not let a share still live be taken off the list', async () => {
    await expect(client.forget(SHARE)).rejects.toThrow('has ended')
    expect(await client.shares()).toHaveLength(1)
  })
})

describe('an answer that is not a mailbox', () => {
  it.each([
    ['no list', { envelopes: 'none' }],
    ['a number that is not one', { envelopes: [{ stream: 0, sealed: 'AAAA' }] }],
    ['a box that is not base64url', { envelopes: [{ stream: 1, sealed: '!' }] }],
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
  interface Inside {
    envelopes: { signed: string; signature: string }[]
    trouble: unknown
  }
  const sealedIn = (): string =>
    (JSON.parse(kept.files.kept.get(NAME) ?? '') as { sealed: string }).sealed
  const file = async (): Promise<Inside> =>
    JSON.parse((await openFromStorage(share.filesKey, sealedIn())) ?? '') as Inside
  beforeEach(async () => {
    await post(await sealAll(home.sealer, me, RECORDS))
    await client.receive(SHARE)
  })

  it.each<[string, (f: Inside) => void]>([
    ['one changed', (f) => (f.envelopes[1]!.signed = f.envelopes[1]!.signed.replace('two', 'ten'))],
    ['the last one changed', (f) => (f.envelopes[3]!.signed += ' ')],
    ['one missing', (f) => f.envelopes.splice(1, 1)],
    ['the last signature another’s', (f) => (f.envelopes[3]!.signature = f.envelopes[0]!.signature)],
    ['a signature that is not one', (f) => (f.envelopes[0]!.signature = 'x')],
    ['trouble that is not one', (f) => (f.trouble = { stream: 1, what: 'odd' })],
  ])('is refused with %s, and left as it is', async (_what, change) => {
    const f = await file()
    change(f)
    const sealed = await sealForStorage(share.filesKey, JSON.stringify(f))
    const text = JSON.stringify({ version: CHECK_INS_VERSION, sealed })
    kept.files.kept.set(NAME, text)
    await expect(client.read(SHARE)).rejects.toThrow(UnreadableKeptError)
    await expect(client.receive(SHARE)).rejects.toThrow(UnreadableKeptError)
    expect(kept.files.kept.get(NAME)).toBe(text)
  })

  it('holds nothing readable, and nothing opens it once the share has ended (T12)', async () => {
    const { filesKey } = share
    const backup = kept.files.kept.get(NAME) ?? ''
    expect(Object.keys(JSON.parse(backup) as object).sort()).toEqual(['sealed', 'version'])
    expect(Buffer.from(sealedIn(), 'base64url').toString('latin1')).not.toContain('kinvue-envelope')
    await home.client.endViewer(me.key)
    await client.receive(SHARE)
    // Whatever kept a copy of the files: the key to it was only ever in secure storage.
    expect(backup).not.toContain(filesKey)
    expect(JSON.stringify([...kept.secrets.kept])).not.toContain(filesKey)
    expect(await openFromStorage(await random32(), (JSON.parse(backup) as { sealed: string }).sealed)).toBeNull()
  })

  it('is sealed afresh each time, never twice with the same nonce', async () => {
    const [one, two] = [await sealForStorage(share.filesKey, 'x'), await sealForStorage(share.filesKey, 'x')]
    expect(one.slice(0, 32)).not.toBe(two.slice(0, 32))
  })

  it('is refused for one byte changed, an earlier signature’s included', async () => {
    // Taken as it was, the genuine envelope arriving again would read as `changed`: the
    // relay blamed for damage on this phone, and the share stopped for good.
    const bytes = Buffer.from(sealedIn(), 'base64url')
    bytes[60] = (bytes[60] ?? 0) ^ 1
    kept.files.kept.set(NAME, JSON.stringify({ version: CHECK_INS_VERSION, sealed: bytes.toString('base64url') }))
    await expect(client.receive(SHARE)).rejects.toThrow('do not open')
  })

  it('is refused under another device’s key', async () => {
    const store = createCheckInStore(kept.files)
    const { keys } = await deviceKeys()
    await expect(store.load({ ...(await whoseOf(share)), device: keys.key })).rejects.toThrow('not signed')
  })

  it('names what each link rests on: the exact text', async () => {
    const { envelopes } = await file()
    expect(envelopes[0]?.signed.split('\n')[3]).toBe(FIRST_LINK)
    for (const [i, { signed }] of envelopes.slice(1).entries()) {
      expect(signed.split('\n')[3]).toBe(await sha256Hex(envelopes[i]!.signed))
    }
  })
})
