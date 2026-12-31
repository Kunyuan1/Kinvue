import { codeInput, codeOf, commitmentInput, showCode } from '@kinvue/core/sync/pairing'
import {
  isKey,
  isObject,
  isPairingId,
  isPairingValue,
  type Joined,
  type Keys,
  MINUTE_MS,
  PAIRING_TTL_MS,
  REQUEST_WINDOW_MS,
} from '@kinvue/core/sync/protocol'
import { newSecrets, publicKeys, random32, type Secrets, sha256, sha256Hex } from './crypto'
import { type Keeping, NewerKeptError, oneAtATime, readKept, UnreadableKeptError } from './keeping'
import {
  createViewerRelay,
  isRefusal,
  relayAddress,
  type RelayAnswer,
  type ViewerRelay,
  standingOf,
} from './relay-client'
import { isSecrets, isShareId, type ShareStore } from './shares'

/**
 * The phone's half of a pairing (KV-315): it joins the one the household opened, commits
 * before it reveals (KV-276), shows the code, and is paired only once **both** people have
 * said the codes match. The check-in device's half is `app/main/device-pairing.ts`.
 *
 * - **It keeps what it was given before it gives its own.** The device's keys are the ones
 *   the first answer gave, and its value the one given before this phone revealed; the code
 *   is derived from those, and a relay that later says otherwise closes the pairing.
 * - **The caregiver compares too.** The relay saying this phone is a viewer is not enough:
 *   a relay in the middle can say so of a phone it paired with itself, whose code the person
 *   at the check-in device never saw. What the device's keys then sign is all this phone
 *   would believe (T13), so they are kept as a share only once the caregiver has said the
 *   code on this screen is the one on theirs.
 * - **A join someone else made first means "do not approve"** (T18): another phone is
 *   showing a code of its own, and the words say what to tell the person.
 * - **A 404 is never asked again by itself**: it may count against this network's address
 *   as a guess (T19). At the join it ends the pairing. Once this phone has revealed it
 *   means the pairing is over, one way or the other, and the relay is asked which.
 * - **It survives the app being killed.** The code is read over the phone, on this phone, so
 *   the app goes to the background just when it matters. The pairing is kept in the secure
 *   storage at each step, before the request that rests on it is sent.
 * - **Nothing is reopened by itself**, and each pairing has keys and a value of its own.
 *
 * Whoever draws this calls `poll` every `JOIN_POLL_MS` or so while a pairing is open, and
 * no slower: the check-in device waits for the reveal only so long (KV-283).
 */

export type ClosedReason =
  /** The caregiver stopped. */
  | 'cancelled'
  /** The caregiver said the two codes differ. */
  | 'codes-differ'
  /** Someone else joined this pairing first (T18). */
  | 'joined-already'
  /** The relay knows no such pairing: mistyped, or ended a while ago. */
  | 'no-such-pairing'
  /** The pairing ended before there was a code: closed, replaced, or out of time. */
  | 'ended'
  /** There was a code, and the pairing ended without this phone being approved. */
  | 'not-approved'
  /** The relay never answered in the time a pairing stays open. */
  | 'unreachable'
  /** This phone's clock and the relay's are more than `REQUEST_WINDOW_MS` apart. */
  | 'clock'
  /** The relay is refusing attempts from this network for now. */
  | 'too-many'
  /** The relay changed what it had said, or answered in a way a relay does not. */
  | 'refused'

export type PairingState =
  | { step: 'none' }
  /** Joining, or waiting for the check-in device. `heard`: whether the relay has answered. */
  | { step: 'joining'; pairing: string; heard: boolean }
  /** The code to compare with the one at the check-in device, as shown (`123 456`). */
  | { step: 'code'; pairing: string; code: string }
  /** The caregiver said the codes match; the person has yet to approve this phone. */
  | { step: 'matched'; pairing: string; code: string }
  /** Both have: the share is kept, under this id. */
  | { step: 'paired'; share: string }
  | { step: 'closed'; reason: ClosedReason; words: string }
  /** One is kept that this app cannot read. `cancel` lets it go. */
  | { step: 'unreadable'; words: string }

export type Started = { ok: true; state: PairingState } | { ok: false; words: string }

export interface ViewerPairing {
  state(): Promise<PairingState>
  /** Joins the pairing read to the caregiver. Refused, in words, for what cannot be one. */
  start(address: string, pairing: string): Promise<Started>
  /** Asks the relay and moves on. */
  poll(): Promise<PairingState>
  /** The caregiver's answer to the comparison. Throws unless a code is shown. */
  compared(same: boolean): Promise<PairingState>
  /** The caregiver stops. */
  cancel(): Promise<PairingState>
}

const ASK_AGAIN = 'Ask them to start again at the check-in computer, and use the new pairing they are given.'
const IF_APPROVED =
  'If they have already approved this phone, ask them to remove it at the check-in computer.'

