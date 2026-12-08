import { createHash, randomBytes } from 'node:crypto'
import { codeInput, codeOf, commitmentInput, showCode } from '@kinvue/core/sync/pairing'
import {
  ANSWER_WAIT_MS,
  isCommitment,
  isKey,
  isPairingId,
  isPairingValue,
  type Keys,
  PAIRING_TTL_MS,
} from '@kinvue/core/sync/protocol'
import { oneAtATime } from './one-at-a-time'
import type { RelayAnswer, RelayClient } from './relay-client'

/**
 * The check-in device's half of a pairing (KV-283): it opens one, adds its own value once
 * a viewer has joined, checks the viewer's reveal and derives the code both screens show,
 * then confirms the viewer only once the person at the device has said the two codes
 * match. KV-276 fixed the order (`core/sync/protocol.ts`), and a short code is safe only if
 * each side keeps what it was given before it gave its own (ARCHITECTURE.md). This is the
 * device's keeping; the screen that shows it is #40's.
 *
 * - **The commitment is kept from before the value is sent.** The first viewer the relay
 *   reports is kept, keys and commitment, and only then is the device's value made and
 *   sent. A reveal is checked against that kept commitment, never one read later; a relay
 *   that reports another viewer or commitment afterwards closes the pairing.
 * - **The device's value is its own copy.** Made here, fresh for each pairing, and the
 *   code is derived from it; the relay never hands it back (`Pairing` has no field for
 *   it). It lives only in this object, so a device restarted mid-pairing has lost it, and
 *   opens a new pairing, which closes the old one at the relay.
 * - **A mismatch and a stall end the same way** (ARCHITECTURE.md, KV-276). A reveal that
 *   does not open the kept commitment closes the pairing. So does a reveal that has not
 *   come `REVEAL_WAIT_MS` after the device's value was sent, from when the viewer could
 *   show its code, or a pairing that ends at the relay in that time. So does the person
 *   saying the codes differ, or that the phone shows a code and this device does not.
 *   Each says so, with nobody added, and none is ever reopened by itself.
 * - **Confirmed only by the person.** `confirm` is refused until there is a code, and a
 *   confirmation whose answer was lost is read from the viewers the relay holds.
 *
 * Nothing here is shown as it came from the relay: the code is derived here, and what is
 * said is in words of its own (`closedWords`).
 */

/**
 * How long after its value was sent the device waits for the viewer's reveal before the
 * pairing is said to have stalled. The viewer reveals as soon as its next poll brings the
 * device's value, so this is two requests at most, each allowed `ANSWER_WAIT_MS`.
 */
export const REVEAL_WAIT_MS = 2 * ANSWER_WAIT_MS

/** Why a pairing closed. */
export type ClosedReason =
  /** The person at the device closed it. */
  | 'cancelled'
  /** The person said the two codes differ. */
  | 'codes-differ'
  /** The person said the phone shows a code and this device does not. */
  | 'other-code'
  /** No reveal came in `REVEAL_WAIT_MS` after the device's value, or the pairing ended. */
  | 'stalled'
  /** The reveal did not open the commitment kept before the device's value was sent. */
  | 'reveal-mismatch'
  /** The relay reported another viewer, or another commitment, than the one kept. */
  | 'changed'
  /** Nobody joined, or the comparison did not end, while the pairing was open. */
  | 'expired'
  /** The relay could not be reached when the pairing was opened. */
  | 'unreachable'
  /** The relay refused a step, or answered in a way a relay does not. */
  | 'refused'

/** Where a pairing stands, for the screen to show. */
export type PairingState =
  /** None open. */
  | { step: 'none' }
  /** Open, waiting for a viewer; `pairing` is the id the household reads to the phone. */
  | { step: 'waiting'; pairing: string; expiresAt: number }
  /** A viewer has joined, and the device's value is sent or being sent. */
  | { step: 'joined'; pairing: string; expiresAt: number }
  /** Both values are in: the code to compare with the phone's, as shown (`123 456`). */
  | { step: 'code'; pairing: string; expiresAt: number; code: string }
  /** The person said the codes match, and the relay took the viewer. */
  | { step: 'confirmed'; viewer: Keys }
  | { step: 'closed'; reason: ClosedReason; words: string }

/** What the person can close a pairing as. */
export type PersonCloses = 'cancelled' | 'codes-differ' | 'other-code'

export interface DevicePairing {
  state(): PairingState
  /** Opens a pairing. Refused while one is open: the person closes it first. */
  open(): Promise<PairingState>
  /** Reads the relay and moves on. Call it every few seconds while a pairing is open. */
  poll(): Promise<PairingState>
  /** Once the person has said both codes match. Refused unless there is a code. */
  confirm(): Promise<PairingState>
  /** The person closing it. Nothing is added; an open pairing is closed at the relay. */
  close(reason: PersonCloses): Promise<PairingState>
}

