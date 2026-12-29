import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ENROL_TOKEN_TTL_MS, REQUEST_WINDOW_MS, ROUTES } from '@kinvue/core/sync/protocol'
import { createRelayServer, MAX_FAILED_ATTEMPTS } from '../../relay/server'
import { createRelayStore, type RelayStore } from '../../relay/store'
import { type DeviceSecrets, publicKeys, signCard, signEnding, signRequest, signVoidCard } from '../main/envelope-seal'
import {
  createRelayClient,
  createRelayTransport,
  type RelayClient,
  type RelayTransport,
} from '../main/relay-client'

/**
 * The relay client against the real relay (KV-282), over real HTTP on loopback: the bytes
 * the device signs are the bytes the relay checks, and each enrolment outcome the client
 * reads is one the relay gives. A drift between the two fails here, not in a household.
 */

let dir: string
let store: RelayStore
let server: Server
let address: string
let relayClock: number

const secrets = (): DeviceSecrets => ({
  signSeed: new Uint8Array(randomBytes(32)),
  receiveSecret: new Uint8Array(randomBytes(32)),
})

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kinvue-relay-client-'))
  store = createRelayStore(join(dir, 'relay.json'))
  relayClock = Date.now()
  server = createRelayServer({ store, now: () => relayClock })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve))
  await rm(dir, { recursive: true, force: true })
})

/** What the transport asked of the relay, by method and path. */
let asked: string[] = []

const transportOf = (keys: DeviceSecrets, now = () => relayClock): RelayTransport =>
  createRelayTransport({
    address,
    signer: {
      keys: () => publicKeys(keys),
      sign: (request) => signRequest(keys, request),
      signEnding: (viewer) => signEnding(keys, viewer),
      signCard: (c) => signCard(keys, c),
      signVoidCard: (c) => signVoidCard(keys, c),
    },
    now,
    fetch: (input, init) => {
      asked.push(`${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`)
      return fetch(input, init)
    },
  })

const clientOf = (keys: DeviceSecrets, now?: () => number): RelayClient =>
  createRelayClient(transportOf(keys, now))

beforeEach(() => {
  asked = []
})

