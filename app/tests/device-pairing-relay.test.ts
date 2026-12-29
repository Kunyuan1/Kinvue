import { createHash, randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { codeInput, codeOf, showCode } from '@kinvue/core/sync/pairing'
import { type Joined, type Keys, ROUTES } from '@kinvue/core/sync/protocol'
import { createRelayServer } from '../../relay/server'
import { createRelayStore, type RelayStore } from '../../relay/store'
import {
  call,
  commitmentOf,
  type Identity,
  identity,
  listening,
  pairingValue,
  receiveKey,
  sealed,
} from '../../relay/tests/helpers'
import { createDevicePairing, type DevicePairing, REVEAL_WAIT_MS } from '../main/device-pairing'
import { fetchedIn } from '../main/fetched'
import { type DeviceSecrets, publicKeys, signCard, signEnding, signRequest, signVoidCard } from '../main/envelope-seal'
import { createRelayClient, createRelayTransport, type RelayClient } from '../main/relay-client'

/**
 * The device's half of a pairing (KV-283) against the real relay, with a viewer's side
 * played by the relay's own test helpers: every step in KV-276's order over real HTTP, and
 * the code the device derives is the one the viewer derives from what it was given.
 */

let dir: string
let store: RelayStore
let server: Server
let base: string
let clock: number

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kinvue-device-pairing-'))
  store = createRelayStore(join(dir, 'relay.json'))
  clock = Date.now()
  server = createRelayServer({ store, now: () => clock })
  base = await listening(server)
})

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve))
  await rm(dir, { recursive: true, force: true })
})

/** The check-in device, enrolled, and a pairing over it whose own clock is `deviceClock`. */
async function device(
  deviceClock = { at: clock },
  /** Whether the confirmation's answer is lost on its way back, after the relay acted on it. */
  loseConfirm = false,
): Promise<{ pairing: DevicePairing; keys: Keys; client: RelayClient }> {
  const secrets: DeviceSecrets = {
    signSeed: new Uint8Array(randomBytes(32)),
    receiveSecret: new Uint8Array(randomBytes(32)),
  }
  const client = createRelayClient(
    createRelayTransport({
      address: base,
      signer: { keys: () => publicKeys(secrets), sign: (r) => signRequest(secrets, r), signEnding: (v) => signEnding(secrets, v), signCard: (c) => signCard(secrets, c), signVoidCard: (c) => signVoidCard(secrets, c) },
      now: () => clock,
    }),
  )
  expect(await client.enrol(await store.issueToken(clock))).toEqual({ outcome: 'enrolled' })
  if (loseConfirm) {
    const confirm = client.confirmPairing.bind(client)
    client.confirmPairing = async (id) => {
      await confirm(id)
      return null
    }
  }
  return {
    pairing: createDevicePairing({ client, now: () => deviceClock.at }),
    keys: await publicKeys(secrets),
    client,
  }
}

/** A viewer about to join: its identity, receiving key, and the value it commits to. */
const viewer = () => ({ who: identity(), receive: receiveKey(), value: pairingValue() })
type Viewer = ReturnType<typeof viewer>

const keysOf = (v: Viewer): Keys => ({ key: v.who.key, receiveKey: v.receive })

const joinAs = (v: Viewer, id: string) =>
  call(base, v.who, {
    method: 'POST',
    path: `${ROUTES.pairings}/${id}/viewer`,
    body: { receiveKey: v.receive, commitment: commitmentOf(id, keysOf(v), v.value) },
    at: clock,
  })

const revealAs = (who: Identity, id: string, value: string) =>
  call(base, who, { method: 'POST', path: `${ROUTES.pairings}/${id}/reveal`, body: { value }, at: clock })

/** The code as the viewer derives it: from the device value it was given before it revealed. */
function viewerCode(id: string, given: Joined, v: Viewer): string {
  const input = codeInput({
    pairing: id,
    device: given.device,
    viewer: keysOf(v),
    deviceValue: given.deviceValue ?? '',
    viewerValue: v.value,
  })
  return showCode(codeOf(new Uint8Array(createHash('sha256').update(input, 'utf8').digest())))
}

/** Waits for the close the device sent, which it does not wait for (review of #285). */
const closedAtRelay = (v: Viewer, id: string): Promise<void> =>
  vi.waitFor(async () => {
    expect(await joinAs(v, id)).toEqual({ status: 404, json: { error: 'that pairing has closed' } })
  })

const idOf = (p: DevicePairing): string => {
  const state = p.state()
  if (!('pairing' in state)) throw new Error(`no pairing open: ${state.step}`)
  return state.pairing
}