const MINUTES = (ms: number): number => ms / 60_000

const CHECK_PHONE = 'Before pairing again, check that the phone is the one you meant to add.'

/** What each way of closing says, to whoever is setting up sharing at this device. */
export function closedWords(reason: ClosedReason, address: string, status: number | null): string {
  switch (reason) {
    case 'cancelled':
      return 'The pairing was closed, and nobody was added.'
    case 'codes-differ':
      return (
        'The codes did not match, so the pairing was closed and nobody was added. A code ' +
        `misread does this, and so would someone between the two devices. ${CHECK_PHONE}`
      )
    case 'other-code':
      return (
        'The phone showed a code and this computer did not, so the pairing was closed and ' +
        'nobody was added. This is treated as codes that did not match: a slow connection ' +
        `does it, and so would someone between the two devices. ${CHECK_PHONE}`
      )
    case 'stalled':
      return (
        'The phone did not finish pairing, so the pairing was closed and nobody was added. ' +
        'A slow connection does this, and so would someone between the two devices. If the ' +
        `phone showed a code, treat it as codes that did not match. ${CHECK_PHONE}`
      )
    case 'reveal-mismatch':
      return (
        "The phone's last step did not match what it sent when it joined, so the pairing " +
        'was closed and nobody was added. The phone and this computer alone do not do ' +
        `this. ${CHECK_PHONE}`
      )
    case 'changed':
      return (
        'The relay reported a different phone from the one that joined, so the pairing was ' +
        `closed and nobody was added. ${CHECK_PHONE}`
      )
    case 'expired':
      return (
        `The pairing was open for ${MINUTES(PAIRING_TTL_MS)} minutes without finishing, so ` +
        'it was closed and nobody was added. Open a new one when the phone is ready.'
      )
    case 'unreachable':
      return (
        `The relay at ${address} did not answer, so no pairing was opened. Check that it is ` +
        'running and that this computer can reach it.'
      )
    case 'refused':
      return (
        `The relay refused a step of the pairing (${status ?? 'no status'}), so it was ` +
        'closed and nobody was added.'
      )
  }
}

const sha256 = (text: string): Buffer => createHash('sha256').update(text, 'utf8').digest()

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** POST /v1/pairings's answer, or null when it is not one. */
function openedOf(body: unknown): { pairing: string; expiresAt: number } | null {
  if (!isObject(body) || !isPairingId(body.pairing)) return null
  if (typeof body.expiresAt !== 'number' || !Number.isSafeInteger(body.expiresAt)) return null
  return { pairing: body.pairing, expiresAt: body.expiresAt }
}

interface Viewer extends Keys {
  commitment: string
  value: string | null
}

/** GET /v1/pairings/:id's viewer: undefined when the answer is not one, null when none. */
function viewerOf(body: unknown, id: string): Viewer | null | undefined {
  if (!isObject(body) || body.pairing !== id) return undefined
  const { viewer } = body
  if (viewer === null) return null
  if (!isObject(viewer)) return undefined
  const { key, receiveKey, commitment, value } = viewer
  if (!isKey(key) || !isKey(receiveKey) || !isCommitment(commitment)) return undefined
  if (value !== null && !isPairingValue(value)) return undefined
  return { key, receiveKey, commitment, value }
}

/** An open pairing, as this device holds it. */
interface Held {
  pairing: string
  expiresAt: number
  /** The viewer as first reported, kept before this device's value was made. */
  kept: Viewer | null
  /** This device's value, made once `kept` was. */
  value: string | null
  /** When the value was first sent: the viewer could show its code from then. */
  sentAt: number | null
  /** The code, once the reveal opened the kept commitment. */
  code: string | null
}

