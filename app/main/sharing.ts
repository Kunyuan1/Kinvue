import { isObject, type Keys } from '@kinvue/core/sync/protocol'
import type {
  AccessNow,
  ApproveResult,
  PairingShown,
  SetUpResult,
  SharingStatus,
} from '../shared/sharing'
import { PAIRING_CLOSES } from '../shared/sharing'
import type { DeviceKeyStore, DeviceKeysStatus } from './device-keys'
import {
  createDevicePairing,
  type DevicePairing,
  type PairingState,
  viewersAtRelay,
} from './device-pairing'
import { APPROVAL_PROBLEM, type ViewerStore, type ViewersStatus } from './device-viewers'
import type { DeviceSigner } from './envelope-seal'
import { oneAtATime } from './one-at-a-time'
import type { RelayAddressStatus, RelayAddressStore } from './relay-address'
import { addressProblem, enrolWords, type RelayClient } from './relay-client'

/**
 * The check-in device's sharing, joined up in the main process (KV-290). Each part was
 * built and tested on its own: the keys (KV-280, KV-288), the relay client (KV-282), the
 * pairing (KV-283) and the list of viewers (KV-286). This makes them work as one, in the
 * order ARCHITECTURE.md decided, for the screen (#40) to drive over IPC.
 *
 * - **Not offered where it may not be.** Where the operating system holds no key, or its key
 *   is not on disk yet, nothing is made or sent (KV-231). Where more than one person takes
 *   readings, sharing waits for the screen's lock of each person's own (KV-18, T2). Each
 *   step asks again, so a second person added mid-setup stops it.
 * - **The keys are made at the start of setting up** (KV-280): when the relay's address is
 *   first kept, not in the moment before the relay hears of them.
 * - **The relay's address changes only while nobody has access.** A viewer kept here is a
 *   viewer at one relay; moving relays is starting again, which is #45's.
 * - **A viewer is kept before the confirmation is sent** (KV-286): kept pending, then the
 *   pairing confirmed, then marked confirmed once the relay took it, or dropped once it is
 *   known it did not. Whatever a pairing call comes to is settled on the list straight away.
 * - **Pending viewers are settled whenever the relay is asked where sharing stands**,
 *   against its viewers (KV-286): listed is confirmed, not listed is dropped, no answer is
 *   asked again. The pairing still open is left alone: its confirmation may yet land.
 * - **Whoever signs stays here.** The client and its signer are made in this module and
 *   never returned; what leaves is `shared/sharing.ts`'s, words and states only.
 * - **One call at a time**, so settling the list never runs beside a confirmation.
 *
 * Takes the stores and a way to connect rather than building them, so it is tested in
 * plain node with stand-ins.
 */

export interface SharingOptions {
  keys: DeviceKeyStore
  viewers: ViewerStore
  relay: RelayAddressStore
  /** The people who take readings here, never the demo: the history's `people()`. */
  people(): Promise<ReadonlyArray<{ id: string }>>
  /** A client for the relay at `address`, signing with `signer`. */
  connect(address: string, signer: DeviceSigner): RelayClient
  /** A pairing over `client`; `createDevicePairing` unless a test stands one in. */
  pair?(client: RelayClient): DevicePairing
}

export interface Sharing {
  /** Where sharing stands. Asks the relay once one is set up, and settles pending viewers. */
  status(): Promise<SharingStatus>
  /** Keeps the relay's address, making the device's keys first if there are none. */
  setRelay(typed: unknown): Promise<SetUpResult>
  /** Enrols this computer with the household's one-time token. */
  enrol(token: unknown): Promise<SetUpResult>
  /** Who has access: the confirmed viewers, or that this computer cannot tell. */
  access(): Promise<AccessNow>
  /** The pairing as it stands, asking nothing. */
  pairing(): PairingShown
  /** Opens a pairing. Throws, in words, where sharing is not ready here. */
  open(): Promise<PairingShown>
  /** Reads the relay and moves the pairing on: every few seconds while one is open. */
  poll(): Promise<PairingShown>
  /** The person's yes to the codes matching, with who is shared, under what name. */
  approve(asked: unknown): Promise<ApproveResult>
  /** The person closing the pairing: cancelled, the codes differ, or only the phone has one. */
  close(reason: unknown): Promise<PairingShown>
  /**
   * Whether `personId` has a viewer kept here, confirmed or pending; null when the list
   * cannot be told. A person who has is not removed until #45 can end their shares.
   */
  holdsViewersFor(personId: string): Promise<boolean | null>
}

