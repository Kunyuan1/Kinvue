import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ENROL_TOKEN_TTL_MS, REQUEST_WINDOW_MS, ROUTES } from '@kinvue/core/sync/protocol'
import { createRelayServer } from '../../relay/server'
import { createRelayStore, type RelayStore } from '../../relay/store'
import type { DeviceSecrets } from '../main/envelope-seal'
import { createRelayClient, type RelayClient } from '../main/relay-client'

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

const clientOf = (keys: DeviceSecrets, now = () => relayClock): RelayClient =>
  createRelayClient({ address, secrets: keys, now })

describe('against the relay', () => {
  it('enrols with the token, and is then known', async () => {
    const client = clientOf(secrets())
    expect(await client.enrolled()).toBe(false)
    expect(await client.enrol(await store.issueToken(relayClock))).toEqual({ outcome: 'enrolled' })
    expect(await client.enrolled()).toBe(true)
  })

  it("is signed as the relay checks: a device's route answers once enrolled", async () => {
    const client = clientOf(secrets())
    await client.enrol(await store.issueToken(relayClock))
    const answer = await client.request('GET', ROUTES.deliveries)
    expect(answer).toEqual({ status: 200, body: { viewers: [] } })
    const opened = await client.request('POST', ROUTES.pairings)
    expect(opened?.status).toBe(201)
  })

  it('is enrolled when asked again with the token it used: the lost answer', async () => {
    const keys = secrets()
    const token = await store.issueToken(relayClock)
    expect(await clientOf(keys).enrol(token)).toEqual({ outcome: 'enrolled' })
    // The relay has forgotten the token; a device asking again is still told it is enrolled.
    expect(await clientOf(keys).enrol(token)).toEqual({ outcome: 'enrolled' })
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