export function createDevicePairing(options: {
  client: RelayClient
  now?: () => number
  /** A fresh pairing value: 32 random bytes, base64url. */
  random?: () => string
}): DevicePairing {
  const { client } = options
  const now = options.now ?? Date.now
  const random = options.random ?? ((): string => randomBytes(32).toString('base64url'))
  // A poll, a confirmation and a close never interleave.
  const exclusive = oneAtATime()
  let held: Held | null = null
  let state: PairingState = { step: 'none' }

  const shown = (h: Held): PairingState => {
    if (h.code !== null) {
      return { step: 'code', pairing: h.pairing, expiresAt: h.expiresAt, code: showCode(h.code) }
    }
    if (h.kept !== null) return { step: 'joined', pairing: h.pairing, expiresAt: h.expiresAt }
    return { step: 'waiting', pairing: h.pairing, expiresAt: h.expiresAt }
  }

  const moved = (h: Held): PairingState => {
    held = h
    state = shown(h)
    return state
  }

  /**
   * Closed here, and at the relay as well as it will answer: one that ended there already
   * is answered 404, which nothing counts on a device's route, and one this device's clock
   * ended before the relay's does is closed.
   */
  const closed = async (reason: ClosedReason, status: number | null = null): Promise<PairingState> => {
    const was = held
    held = null
    state = { step: 'closed', reason, words: closedWords(reason, client.address, status) }
    if (was !== null) await client.closePairing(was.pairing)
    return state
  }

  /** The pairing has ended at the relay, or by time: a stall once the viewer could have a code. */
  const ended = (h: Held): Promise<PairingState> =>
    closed(h.sentAt !== null && h.code === null ? 'stalled' : 'expired')

  /** A reveal checked against the commitment kept, and the code derived from this device's copy. */
  const revealed = async (h: Held, viewer: Viewer, value: string): Promise<PairingState> => {
    const kept = h.kept as Viewer
    const opens =
      sha256(commitmentInput({ pairing: h.pairing, viewer: kept, value })).toString('hex') ===
      kept.commitment
    if (!opens) return closed('reveal-mismatch')
    const device = await client.keys()
    const digest = sha256(
      codeInput({
        pairing: h.pairing,
        device,
        viewer: { key: kept.key, receiveKey: kept.receiveKey },
        deviceValue: h.value as string,
        viewerValue: value,
      }),
    )
    return moved({ ...h, kept: { ...kept, value: viewer.value }, code: codeOf(new Uint8Array(digest)) })
  }

  /** The device's value sent, made first if it is not yet: again until the relay takes it. */
  const sendValue = async (h: Held): Promise<PairingState> => {
    const next: Held = { ...h, value: h.value ?? random(), sentAt: h.sentAt ?? now() }
    held = next
    const answer = await client.addPairingValue(next.pairing, next.value as string)
    if (answer === null || answer.status >= 500 || answer.status === 204) return moved(next)
    if (answer.status === 404) return ended(next)
    return closed('refused', answer.status)
  }

  const step = async (h: Held, answer: RelayAnswer | null): Promise<PairingState> => {
    if (answer !== null && answer.status === 404) return ended(h)
    if (answer === null || answer.status !== 200) return moved(h)
    const viewer = viewerOf(answer.body, h.pairing)
    if (viewer === undefined) return closed('refused', answer.status)
    if (viewer === null) {
      // Nobody has joined; once the value is out, nobody leaving is the relay's doing.
      return h.kept === null ? moved(h) : closed('changed')
    }
    if (h.kept === null) {
      // Kept before the value is made, so the value is chosen after the commitment is fixed.
      return sendValue({ ...h, kept: { ...viewer, value: null } })
    }
    const same =
      viewer.key === h.kept.key &&
      viewer.receiveKey === h.kept.receiveKey &&
      viewer.commitment === h.kept.commitment
    if (!same) return closed('changed')
    if (h.code !== null) return moved(h)
    if (viewer.value !== null) return revealed(h, viewer, viewer.value)
    // The relay may not have the value yet: sent again, as it takes the same one again.
    return sendValue(h)
  }

  const poll = (): Promise<PairingState> =>
    exclusive(async () => {
      const h = held
      if (h === null) return state
      const at = now()
      if (h.sentAt !== null && h.code === null && at - h.sentAt >= REVEAL_WAIT_MS) {
        return closed('stalled')
      }
      if (at >= h.expiresAt) return ended(h)
      return step(h, await client.pairing(h.pairing))
    })

  return {
    state: () => state,

    open: () =>
      exclusive(async () => {
        if (held !== null) throw new Error('A pairing is open: close it first.')
        const answer = await client.openPairing()
        if (answer === null) return closed('unreachable')
        const opened = answer.status === 201 ? openedOf(answer.body) : null
        if (opened === null) return closed('refused', answer.status)
        return moved({ ...opened, kept: null, value: null, sentAt: null, code: null })
      }),

    poll,

    confirm: () =>
      exclusive(async () => {
        const h = held
        if (h === null || h.code === null || h.kept === null) {
          throw new Error('Nothing to confirm: there is no code yet.')
        }
        const viewer: Keys = { key: h.kept.key, receiveKey: h.kept.receiveKey }
        const answer = await client.confirmPairing(h.pairing)
        if (answer === null || answer.status >= 500) return state
        if (answer.status === 204) {
          held = null
          state = { step: 'confirmed', viewer }
          return state
        }
        if (answer.status !== 404) return closed('refused', answer.status)
        // Ended: by a confirmation whose answer was lost, or by time. The relay's viewers say.
        const standing = await client.deliveries()
        const viewers =
          standing?.status === 200 && isObject(standing.body) && Array.isArray(standing.body.viewers)
            ? (standing.body.viewers as unknown[])
            : null
        if (viewers === null) return state
        if (viewers.some((v) => isObject(v) && v.viewer === viewer.key)) {
          held = null
          state = { step: 'confirmed', viewer }
          return state
        }
        return closed('expired')
      }),

    close: (reason) =>
      exclusive(async () => {
        if (held === null) return state
        return closed(reason)
      }),
  }
}