/** What each way of closing says, to the caregiver holding this phone. */
export function closedWords(reason: ClosedReason): string {
  switch (reason) {
    case 'cancelled':
      return `You stopped the pairing, and this phone receives nothing from it. ${IF_APPROVED}`
    case 'codes-differ':
      return (
        'The codes did not match, so this phone will not receive anything from this pairing. ' +
        'A code misread does this, and so would someone between the two devices. Tell them ' +
        `not to approve this phone. ${IF_APPROVED}`
      )
    case 'joined-already':
      return (
        'Another phone joined this pairing before this one. Tell them now not to approve it, ' +
        'whatever code their computer shows: that code is not this phone’s. ' +
        ASK_AGAIN
      )
    case 'no-such-pairing':
      return `The relay knows no pairing by that name. It may have been misread, or have ended. ${ASK_AGAIN}`
    case 'ended':
      return (
        'The pairing ended before it was finished. It lasts ten minutes, and starting another ' +
        `one or restarting the check-in computer ends it too. ${ASK_AGAIN}`
      )
    case 'not-approved':
      return (
        'The pairing ended without this phone being approved, so it receives nothing. If the ' +
        `codes matched and they meant to approve it: ${ASK_AGAIN.charAt(0).toLowerCase()}${ASK_AGAIN.slice(1)} ` +
        IF_APPROVED
      )
    case 'unreachable':
      return 'The relay did not answer. Check its address, and that this phone is online, then start again.'
    case 'clock':
      return (
        `This phone’s clock and the relay’s are more than ${REQUEST_WINDOW_MS / MINUTE_MS} minutes ` +
        'apart, so the relay refused the pairing. Set both right, then start again.'
      )
    case 'too-many':
      return (
        'The relay has refused too many attempts from this network, and is taking no more for ' +
        'now. Wait a few minutes, then start again.'
      )
    case 'refused':
      return (
        'The relay did not answer as it should, so the pairing was stopped and this phone ' +
        `receives nothing from it. Tell them not to approve this phone. ${IF_APPROVED}`
      )
  }
}

/**
 * A pairing's id as typed or read aloud: in either case, with spaces or dashes, and with
 * the letters Crockford's base32 leaves out taken for the digits they are mistaken for.
 */
export function pairingIdOf(typed: string): string | null {
  const id = typed
    .replace(/[\s-]/g, '')
    .toUpperCase()
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1')
  return isPairingId(id) ? id : null
}

/** A pairing as this phone holds it, and keeps it. */
interface Held {
  /** What the share will be known by here. */
  share: string
  address: string
  pairing: string
  startedAt: number
  secrets: Secrets
  /** This phone's random value, kept to itself until the device has added its own. */
  value: string
  /** Whether the relay has answered at all. */
  heard: boolean
  /** The device's keys, as first given. */
  device: Keys | null
  /** The code, derived from the device's value as given before this phone revealed. */
  code: string | null
  /** Whether the relay took the reveal: the code is shown from then. */
  revealed: boolean
  /** Whether the caregiver said the codes match. */
  matched: boolean
  /** Whether the relay said the pairing is over, so it is not asked about it again. */
  over: boolean
  /** Whether the relay has this phone as a viewer: the person approved it. */
  approved: boolean
}

const UNREADABLE = {
  step: 'unreadable',
  words:
    'This phone has a pairing open that this version of the app cannot read. Stop it, then ' +
    `pair again. ${IF_APPROVED}`,
} as const

const NAME = 'pairing'
export const PAIRING_VERSION = 1
const WHAT = 'The pairing this phone had open'

function heldOf(kept: Record<string, unknown>): Held {
  const h = kept as unknown as Held & { version: number }
  const flags = [h.heard, h.revealed, h.matched, h.over, h.approved]
  const holds =
    isShareId(h.share) &&
    typeof h.address === 'string' &&
    // An address one could have been typed as. Whether this app may use it, `createViewerRelay` says.
    'origin' in relayAddress(h.address, true) &&
    isPairingId(h.pairing) &&
    Number.isSafeInteger(h.startedAt) &&
    isSecrets(h.secrets) &&
    isPairingValue(h.value) &&
    flags.every((f) => typeof f === 'boolean') &&
    (h.device === null || (isObject(h.device) && isKey(h.device.key) && isKey(h.device.receiveKey))) &&
    (h.code === null || (typeof h.code === 'string' && /^\d+$/.test(h.code) && h.device !== null)) &&
    (h.code !== null || !(h.revealed || h.matched || h.approved))
  if (!holds) throw new UnreadableKeptError(WHAT, 'a part of it is missing')
  return {
    share: h.share,
    address: h.address,
    pairing: h.pairing,
    startedAt: h.startedAt,
    secrets: h.secrets,
    value: h.value,
    heard: h.heard,
    device: h.device,
    code: h.code,
    revealed: h.revealed,
    matched: h.matched,
    over: h.over,
    approved: h.approved,
  }
}