const NOT_OFFERED: Record<'no-key-store' | 'not-yet' | 'more-than-one', string> = {
  'no-key-store':
    'This computer keeps no key for the app, so it does not share. Check-ins stay on this ' +
    'computer.',
  'not-yet':
    "The operating system's key is not saved yet, so sharing cannot be set up. Try again in " +
    'a minute.',
  'more-than-one':
    'More than one person takes readings on this computer, so sharing is not offered here ' +
    'yet: each person would need a lock of their own on it first.',
}

function keysWords(status: DeviceKeysStatus): string {
  return status === 'locked'
    ? "This computer's sharing keys could not be read just now. They are kept, and read " +
        'again when asked.'
    : "This computer's sharing keys will not open here. They are kept as they are, and " +
        'sharing cannot be set up over them.'
}

function viewersWords(status: ViewersStatus): string {
  return status === 'locked'
    ? 'The list of who has access could not be read just now, so this computer cannot tell ' +
        'who has access. It is read again when asked.'
    : 'The list of who has access will not open here, so this computer cannot tell who has ' +
        'access. It is kept as it is.'
}

function addressWords(status: RelayAddressStatus): string {
  return status === 'locked'
    ? "The relay's address could not be read just now. It is kept, and read again when asked."
    : "The relay's address will not open here. It is kept as it is, and not replaced."
}

const HISTORY_WORDS =
  'The history will not open here, so this computer cannot tell who takes readings on it, ' +
  'and sharing cannot be set up.'

const RELAY_HELD =
  "The relay cannot be changed while anyone has access from this computer: they are " +
  'viewers at the relay it has now.'

const NOT_READY = 'Sharing is not set up on this computer yet, so a pairing cannot be opened.'

/** A pairing's state as the screen is shown it: never the viewer's keys. */
function shown(state: PairingState): PairingShown {
  switch (state.step) {
    case 'confirmed':
      return { step: 'confirmed' }
    case 'closed':
      return { step: 'closed', words: state.words }
    default:
      return state
  }
}

/** Where sharing stands before the relay is asked, or what it would be asked with. */
type Local =
  /** `settable`: what stands in the way is the address kept, which a new one replaces. */
  | { ready: false; status: SharingStatus; settable?: true }
  | { ready: true; address: string; signer: DeviceSigner }