describe('a pairing against the relay', () => {
  it('pairs a viewer through every step, both deriving one code', async () => {
    const { pairing, keys } = await device()
    expect(await pairing.open()).toMatchObject({ step: 'waiting' })
    const id = idOf(pairing)
    const v = viewer()

    const first = await joinAs(v, id)
    expect(first).toEqual({ status: 200, json: { device: keys, deviceValue: null } })
    expect(await pairing.poll()).toMatchObject({ step: 'joined' })

    // The viewer asks again until the device's value is there, then reveals.
    const second = await joinAs(v, id)
    const given = second.json as Joined
    expect(given.deviceValue).not.toBeNull()
    expect((await revealAs(v.who, id, v.value)).status).toBe(204)

    const shown = await pairing.poll()
    expect(shown).toMatchObject({ step: 'code', code: viewerCode(id, given, v) })

    expect(await pairing.confirm()).toEqual({ step: 'confirmed', viewer: keysOf(v) })
    const mailbox = await call(base, v.who, { method: 'GET', path: ROUTES.envelopes, at: clock })
    expect(mailbox.status).toBe(200)
  })

  it('then reads when the phone fetched something new, and only that, though it never says so (KV-311)', async () => {
    const { pairing, client } = await device()
    await pairing.open()
    const id = idOf(pairing)
    const v = viewer()
    await joinAs(v, id)
    await pairing.poll()
    await joinAs(v, id)
    await revealAs(v.who, id, v.value)
    await pairing.poll()
    await pairing.confirm()
    const times = async (): Promise<number[] | undefined> =>
      fetchedIn(await client.deliveries(), clock)?.get(v.who.key)?.times
    const fetchAs = () => call(base, v.who, { method: 'GET', path: ROUTES.envelopes, at: clock })
    const post = (stream: number) =>
      client.postEnvelopes([{ viewer: v.who.key, stream, sealed: sealed(`s${stream}`) }])

    // Nothing sent, then sent and not fetched: no time for either.
    await fetchAs()
    expect((await post(1))?.status).toBe(200)
    expect(await times()).toEqual([])
    const first = (clock += 60_000)
    await fetchAs()
    expect(await times()).toEqual([first])
    // The same envelope again, never acknowledged, is one fetch; a new one is another.
    clock += 60_000
    await fetchAs()
    expect(await times()).toEqual([first])
    await post(2)
    const second = (clock += 60_000)
    await fetchAs()
    expect(await times()).toEqual([first, second])
  })

  it('reads a confirmation whose answer was lost as confirmed, on the next poll (review of #285)', async () => {
    const { pairing } = await device({ at: clock }, true)
    await pairing.open()
    const id = idOf(pairing)
    const v = viewer()
    await joinAs(v, id)
    await pairing.poll()
    await joinAs(v, id)
    await revealAs(v.who, id, v.value)
    expect(await pairing.poll()).toMatchObject({ step: 'code' })
    expect(await pairing.confirm()).toMatchObject({ step: 'code' })
    // The relay took it and ended the pairing; the poll finds it gone, and asks.
    expect(await pairing.poll()).toEqual({ step: 'confirmed', viewer: keysOf(v) })
  })

  it('closes a stalled pairing at the relay, and the viewer is told it closed', async () => {
    const deviceClock = { at: clock }
    const { pairing } = await device(deviceClock)
    await pairing.open()
    const id = idOf(pairing)
    const v = viewer()
    expect((await joinAs(v, id)).status).toBe(200)
    expect(await pairing.poll()).toMatchObject({ step: 'joined' })
    // The viewer could show its code now, and never reveals.
    deviceClock.at += REVEAL_WAIT_MS
    expect(await pairing.poll()).toMatchObject({ step: 'closed', reason: 'stalled' })
    await closedAtRelay(v, id)
    const mailbox = await call(base, v.who, { method: 'GET', path: ROUTES.envelopes, at: clock })
    expect(mailbox.status).toBe(401)
  })

  it('adds nobody when the person says the codes differ', async () => {
    const { pairing } = await device()
    await pairing.open()
    const id = idOf(pairing)
    const v = viewer()
    await joinAs(v, id)
    await pairing.poll()
    await joinAs(v, id)
    await revealAs(v.who, id, v.value)
    expect(await pairing.poll()).toMatchObject({ step: 'code' })
    expect(await pairing.close('codes-differ')).toMatchObject({ step: 'closed', reason: 'codes-differ' })
    await closedAtRelay(v, id)
    const mailbox = await call(base, v.who, { method: 'GET', path: ROUTES.envelopes, at: clock })
    expect(mailbox.status).toBe(401)
  })
})
