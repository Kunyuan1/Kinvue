import { MAX_VIEWERS } from '@kinvue/core/sync/card'
import { createHash, randomBytes } from 'node:crypto'
import { codeInput, codeOf, commitmentInput, showCode } from '@kinvue/core/sync/pairing'
import {
  ANSWER_WAIT_MS,
  isCommitment,
  isKey,
  isObject,
  isPairingId,
  isPairingValue,
  JOIN_POLL_MS,
  type Keys,
  MINUTE_MS,
  PAIRING_TTL_MS,
  REFUSED,
  REQUEST_WINDOW_MS,
} from '@kinvue/core/sync/protocol'
import { oneAtATime } from './one-at-a-time'
import { errorOf, type RelayAnswer, type RelayClient } from './relay-client'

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
 *   come `REVEAL_WAIT_MS` after the device's value was first sent where the relay may have
 *   taken it, from when the viewer could show its code, or a pairing that ends at the relay
 *   in that time. So does the person saying the codes differ, or that the phone shows a
 *   code and this device does not. Each says so, with nobody added, and none is ever
 *   reopened by itself.
 * - **Confirmed only by the person.** `confirm` is refused until there is a code. Once a
 *   confirmation has gone out, the relay may have taken it whatever answer came back, so
 *   every way of ending from then on asks the relay's viewers first (review of #285): a
 *   pairing whose viewer is listed was confirmed, and nobody is told otherwise.
 * - **What the relay says is checked before it is used.** No answer, or a server error, is
 *   waited through; any other refusal ends the pairing, in words of its own for a clock
 *   that has drifted or a relay that does not know this device (review of #285).
 * - **A close at the relay is not waited for.** It is sent, and the screen moves on: one
 *   that does not land is left to the pairing's own end, or to the next open, which closes
 *   every other (review of #285). Nobody can be confirmed without this device.
 *
 * Nothing here is shown as it came from the relay: the code is derived here, and what is
 * said is in words of its own (`closedWords`).
 */

/**
 * How long after its value may first have reached the relay the device waits for the
 * viewer's reveal, before the pairing is said to have stalled (review of #285). The honest
 * path in that time: the device's own send arriving, the viewer's next ask of its join (at
 * most `JOIN_POLL_MS` away), that ask's answer bringing the value, and the reveal. Three
 * requests, each allowed `ANSWER_WAIT_MS`, and the poll's gap.
 */
export const REVEAL_WAIT_MS = 3 * ANSWER_WAIT_MS + JOIN_POLL_MS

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
  /** The pairing ended before anyone joined, or before the comparison was done. */
  | 'expired'
  /** The relay could not be reached when the pairing was opened. */
  | 'unreachable'
  /** This computer's clock and the relay's are more than `REQUEST_WINDOW_MS` apart. */
  | 'clock'
  /** The relay does not know this device as its check-in device. */
  | 'not-enrolled'
  /** A recovery card is in use, and until it is cancelled nobody can be let in (KV-332). */
  | 'card-in-use'
  /** The relay has let in as many people as it does (`MAX_VIEWERS`). */
  | 'full'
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
  /**
   * The keys of the viewer who joined, once there is a code: who the person is approving,
   * kept on the list before the confirmation is sent (KV-286, KV-290). Null otherwise.
   */
  viewer(): Keys | null
  /** Opens a pairing. Refused while one is open: the person closes it first. */
  open(): Promise<PairingState>
  /** Reads the relay and moves on. Call it every few seconds while a pairing is open. */
  poll(): Promise<PairingState>
  /**
   * Once the person has said both codes match. Refused unless there is a code. With no
   * answer the code stays, to be confirmed again.
   */
  confirm(): Promise<PairingState>
  /**
   * The person closing it: nothing is added, and an open pairing is closed at the relay.
   * After a confirmation went out, the relay's viewers are asked first: a viewer it took
   * is `confirmed`, and with no answer from it the pairing stays as it was.
   */
  close(reason: PersonCloses): Promise<PairingState>
}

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
        'The pairing ended before it was finished, so nobody was added. Open a new one when ' +
        'the phone is ready.'
      )
    case 'unreachable':
      return (
        `The relay at ${address} did not answer, so no pairing was opened. Check that it is ` +
        'running and that this computer can reach it.'
      )
    case 'clock':
      return (
        "This computer's clock and the relay's are more than " +
        `${REQUEST_WINDOW_MS / MINUTE_MS} minutes apart, so the relay refused the pairing and ` +
        'nobody was added. Set both clocks right before pairing.'
      )
    case 'not-enrolled':
      return (
        'The relay does not know this computer as its check-in device, so nobody was added. ' +
        'Enrol this computer with the relay before pairing.'
      )
    case 'card-in-use':
      return (
        'A recovery card has been used, so sharing is due to end for everyone and nobody can ' +
        'be added. Cancel that first, at the top of the dashboard, if sharing is to go on.'
      )
    case 'full':
      return (
        `The relay lets in ${String(MAX_VIEWERS)} people at most, and has, so nobody was added. ` +
        'Remove someone who no longer needs access, then pair again.'
      )
    case 'refused':
      return (
        `The relay refused a step of the pairing (${status ?? 'no status'}), and nobody ` +
        'was added.'
      )
  }
}