/** The answer to a join, or null when it is not one. */
function joinedOf(body: unknown): Joined | null {
  if (!isObject(body) || !isObject(body.device)) return null
  const { key, receiveKey } = body.device
  const { deviceValue } = body
  if (!isKey(key) || !isKey(receiveKey)) return null
  if (deviceValue !== null && !isPairingValue(deviceValue)) return null
  return { device: { key, receiveKey }, deviceValue }
}

/** Whether to wait and ask again: nothing came, or the relay itself failed. */
const unanswered = (answer: RelayAnswer | null): answer is null =>
  answer === null || answer.status >= 500

export function createViewerPairing(options: {
  secrets: Keeping
  shares: ShareStore
  fetch?: typeof fetch
  now?: () => number
  /** See `relayAddress`. Left out, https alone. */
  thisMachine?: boolean
}): ViewerPairing {
  const { secrets: keeping, shares } = options
  const now = options.now ?? Date.now
  const exclusive = oneAtATime()
  /** How the last one ended here, while none is open. Not kept: said once, on this screen. */
  let last: PairingState = { step: 'none' }

  const load = async (): Promise<Held | null> => {
    const kept = await readKept(keeping, NAME, PAIRING_VERSION, WHAT)
    return kept === null ? null : heldOf(kept)
  }

  /** What is kept, or `unreadable`: it is there, and storage that fails is still thrown. */
  const loadOrSay = (): Promise<Held | null | 'unreadable'> =>
    load().catch((err: unknown) => {
      if (err instanceof UnreadableKeptError || err instanceof NewerKeptError) return 'unreadable'
      throw err
    })

  /** Kept as it now stands, before anything that rests on it is sent. */
  const keep = async (h: Held): Promise<Held> => {
    await keeping.write(NAME, JSON.stringify({ version: PAIRING_VERSION, ...h }))
    return h
  }

  const stateOf = (h: Held): PairingState => {
    const { pairing, heard, code } = h
    if (code === null || !h.revealed) return { step: 'joining', pairing, heard }
    return { step: h.matched ? 'matched' : 'code', pairing, code: showCode(code) }
  }

  /** Closed: its keys and value go with it, so nothing sealed to them can be read here. */
  const closed = async (reason: ClosedReason): Promise<PairingState> => {
    await keeping.remove(NAME)
    last = { step: 'closed', reason, words: closedWords(reason) }
    return last
  }

  /** Both people have said yes: the share is kept, and then the pairing is let go. */
  const paired = async (h: Held): Promise<PairingState> => {
    await shares.add({
      id: h.share,
      ended: false,
      address: h.address,
      device: h.device as Keys,
      name: null,
      pairedAt: new Date(now()).toISOString(),
      secrets: h.secrets,
      filesKey: await random32(),
      voidCards: [],
      countdown: null,
      lost: null,
    })
    await keeping.remove(NAME)
    last = { step: 'paired', share: h.share }
    return last
  }

  const settled = (h: Held): Promise<PairingState> =>
    h.approved && h.matched ? paired(h) : Promise.resolve(stateOf(h))

  /** Why a refusal before there is a code ends the pairing. */
  const refusalOf = (answer: RelayAnswer): ClosedReason => {
    if (isRefusal(answer, 409, 'joinedAlready')) return 'joined-already'
    if (isRefusal(answer, 404, 'pairingClosed')) return 'ended'
    if (answer.status === 404) return 'no-such-pairing'
    if (isRefusal(answer, 401, 'clock')) return 'clock'
    if (answer.status === 429) return 'too-many'
    return 'refused'
  }

  const outOfTime = (h: Held): boolean => now() - h.startedAt >= PAIRING_TTL_MS

  const relayOf = (h: Held): ViewerRelay =>
    createViewerRelay({
      address: h.address,
      secrets: h.secrets,
      fetch: options.fetch,
      now,
      thisMachine: options.thisMachine,
    })

  /**
   * The pairing is over, and this phone had a code: whether the person approved it is asked
   * (`standing`, so nothing is fetched by a phone whose caregiver has yet to compare), and
   * nothing but "not enrolled" or "ended" drops its keys. Any other answer is waited through:
   * dropped on a guess, the device would keep a viewer that can open nothing it is sent.
   */
  const afterwards = async (h: Held, relay: ViewerRelay): Promise<PairingState> => {
    const standing = standingOf(await relay.standing())
    // Approved, so the reveal landed, whether or not this phone was told.
    if (standing === 'viewer') return settled(await keep({ ...h, revealed: true, approved: true }))
    // Approved and removed again before this phone asked, or never approved. On the relay's
    // word, unlike a share's ending (KV-317): no check-in is held yet to lose by it, and a
    // relay that wants no pairing made need only not answer.
    if (standing !== 'unknown') return closed('not-approved')
    return stateOf(h)
  }

  const reveal = async (h: Held, relay: ViewerRelay): Promise<PairingState> => {
    const answer = await relay.reveal(h.pairing, h.value)
    // It may have landed: sent again next time, as the relay takes the same value again.
    if (unanswered(answer)) return stateOf(h)
    if (answer.status === 204) return stateOf(await keep({ ...h, revealed: true }))
    // Over, and an earlier one may have landed with its answer lost (review of #316).
    if (answer.status === 404) return afterwards(await keep({ ...h, over: true }), relay)
    // Refused for this phone's clock or its network, not for what it sent: the same holds.
    if (answer.status === 401 || answer.status === 429) return stateOf(h)
    return closed(refusalOf(answer))
  }

  const joinStep = async (h: Held): Promise<PairingState> => {
    const relay = relayOf(h)
    // With a code, this phone may have revealed and been approved without hearing of either.
    if (h.code !== null) return h.over || outOfTime(h) ? afterwards(h, relay) : reveal(h, relay)
    if (outOfTime(h)) return closed(h.heard ? 'ended' : 'unreachable')
    const own = await publicKeys(h.secrets)
    const commitment = await sha256Hex(
      commitmentInput({ pairing: h.pairing, viewer: own, value: h.value }),
    )
    const answer = await relay.join(h.pairing, { receiveKey: own.receiveKey, commitment })
    if (unanswered(answer)) return stateOf(h)
    if (answer.status !== 200) return closed(refusalOf(answer))
    const joined = joinedOf(answer.body)
    if (joined === null) return closed('refused')
    const { device, deviceValue } = joined
    if (h.device !== null && (h.device.key !== device.key || h.device.receiveKey !== device.receiveKey)) {
      return closed('refused')
    }
    const met: Held = { ...h, heard: true, device }
    if (deviceValue === null) return stateOf(h.device === null ? await keep(met) : met)
    const digest = await sha256(
      codeInput({ pairing: h.pairing, device, viewer: own, deviceValue, viewerValue: h.value }),
    )
    // Kept with the code before the value is sent: what it was given before it gave its own.
    return reveal(await keep({ ...met, code: codeOf(digest) }), relay)
  }

  /**
   * After the reveal. The relay takes the same reveal again while the pairing is open, so
   * that is how it is asked; once it is over, or out of time, `afterwards` says.
   */
  const codeStep = async (h: Held): Promise<PairingState> => {
    if (h.approved) return settled(h)
    const relay = relayOf(h)
    let at = h
    if (!at.over && !outOfTime(at)) {
      const answer = await relay.reveal(at.pairing, at.value)
      if (answer?.status !== 404) return stateOf(at)
      at = await keep({ ...at, over: true })
    }
    return afterwards(at, relay)
  }

  return {
    state: () =>
      exclusive(async () => {
        const h = await loadOrSay()
        if (h === 'unreadable') return UNREADABLE
        return h === null ? last : stateOf(h)
      }),

    start: (address, typed) =>
      exclusive(async () => {
        const relay = relayAddress(address, options.thisMachine === true)
        if ('problem' in relay) return { ok: false, words: relay.problem }
        const pairing = pairingIdOf(typed)
        if (pairing === null) {
          return {
            ok: false,
            words: 'That is not a pairing’s name. It is the ten letters and digits the check-in computer shows.',
          }
        }
        const open = await loadOrSay()
        if (open === 'unreadable') return { ok: false, words: UNREADABLE.words }
        if (open !== null) {
          return { ok: false, words: 'A pairing is open on this phone already. Finish or stop it first.' }
        }
        const h = await keep({
          share: crypto.randomUUID(),
          address: relay.origin,
          pairing,
          startedAt: now(),
          secrets: await newSecrets(),
          value: await random32(),
          heard: false,
          device: null,
          code: null,
          revealed: false,
          matched: false,
          over: false,
          approved: false,
        })
        return { ok: true, state: await joinStep(h) }
      }),

    poll: () =>
      exclusive(async () => {
        const h = await loadOrSay()
        if (h === 'unreadable') return UNREADABLE
        if (h === null) return last
        return h.revealed ? codeStep(h) : joinStep(h)
      }),

    compared: (same) =>
      exclusive(async () => {
        const h = await load()
        if (h === null || !h.revealed) throw new Error('Nothing to compare: there is no code yet.')
        if (!same) return closed('codes-differ')
        return settled(await keep({ ...h, matched: true }))
      }),

    cancel: () =>
      exclusive(async () => {
        // One this app cannot read is let go too: it is minutes old, and kept it would stop
        // every pairing after it.
        return (await loadOrSay()) === null ? last : closed('cancelled')
      }),
  }
}