export function createSharing(options: SharingOptions): Sharing {
  const { keys, viewers, relay, people, connect } = options
  const pair = options.pair ?? ((client: RelayClient) => createDevicePairing({ client }))
  const exclusive = oneAtATime()

  /** The client for the address kept, made once for it: the pairing it holds lives on it. */
  let current: { address: string; client: RelayClient; pairing: DevicePairing } | null = null
  /** The viewer kept for the pairing open now, until it is confirmed or dropped. */
  let shareId: string | null = null

  /** Where sharing stands here, from the stores and the people alone. Never throws. */
  const local = async (): Promise<Local> => {
    const k = await keys.load()
    if (k === 'no-key-store' || k === 'not-yet') {
      return { ready: false, status: { step: 'not-offered', why: k, words: NOT_OFFERED[k] } }
    }
    if (k === 'locked' || k === 'unreadable' || k === 'unread') {
      return { ready: false, status: { step: 'will-not-open', words: keysWords(k) } }
    }
    let others: number
    try {
      others = (await people()).length
    } catch {
      return { ready: false, status: { step: 'will-not-open', words: HISTORY_WORDS } }
    }
    if (others > 1) {
      const why = 'more-than-one'
      return { ready: false, status: { step: 'not-offered', why, words: NOT_OFFERED[why] } }
    }
    const v = await viewers.load()
    if (v !== 'ready') {
      return { ready: false, status: { step: 'will-not-open', words: viewersWords(v) } }
    }
    const r = await relay.load()
    if (r !== 'none' && r !== 'ready') {
      return { ready: false, status: { step: 'will-not-open', words: addressWords(r) } }
    }
    const address = relay.address()
    const signer = keys.signer()
    if (address === null || signer === null) return { ready: false, status: { step: 'no-relay' } }
    // Kept by a build whose rule for an address was not this one's: said, not thrown.
    const problem = addressProblem(address)
    if (problem !== null) {
      const words = `${problem} Set the relay's address again.`
      return { ready: false, status: { step: 'will-not-open', words }, settable: true }
    }
    return { ready: true, address, signer }
  }

  /** The client for `address`, made once; a new address starts a new one. */
  const clientFor = (address: string, signer: DeviceSigner): RelayClient => {
    if (current === null || current.address !== address) {
      const client = connect(address, signer)
      current = { address, client, pairing: pair(client) }
      shareId = null
    }
    return current.client
  }

  /**
   * Pending viewers settled against the relay's (KV-286): listed is confirmed, not listed
   * is dropped, no answer leaves them to be asked again. The share of a pairing still open
   * is left to that pairing.
   */
  const settle = async (client: RelayClient): Promise<void> => {
    const pending = viewers.pending()
    if (pending === null || pending.length === 0) return
    const listed = viewersAtRelay(await client.deliveries())
    if (listed === null) return
    for (const p of pending) {
      if (p.shareId === shareId) continue
      try {
        if (listed.includes(p.viewer.key)) await viewers.confirm(p.shareId)
        else await viewers.drop(p.shareId)
      } catch (err) {
        // Left pending, and settled again next time.
        console.error('A pending viewer could not be settled yet.', err)
      }
    }
  }

  /** A pairing's state, with the viewer kept for it confirmed or dropped to match. */
  const kept = async (state: PairingState): Promise<PairingShown> => {
    const id = shareId
    if (id !== null && (state.step === 'confirmed' || state.step === 'closed')) {
      shareId = null
      try {
        if (state.step === 'confirmed') await viewers.confirm(id)
        else await viewers.drop(id)
      } catch (err) {
        // Left pending: settled against the relay's viewers next time it is asked.
        console.error('The viewer kept for this pairing could not be settled yet.', err)
      }
    }
    return shown(state)
  }

  /** The pairing, where sharing is set up here; throws, in words, where it is not. */
  const ready = async (): Promise<DevicePairing> => {
    const here = await local()
    if (!here.ready) {
      throw new Error('words' in here.status ? here.status.words : NOT_READY)
    }
    clientFor(here.address, here.signer)
    return (current as NonNullable<typeof current>).pairing
  }

  const status = async (): Promise<SharingStatus> => {
    const here = await local()
    if (!here.ready) return here.status
    const client = clientFor(here.address, here.signer)
    const enrolled = await client.enrolled()
    if (enrolled === null) {
      const words = enrolWords('unreachable', client.address, null)
      return { step: 'unreachable', address: here.address, words }
    }
    if (!enrolled) return { step: 'not-enrolled', address: here.address }
    await settle(client)
    return { step: 'ready', address: here.address }
  }

  return {
    status: () => exclusive(status),

    setRelay: (typed) =>
      exclusive(async (): Promise<SetUpResult> => {
        if (typeof typed !== 'string') throw new Error('sharing:setRelay needs an address.')
        const here = await local()
        if (!here.ready && here.status.step !== 'no-relay' && here.settable !== true) {
          return { ok: false, words: 'words' in here.status ? here.status.words : NOT_READY }
        }
        // Checked before anything is made: a mistyped address makes no keys.
        const problem = addressProblem(typed)
        if (problem !== null) return { ok: false, words: problem }
        const anyone = [...(viewers.list() ?? []), ...(viewers.pending() ?? [])]
        // Asked of the origin it would keep, so the same relay typed again is no change.
        const same = here.ready && new URL(typed.trim()).origin === here.address
        if (anyone.length > 0 && !same) return { ok: false, words: RELAY_HELD }
        try {
          // The keys first, at the start of setting up (KV-280): nothing is kept without them.
          if (keys.status() === 'none') await keys.create()
          await relay.set(typed)
        } catch (err) {
          return { ok: false, words: err instanceof Error ? err.message : String(err) }
        }
        return { ok: true, status: await status() }
      }),

    enrol: (token) =>
      exclusive(async (): Promise<SetUpResult> => {
        if (typeof token !== 'string') throw new Error('sharing:enrol needs a token.')
        const here = await local()
        if (!here.ready) {
          return { ok: false, words: 'words' in here.status ? here.status.words : NOT_READY }
        }
        const enrolment = await clientFor(here.address, here.signer).enrol(token)
        if (enrolment.outcome !== 'enrolled') return { ok: false, words: enrolment.words }
        return { ok: true, status: await status() }
      }),

    access: () =>
      exclusive(async (): Promise<AccessNow> => {
        const v = await viewers.load()
        const list = viewers.list()
        if (list === null) return { known: false, words: viewersWords(v) }
        return {
          known: true,
          viewers: list.map(({ shareId: id, personId, name, painNote, approvedAt }) => ({
            shareId: id,
            personId,
            name,
            painNote,
            approvedAt,
          })),
        }
      }),

    pairing: () => (current === null ? { step: 'none' } : shown(current.pairing.state())),

    open: () =>
      exclusive(async () => {
        const pairing = await ready()
        const state = await pairing.open()
        return await kept(state)
      }),

    poll: () =>
      exclusive(async () => {
        if (current === null) return { step: 'none' } as const
        const pairing = await ready()
        return await kept(await pairing.poll())
      }),

    approve: (asked) =>
      exclusive(async (): Promise<ApproveResult> => {
        if (
          !isObject(asked) ||
          typeof asked.personId !== 'string' ||
          typeof asked.name !== 'string' ||
          typeof asked.painNote !== 'boolean'
        ) {
          throw new Error('sharing:approve received a malformed approval.')
        }
        const pairing = await ready()
        const viewer: Keys | null = pairing.viewer()
        if (viewer === null) throw new Error('Nothing to approve: there is no code yet.')
        // Kept once for this pairing: a confirmation asked again after no answer sends the
        // same viewer, whatever was typed the second time.
        if (shareId === null) {
          const added = await viewers.add({
            personId: asked.personId,
            viewer,
            name: asked.name,
            painNote: asked.painNote,
          })
          if (!added.ok) {
            return { ok: false, problem: added.problem, words: APPROVAL_PROBLEM[added.problem] }
          }
          shareId = added.viewer.shareId
        }
        return { ok: true, pairing: await kept(await pairing.confirm()) }
      }),

    close: (reason) =>
      exclusive(async () => {
        const closes = PAIRING_CLOSES.find((r) => r === reason)
        if (closes === undefined) throw new Error('sharing:closePairing received a malformed reason.')
        // Closing needs nothing set up: a pairing held is always closed when asked.
        if (current === null) return { step: 'none' } as const
        return await kept(await current.pairing.close(closes))
      }),

    holdsViewersFor: (personId) =>
      exclusive(async () => {
        await viewers.load()
        const list = viewers.list()
        const pending = viewers.pending()
        if (list === null || pending === null) return null
        return [...list, ...pending].some((v) => v.personId === personId)
      }),
  }
}