/** Why a refusal ended a pairing, read from the relay's words where they tell. */
function refusalOf(answer: RelayAnswer): ClosedReason {
  const error = errorOf(answer.body)
  if (answer.status === 409 && error === REFUSED.cardInUse) return 'card-in-use'
  if (answer.status === 409 && error === REFUSED.full) return 'full'
  if (answer.status !== 401) return 'refused'
  if (error === REFUSED.clock) return 'clock'
  if (error === REFUSED.notEnrolled) return 'not-enrolled'
  return 'refused'
}

const sha256 = (text: string): Buffer => createHash('sha256').update(text, 'utf8').digest()

/**
 * POST /v1/pairings's answer, or null when it is not one. A pairing ends no later than
 * `PAIRING_TTL_MS` from now on the relay's clock, which may be `REQUEST_WINDOW_MS` ahead of
 * this one; an end later than that is a relay keeping a pairing open past its time (T18),
 * and refused (review of #285).
 */
function openedOf(body: unknown, at: number): { pairing: string; expiresAt: number } | null {
  if (!isObject(body) || !isPairingId(body.pairing)) return null
  const { expiresAt } = body
  if (typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt)) return null
  if (expiresAt > at + PAIRING_TTL_MS + REQUEST_WINDOW_MS) return null
  return { pairing: body.pairing, expiresAt }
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

/**
 * The signing keys of the viewers the relay holds for this device, from its answer to
 * GET /v1/deliveries, or null when it gave none to read. What a lost confirmation is read
 * from here, and what pending viewers are settled against (`sharing.ts`, KV-290).
 *
 * **Whole or not at all** (review of #291): one entry that cannot be read could be the
 * viewer asked about, so it makes the answer null, "cannot tell", never "not held". Read as
 * not held, it would drop a viewer the relay still delivers to, and nothing undoes that.
 */
export function viewersAtRelay(answer: RelayAnswer | null): string[] | null {
  if (answer === null || answer.status !== 200 || !isObject(answer.body)) return null
  const { viewers } = answer.body
  if (!Array.isArray(viewers)) return null
  const keys: string[] = []
  for (const v of viewers) {
    if (!isObject(v) || typeof v.viewer !== 'string') return null
    keys.push(v.viewer)
  }
  return keys
}

/** An open pairing, as this device holds it. */
interface Held {
  pairing: string
  expiresAt: number
  /** The viewer as first reported, kept before this device's value was made. */
  kept: Viewer | null
  /** This device's value, made once `kept` was. */
  value: string | null
  /**
   * When the value was first sent where the relay may have taken it (a 204, no answer, or
   * a server error): the viewer could show its code from then. Null until then.
   */
  sentAt: number | null
  /** The code, once the reveal opened the kept commitment. */
  code: string | null
  /** Whether a confirmation has gone out: the relay may have taken it, whatever came back. */
  confirmSent: boolean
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
  /** The pairing held, or null; while null, `last` is how the last one ended. */
  let held: Held | null = null
  let last: PairingState = { step: 'none' }

  const state = (): PairingState => {
    const h = held
    if (h === null) return last
    const { pairing, expiresAt } = h
    if (h.code !== null) return { step: 'code', pairing, expiresAt, code: showCode(h.code) }
    if (h.kept !== null) return { step: 'joined', pairing, expiresAt }
    return { step: 'waiting', pairing, expiresAt }
  }

  const moved = (h: Held): PairingState => {
    held = h
    return state()
  }

  /** Closed here, and at the relay as well as it will answer, without waiting for it. */
  const closed = (reason: ClosedReason, status: number | null = null): PairingState => {
    const was = held
    held = null
    last = { step: 'closed', reason, words: closedWords(reason, client.address, status) }
    if (was !== null) void client.closePairing(was.pairing).catch(() => undefined)
    return last
  }

  const confirmed = (h: Held): PairingState => {
    const kept = h.kept as Viewer
    held = null
    last = { step: 'confirmed', viewer: { key: kept.key, receiveKey: kept.receiveKey } }
    return last
  }

  /**
   * Whether the relay holds the viewer that joined, read from its viewers; null when it will
   * not say. Listed means confirmed by this pairing: the relay refuses to confirm keys that
   * are a viewer's already (409, `takenBy` in `relay/store.ts`), so they cannot have been one
   * before.
   */
  const holdsViewer = async (h: Held): Promise<boolean | null> => {
    const held = viewersAtRelay(await client.deliveries())
    return held === null ? null : held.includes((h.kept as Viewer).key)
  }

