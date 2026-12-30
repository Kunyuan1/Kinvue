import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDevicePairing, type DevicePairing } from '../../app/main/device-pairing'
import {
  type DeviceSealer,
  type DeviceSecrets,
  publicKeys as devicePublicKeys,
  sealEnvelope,
  signCard,
  signVoidCard,
  signEnding,
  signRequest,
} from '../../app/main/envelope-seal'
import {
  createRelayClient,
  createRelayTransport,
  type RelayClient,
} from '../../app/main/relay-client'
import { seedDemoHistory } from '@kinvue/core/seed/persona'
import type { SessionRecord } from '@kinvue/core/session/types'
import { FIRST_LINK } from '@kinvue/core/sync/envelope'
import type { Keys } from '@kinvue/core/sync/protocol'
import { createRelayServer } from '../../relay/server'
import { createRelayStore, type RelayStore } from '../../relay/store'
import { listening } from '../../relay/tests/helpers'
import type { Keeping, Phone } from '../keeping'
import type { DailyReminder } from '../reminder'

/**
 * A phone's storage in memory, and the other two ends as they really are: the household's
 * relay over HTTP, and the check-in device's own pairing and sealing. The phone shares no
 * code with either but `core/`, so where they agree, two implementations agree.
 */

/** A phone whose daily reminder is off, and stays off (KV-43). */
export function noReminder(): DailyReminder {
  const off = async () => ({ at: null, allowed: true })
  return { read: off, set: off, off }
}

/** A place kept in a map, that remembers what was asked of it and can refuse a write. */
export function memory(): Keeping & {
  kept: Map<string, string>
  writes: string[]
  /** Called before each write or removal: throws to refuse it. */
  before: (what: 'write' | 'remove', name: string) => void
} {
  const place = {
    kept: new Map<string, string>(),
    writes: [] as string[],
    before: (_what: 'write' | 'remove', _name: string): void => undefined,
    read: async (name: string) => place.kept.get(name) ?? null,
    write: async (name: string, text: string) => {
      place.before('write', name)
      place.writes.push(name)
      place.kept.set(name, text)
    },
    remove: async (name: string) => {
      place.before('remove', name)
      place.kept.delete(name)
    },
  }
  return place
}

export type Memory = ReturnType<typeof memory>
export const phone = (): Phone & { secrets: Memory; files: Memory } => ({
  secrets: memory(),
  files: memory(),
})

/** `days` of one person's check-ins, oldest first: the demo's, as if they were really taken. */
export const history = (days: number, personId = 'pat'): SessionRecord[] =>
  seedDemoHistory(days, new Date('2026-12-20T17:00:00Z')).map(({ seeded: _seeded, ...record }) => ({
    ...record,
    personId,
  }))

/** Fresh secrets for a check-in device, and what it does with them. */
export async function deviceKeys() {
  const secrets: DeviceSecrets = {
    signSeed: new Uint8Array(randomBytes(32)),
    receiveSecret: new Uint8Array(randomBytes(32)),
  }
  const sealer: DeviceSealer = { seal: (viewer, entry) => sealEnvelope(secrets, viewer, entry) }
  return { secrets, sealer, keys: await devicePublicKeys(secrets) }
}

/** `records` sealed to `viewer` as one unbroken stream, by the device's own code. */
export async function sealAll(sealer: DeviceSealer, viewer: Keys, records: string[]) {
  const envelopes: { stream: number; sealed: string; link: string }[] = []
  let previous = FIRST_LINK
  for (const [i, record] of records.entries()) {
    const { envelope, link } = await sealer.seal(viewer, { stream: i + 1, previous, record })
    envelopes.push({ stream: i + 1, sealed: envelope.sealed, link })
    previous = link
  }
  return envelopes
}

/** The relay and an enrolled check-in device, on one clock the test moves. */
export interface Household {
  base: string
  clock: { at: number }
  relay: RelayStore
  client: RelayClient
  pairing: DevicePairing
  sealer: DeviceSealer
  /** The check-in device's own secrets, to sign as it does. */
  secrets: DeviceSecrets
  keys: Keys
  /** The relay's file, as a backup would copy it. */
  backUp(): Promise<string>
  /** Where that file is, for the relay's own backup command (KV-359). */
  file: string
  /**
   * The relay stopped, its file put back as `backup`, or by what is given, and started again at
   * its address.
   */
  restore(backup: string | ((file: string) => Promise<void>)): Promise<void>
  close(): Promise<void>
}

export async function household(): Promise<Household> {
  const dir = await mkdtemp(join(tmpdir(), 'kinvue-caregiver-'))
  const path = join(dir, 'relay.json')
  const relay = createRelayStore(path)
  const clock = { at: Date.now() }
  let server: Server = createRelayServer({ store: relay, now: () => clock.at })
  const base = await listening(server)
  const { secrets, sealer, keys } = await deviceKeys()
  const client = createRelayClient(
    createRelayTransport({
      address: base,
      signer: {
        keys: () => devicePublicKeys(secrets),
        sign: (request) => signRequest(secrets, request),
        signEnding: (viewer) => signEnding(secrets, viewer),
        signCard: (c) => signCard(secrets, c),
        signVoidCard: (c) => signVoidCard(secrets, c),
      },
      now: () => clock.at,
    }),
  )
  const enrolled = await client.enrol(await relay.issueToken(clock.at))
  if (enrolled.outcome !== 'enrolled') throw new Error(enrolled.words)
  const stop = (): Promise<unknown> => new Promise((resolve) => server.close(resolve))
  const home: Household = {
    base,
    clock,
    relay,
    client,
    sealer,
    secrets,
    keys,
    pairing: createDevicePairing({ client, now: () => clock.at }),
    file: path,
    backUp: () => readFile(path, 'utf8'),
    restore: async (backup) => {
      const { port } = server.address() as AddressInfo
      await stop()
      if (typeof backup === 'string') await writeFile(path, backup)
      else await backup(path)
      home.relay = createRelayStore(path)
      server = createRelayServer({ store: home.relay, now: () => clock.at })
      await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve))
    },
    close: async () => {
      await stop()
      await rm(dir, { recursive: true, force: true })
    },
  }
  return home
}