describe('against the relay', () => {
  it('enrols with the token, and is then known', async () => {
    const client = clientOf(secrets())
    expect(await client.enrolled()).toBe(false)
    expect(await client.enrol(await store.issueToken(relayClock))).toEqual({ outcome: 'enrolled' })
    expect(await client.enrolled()).toBe(true)
  })

  it("is signed as the relay checks: a device's route answers once enrolled", async () => {
    const keys = secrets()
    await clientOf(keys).enrol(await store.issueToken(relayClock))
    const transport = transportOf(keys)
    const answer = await transport.request('GET', ROUTES.deliveries)
    expect(answer).toEqual({ status: 200, body: { viewers: [] } })
    const opened = await transport.request('POST', ROUTES.pairings)
    expect(opened?.status).toBe(201)
  })

  it('is signed as sent where the URL rewrites the path (review of #284)', async () => {
    const keys = secrets()
    await clientOf(keys).enrol(await store.issueToken(relayClock))
    const answer = await transportOf(keys).request('GET', '/v1/elsewhere/../deliveries')
    expect(answer).toEqual({ status: 200, body: { viewers: [] } })
  })

  it('is answered enrolled again when it asks with the token it used: the lost answer', async () => {
    const keys = secrets()
    const token = await store.issueToken(relayClock)
    expect(await clientOf(keys).enrol(token)).toEqual({ outcome: 'enrolled' })
    // The relay has forgotten the token, and answers the device's own keys again (review
    // of #284): no question after it was needed.
    asked = []
    expect(await clientOf(keys).enrol(token)).toEqual({ outcome: 'enrolled' })
    expect(asked).toEqual([`POST ${ROUTES.enrol}`])
  })

  it('ends a share with the signature its phone checks, though the answer is lost (KV-317)', async () => {
    const keys = secrets()
    await clientOf(keys).enrol(await store.issueToken(relayClock))
    const ana = await publicKeys(secrets())
    await store.enrolViewer(ana.key, ana.receiveKey, relayClock)
    const deaf = createRelayClient(
      createRelayTransport({
        address,
        signer: {
          keys: () => publicKeys(keys),
          sign: (request) => signRequest(keys, request),
          signEnding: (viewer) => signEnding(keys, viewer),
          signCard: (c) => signCard(keys, c),
          signVoidCard: (c) => signVoidCard(keys, c),
        },
        now: () => relayClock,
        fetch: async (input, init) => {
          await fetch(input, init)
          throw new TypeError('network')
        },
      }),
    )
    expect(await deaf.endViewer(ana.key)).toBeNull()
    const ending = await signEnding(keys, ana.key)
    expect(await store.endingOf(ana.key)).toBe(ending)
    // Asked again, as one still being removed is: ended already, and the same one kept.
    expect(await clientOf(keys).endViewer(ana.key)).toEqual({ status: 204, body: null })
    expect(await store.endingOf(ana.key)).toBe(ending)
  })

  it('is enrolled when its address is closed to enrolment, by asking (review of #284)', async () => {
    const keys = secrets()
    await clientOf(keys).enrol(await store.issueToken(relayClock))
    // Strangers on this address spend its failed attempts.
    for (let i = 0; i < MAX_FAILED_ATTEMPTS; i += 1) {
      expect(await clientOf(secrets()).enrol('abcdefghijklmnopqrstuv')).toMatchObject({
        outcome: 'token-refused',
      })
    }
    asked = []
    expect(await clientOf(keys).enrol('abcdefghijklmnopqrstuv')).toEqual({ outcome: 'enrolled' })
    expect(asked).toEqual([`POST ${ROUTES.enrol}`, `GET ${ROUTES.deliveries}`])
    expect(await clientOf(secrets()).enrol('abcdefghijklmnopqrstuv')).toMatchObject({
      outcome: 'too-many',
      status: 429,
    })
  })

  it('says T17 to a device whose token someone else used first', async () => {
    const token = await store.issueToken(relayClock)
    expect(await clientOf(secrets()).enrol(token)).toEqual({ outcome: 'enrolled' })
    const result = await clientOf(secrets()).enrol(token)
    expect(result).toMatchObject({ outcome: 'token-refused', status: 401 })
  })

  it('says T17 to a token the relay never gave', async () => {
    await store.issueToken(relayClock)
    const result = await clientOf(secrets()).enrol('abcdefghijklmnopqrstuv')
    expect(result).toMatchObject({ outcome: 'token-refused', status: 401 })
  })

  it('says a token past its time is refused as T17 says', async () => {
    const token = await store.issueToken(relayClock)
    relayClock += ENROL_TOKEN_TTL_MS + 1
    const result = await clientOf(secrets()).enrol(token)
    expect(result).toMatchObject({ outcome: 'token-refused', status: 401 })
  })

  it('says another device to a relay that has one, given another way (review of #284)', async () => {
    // A token is never issued once a device is enrolled, so only a device written into the
    // relay's file directly, as here, leaves a token beside one.
    const token = await store.issueToken(relayClock)
    const other = await publicKeys(secrets())
    await store.enrolDevice(other.key, other.receiveKey, relayClock)
    const result = await clientOf(secrets()).enrol(token)
    expect(result).toMatchObject({ outcome: 'another-device', status: 409 })
  })

  it('says a clock out of the window is a clock, and the token is not used', async () => {
    const token = await store.issueToken(relayClock)
    const ahead = clientOf(secrets(), () => relayClock + REQUEST_WINDOW_MS + 1000)
    expect(await ahead.enrol(token)).toMatchObject({ outcome: 'clock', status: 401 })
    expect(await clientOf(secrets()).enrol(token)).toEqual({ outcome: 'enrolled' })
  })

  it('says a relay that cannot be reached cannot', async () => {
    await new Promise((resolve) => server.close(resolve))
    const result = await clientOf(secrets()).enrol('abcdefghijklmnopqrstuv')
    expect(result).toMatchObject({ outcome: 'unreachable', status: null })
    server = createRelayServer({ store, now: () => relayClock })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  })
})