  /**
   * The pairing ending as `reason`; once a confirmation has gone out, only after the relay's
   * viewers say it did not land (review of #285). A viewer listed is `confirmed`; with no
   * answer from the relay the pairing stays held, and is asked about again next time.
   */
  const end = async (
    h: Held,
    reason: ClosedReason,
    status: number | null = null,
  ): Promise<PairingState> => {
    if (!h.confirmSent) return closed(reason, status)
    const holds = await holdsViewer(h)
    if (holds === true) return confirmed(h)
    if (holds === false) return closed(reason, status)
    return moved(h)
  }

  /** The pairing has ended at the relay, or by time: a stall once the viewer could have a code. */
  const ended = (h: Held): Promise<PairingState> =>
    end(h, h.sentAt !== null && h.code === null ? 'stalled' : 'expired')

  /** A reveal checked against the commitment kept, and the code derived from this device's copy. */
  const revealed = async (h: Held, value: string): Promise<PairingState> => {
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
    return moved({ ...h, kept: { ...kept, value }, code: codeOf(new Uint8Array(digest)) })
  }

  /** The device's value sent, made first if it is not yet: again until the relay takes it. */
  const sendValue = async (h: Held): Promise<PairingState> => {
    const value = h.value ?? random()
    const at = now()
    const answer = await client.addPairingValue(h.pairing, value)
    // The relay may have the value now, so the viewer may have a code; a 404 or a refusal
    // means it does not (review of #285).
    const taken = answer === null || answer.status >= 500 || answer.status === 204
    const next: Held = { ...h, value, sentAt: h.sentAt ?? (taken ? at : null) }
    if (taken) return moved(next)
    if (answer.status === 404) return ended(next)
    return closed(refusalOf(answer), answer.status)
  }

  const step = async (h: Held, answer: RelayAnswer | null): Promise<PairingState> => {
    if (answer === null || answer.status >= 500) return moved(h)
    if (answer.status === 404) return ended(h)
    if (answer.status !== 200) return end(h, refusalOf(answer), answer.status)
    const viewer = viewerOf(answer.body, h.pairing)
    if (viewer === undefined) return end(h, 'refused', answer.status)
    if (viewer === null) {
      // Nobody has joined; once the value is out, nobody leaving is the relay's doing.
      return h.kept === null ? moved(h) : end(h, 'changed')
    }
    if (h.kept === null) {
      // Revealed before the device has added its value: no relay reports that (review of #285).
      if (viewer.value !== null) return closed('refused', answer.status)
      // Kept before the value is made, so the value is chosen after the commitment is fixed.
      return sendValue({ ...h, kept: viewer })
    }
    const same =
      viewer.key === h.kept.key &&
      viewer.receiveKey === h.kept.receiveKey &&
      viewer.commitment === h.kept.commitment
    if (!same) return end(h, 'changed')
    if (h.code !== null) return moved(h)
    if (viewer.value !== null) return revealed(h, viewer.value)
    // The relay may not have the value yet: sent again, as it takes the same one again.
    return sendValue(h)
  }

  return {
    state,
    viewer: () => {
      const h = held
      return h === null || h.code === null || h.kept === null
        ? null
        : { key: h.kept.key, receiveKey: h.kept.receiveKey }
    },

    open: () =>
      exclusive(async () => {
        if (held !== null) throw new Error('A pairing is open: close it first.')
        const at = now()
        const answer = await client.openPairing()
        if (answer === null) return closed('unreachable')
        if (answer.status !== 201) return closed(refusalOf(answer), answer.status)
        const opened = openedOf(answer.body, at)
        if (opened === null) {
          const { body } = answer
          if (isObject(body) && isPairingId(body.pairing)) {
            void client.closePairing(body.pairing).catch(() => undefined)
          }
          return closed('refused', answer.status)
        }
        return moved({ ...opened, kept: null, value: null, sentAt: null, code: null, confirmSent: false })
      }),

    poll: () =>
      exclusive(async () => {
        const h = held
        if (h === null) return last
        const at = now()
        if (h.sentAt !== null && h.code === null && at - h.sentAt >= REVEAL_WAIT_MS) {
          return closed('stalled')
        }
        if (at >= h.expiresAt) return ended(h)
        return step(h, await client.pairing(h.pairing))
      }),

    confirm: () =>
      exclusive(async () => {
        const h = held
        if (h === null || h.code === null || h.kept === null) {
          throw new Error('Nothing to confirm: there is no code yet.')
        }
        const sent: Held = { ...h, confirmSent: true }
        held = sent
        const answer = await client.confirmPairing(sent.pairing)
        if (answer === null || answer.status >= 500) return state()
        if (answer.status === 204) return confirmed(sent)
        // Ended: by a confirmation whose answer was lost, or by time. The relay's viewers say.
        if (answer.status === 404) return end(sent, 'expired')
        // Refused: this one did not land, and an earlier one that had would have ended it.
        return closed(refusalOf(answer), answer.status)
      }),

    close: (reason) =>
      exclusive(async () => {
        const h = held
        if (h === null) return last
        return end(h, reason)
      }),
  }
}
