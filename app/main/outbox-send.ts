import {
  ENVELOPE_RETENTION_MS,
  type Envelope,
  isKey,
  isObject,
  isStream,
  MAX_ENVELOPES_PER_POST,
  MAX_POST_BYTES_AT_MIN_UPLINK,
  MINUTE_MS,
} from '@kinvue/core/sync/protocol'
import type { CheckInDelivery, DeliveryState } from '../shared/sharing'
import type { ApprovedViewer, ViewerStore } from './device-viewers'
import type { DeviceSealer } from './envelope-seal'
import type { Kept, MadeSeal, OutboxStatus, OutboxStore, Stream } from './outbox'
import type { RelayAnswer, RelayClient } from './relay-client'

/**
 * Sending the outbox (KV-304, #41's second half): each viewer's entries sealed to them and
 * posted to the household's relay, and let go once the relay says they acknowledged them.
 * Its own module, free of Electron, so what is posted, to whom and when is tested in plain
 * node.
 *
 * - **The relay is the authority on what was acknowledged** (KV-39): each pass reads
 *   `GET /v1/deliveries` first, and the outbox lets go of what it says each viewer holds.
 *   A relay that says less than it said before (restored from an older backup, T21), or
 *   more than was ever given, is not posted to for that viewer: the first could never be
 *   delivered contiguously again, the second is not this device's stream. Each is said.
 * - **Each viewer's entries are posted apart**, so a viewer the relay no longer holds, or
 *   whose mailbox is full, stops only their own (T21). A post is all taken or none.
 * - **Sealed once, posted as the same bytes** (`outbox.ts`): the seal is kept before the
 *   first post, so an answer lost on the way back costs a repost the relay counts once
 *   (#30), not a new delivery in the viewer's access history (KV-224).
 * - **Posted again only when the relay may not hold it**: never posted, or above the
 *   highest stream it says is waiting, as the same bytes. And **sealed again a day before
 *   it would expire there** (KV-33's fourteen days): the relay starts a waiting stream's
 *   time again only for new bytes, and the same bytes posted after it had dropped them
 *   would leave a gap below the highest it holds, which its deliveries cannot show. So a
 *   viewer back after weeks offline finds everything still waiting, at the cost of one new
 *   delivery in their access history for each fortnight they were away.
 * - **Only to viewers still sent to** (`confirmed && ending === null`), read off the list at
 *   each pass, never from the outbox alone.
 * - **Never waited on.** The check-in's reply never waits for a pass; a pass the relay does
 *   not answer is tried again later (`createOutboxSender`), and nothing is lost meanwhile:
 *   it is all in the outbox.
 */

export interface SendSteps {
  viewers: Pick<ViewerStore, 'load' | 'list'>
  outbox: OutboxStore
  /** The relay to post to, or null when there is none to ask now. */
  relay(): Promise<RelayClient | null>
  /** What seals to a viewer, or null while the device's keys are not held. */
  sealer(): DeviceSealer | null
  now(): number
  /** Something that stops a viewer's entries being posted, or a pass: said, not thrown. */
  failed(err: unknown): void
}

/** What one pass came to. */
export type Sent =
  /** Nothing waits to be posted or acknowledged. */
  | { kind: 'idle' }
  /** Not tried: who is sent to, the outbox, the relay or the keys could not be had. */
  | { kind: 'skipped'; why: 'list' | Exclude<OutboxStatus, 'ready'> | 'no-relay' | 'no-keys' }
  /** The relay did not answer, or not as a relay does. */
  | { kind: 'unreachable' }
  /**
   * The relay answered. `posted` envelopes went in; `waiting`, entries are not yet
   * acknowledged; `stuck`, viewers whose entries could not be posted this pass.
   */
  | { kind: 'sent'; posted: number; waiting: number; stuck: number }

/** Where one viewer's stream stands at the relay, as `GET /v1/deliveries` says. */
export interface Standing {
  viewer: string
  ackedThrough: number
  highestWaiting: number | null
}

/**
 * Each viewer's standing in the relay's answer, or null unless it is one, read whole: a
 * field out of shape is not read as a number it might have meant.
 */
export function standingsIn(answer: RelayAnswer | null): Standing[] | null {
  if (answer === null || answer.status !== 200 || !isObject(answer.body)) return null
  const { viewers } = answer.body
  if (!Array.isArray(viewers)) return null
  const standings: Standing[] = []
  for (const v of viewers) {
    if (!isObject(v) || !isKey(v.viewer)) return null
    const { ackedThrough, highestWaiting } = v
    if (!(ackedThrough === 0 || isStream(ackedThrough))) return null
    if (!(highestWaiting === null || isStream(highestWaiting))) return null
    standings.push({ viewer: v.viewer, ackedThrough, highestWaiting })
  }
  return standings
}

/** The envelopes of `due`, in posts the relay takes and a slow line carries in time. */
export function batchesOf(envelopes: readonly Envelope[]): Envelope[][] {
  const batches: Envelope[][] = []
  let batch: Envelope[] = []
  let size = 0
  for (const e of envelopes) {
    // Each envelope's JSON around its bytes, generously: a key, a number and the field names.
    const cost = e.sealed.length + 128
    if (batch.length > 0 && (batch.length >= MAX_ENVELOPES_PER_POST || size + cost > MAX_POST_BYTES_AT_MIN_UPLINK)) {
      batches.push(batch)
      batch = []
      size = 0
    }
    batch.push(e)
    size += cost
  }
  if (batch.length > 0) batches.push(batch)
  return batches
}

/** How long after it was posted an entry is sealed again: a day before the relay drops it. */
export const RENEW_AFTER_MS = ENVELOPE_RETENTION_MS - 24 * 60 * MINUTE_MS

/** Whether `entry` is near enough to expiring at the relay to be sealed again. */
const isAgeing = (entry: Kept, now: number): boolean =>
  entry.postedAt !== null && now - entry.postedAt >= RENEW_AFTER_MS

/** Whether `entry` is to be posted this pass, given the relay's `standing`. */
const isDue = (entry: Kept, standing: Standing, now: number): boolean =>
  entry.postedAt === null ||
  standing.highestWaiting === null ||
  entry.stream > standing.highestWaiting ||
  isAgeing(entry, now)

/** Why a viewer's entries are not posted, said with their name, never their keys. */
const stuckOn = (v: ApprovedViewer, why: string): Error =>
  new Error(`Check-ins for ${v.name} were not sent: ${why}`)

/**
 * One pass. A viewer whose entries cannot be posted is told to `failed`, and the rest are
 * still posted; the relay not answering ends the pass, since it would not answer the rest.
 */
export async function sendOnce(steps: SendSteps): Promise<Sent> {
  await steps.viewers.load()
  const list = steps.viewers.list()
  if (list === null) return { kind: 'skipped', why: 'list' }
  const standing = await steps.outbox.load()
  if (standing !== 'ready') return { kind: 'skipped', why: standing }
  const sentTo = list.filter((v) => v.confirmed && v.ending === null)
  const streamOf = (v: ApprovedViewer): Stream | undefined =>
    steps.outbox.streams()?.find((s) => s.shareId === v.shareId && s.viewer === v.viewer.key)
  const toSend = sentTo.filter((v) => (streamOf(v)?.entries.length ?? 0) > 0)
  if (toSend.length === 0) return { kind: 'idle' }

  const client = await steps.relay()
  if (client === null) return { kind: 'skipped', why: 'no-relay' }
  const sealer = steps.sealer()
  if (sealer === null) return { kind: 'skipped', why: 'no-keys' }

  const answer = await client.deliveries()
  if (answer === null) return { kind: 'unreachable' }
  const standings = standingsIn(answer)
  if (standings === null) {
    steps.failed(new Error(`The relay's answer about deliveries was not read (status ${String(answer.status)}).`))
    return { kind: 'unreachable' }
  }

  let posted = 0
  let stuck = 0
  for (const v of toSend) {
    try {
      const at = standings.find((s) => s.viewer === v.viewer.key)
      const before = streamOf(v)
      if (before === undefined) continue
      if (at === undefined) {
        steps.failed(stuckOn(v, 'the relay does not hold them as a viewer.'))
        stuck += 1
        continue
      }
      if (at.ackedThrough >= before.next) {
        steps.failed(stuckOn(v, 'the relay says they hold more than this computer gave them.'))
        stuck += 1
        continue
      }
      if (at.ackedThrough < before.acknowledged) {
        steps.failed(
          stuckOn(v, 'the relay says they hold less than it said before, as a relay restored from an older backup would.'),
        )
        stuck += 1
        continue
      }
      if (at.ackedThrough > before.acknowledged) await steps.outbox.acknowledged(v.shareId, at.ackedThrough)

      const now = steps.now()
      const due = (streamOf(v)?.entries ?? []).filter((e) => isDue(e, at, now))
      if (due.length === 0) continue
      // Sealed, and the seals kept, before anything is posted: every post is these bytes.
      const made: MadeSeal[] = []
      for (const e of due) {
        const renewed = isAgeing(e, now)
        if (e.sealed !== null && !renewed) continue
        const s = await sealer.seal(v.viewer, e)
        made.push(renewed ? { stream: e.stream, sealed: s.envelope.sealed, renewed } : { stream: e.stream, sealed: s.envelope.sealed })
      }
      if (made.length > 0) await steps.outbox.keepSealed(v.shareId, made)
      const sealed = (streamOf(v)?.entries ?? []).filter((e) => due.some((d) => d.stream === e.stream))
      const envelopes = sealed.flatMap((e) =>
        e.sealed === null ? [] : [{ viewer: v.viewer.key, stream: e.stream, sealed: e.sealed }],
      )
      for (const batch of batchesOf(envelopes)) {
        const took = await client.postEnvelopes(batch)
        if (took === null) return { kind: 'unreachable' }
        if (took.status !== 200) {
          const why =
            took.status === 422
              ? 'the relay does not hold them as a viewer.'
              : took.status === 507
                ? 'their mailbox at the relay is full.'
                : `the relay refused them (status ${String(took.status)}).`
          throw stuckOn(v, why)
        }
        await steps.outbox.posted(v.shareId, batch.map((e) => e.stream), steps.now())
        posted += batch.length
      }
    } catch (err) {
      steps.failed(err)
      stuck += 1
    }
  }
  const waiting = sentTo.reduce((n, v) => n + (streamOf(v)?.entries.length ?? 0), 0)
  return { kind: 'sent', posted, waiting, stuck }
}

/** The first wait after the relay did not answer; each one after it is twice the last. */
export const RETRY_FIRST_MS = 30 * 1000
/** The longest wait between tries while the relay does not answer. */
export const RETRY_MOST_MS = 15 * MINUTE_MS
/** How often the relay is asked what was acknowledged while anything waits to be. */
export const ASK_AGAIN_MS = 5 * MINUTE_MS

/** Where sending stands, for the dashboard: when it last tried, and since when it has not reached the relay. */
export interface SendingNow {
  /** When the last pass ended, or null before the first. */
  lastAt: number | null
  /** When the relay first went unanswered, of the tries since it last answered; null while it answers. */
  unreachableSince: number | null
}

/** A timer: runs `run` after `ms`, and gives back what cancels it. */
export type Later = (ms: number, run: () => void) => () => void

const later: Later = (ms, run) => {
  const timer = setTimeout(run, ms)
  // A wait for the relay never keeps the app from closing.
  timer.unref()
  return () => clearTimeout(timer)
}

/**
 * Passes one at a time, and never one too few, as the filler's are; and the next one set
 * by how the last went: soon and then less often while the relay does not answer, every few
 * minutes while anything waits to be acknowledged, and not at all while nothing does — a
 * check-in, a restore or a change to who is sent to asks again (`send`).
 */
export function createOutboxSender(
  steps: SendSteps,
  wait: Later = later,
): { send(): Promise<void>; now(): SendingNow } {
  let tail: Promise<void> = Promise.resolve()
  let waiting: Promise<void> | null = null
  let cancel: (() => void) | null = null
  let backoff = RETRY_FIRST_MS
  const state: SendingNow = { lastAt: null, unreachableSince: null }

  const schedule = (ms: number): void => {
    cancel = wait(ms, () => {
      cancel = null
      void send()
    })
  }

  const pass = async (): Promise<void> => {
    waiting = null
    cancel?.()
    cancel = null
    let sent: Sent | null
    try {
      sent = await sendOnce(steps)
    } catch (err) {
      // Not the relay's doing (the outbox, say): tried again, but not said as unreachable.
      steps.failed(err)
      sent = null
    }
    const at = steps.now()
    state.lastAt = at
    if (sent === null || sent.kind === 'unreachable' || (sent.kind === 'skipped' && sent.why === 'locked')) {
      if (sent?.kind === 'unreachable') state.unreachableSince ??= at
      schedule(backoff)
      backoff = Math.min(backoff * 2, RETRY_MOST_MS)
      return
    }
    backoff = RETRY_FIRST_MS
    if (sent.kind === 'sent' || sent.kind === 'idle') state.unreachableSince = null
    if (sent.kind === 'sent' && sent.waiting > 0) schedule(ASK_AGAIN_MS)
  }

  const send = (): Promise<void> => {
    if (waiting !== null) return waiting
    const next = tail.then(pass)
    waiting = next
    tail = next
    return next
  }

  return { send, now: () => ({ ...state }) }
}

/**
 * Where `checkIn` stands with each viewer it is sent to (KV-304), for the dashboard, from
 * the list and the outbox alone: asks the relay nothing, so the dashboard never waits on
 * it. A viewer whose history begins after it, or who is not sent to, is not named.
 */
export function deliveryOf(
  checkIn: { id: string; personId: string; capturedAt: string },
  list: readonly ApprovedViewer[] | null,
  streams: readonly Stream[] | null,
  sending: SendingNow,
): CheckInDelivery {
  const viewers: CheckInDelivery['viewers'] = []
  for (const v of list ?? []) {
    if (!v.confirmed || v.ending !== null || v.personId !== checkIn.personId) continue
    if (checkIn.capturedAt < (v.from ?? v.approvedAt)) continue
    const stream = streams?.find((s) => s.shareId === v.shareId && s.viewer === v.viewer.key)
    let state: DeliveryState = 'waiting'
    if (stream?.skipped.includes(checkIn.id) === true) state = 'not-sendable'
    const at = stream?.given.indexOf(checkIn.id) ?? -1
    if (stream !== undefined && at >= 0) {
      const number = at + 1
      if (number <= stream.acknowledged) state = 'collected'
      else if ((stream.entries.find((e) => e.stream === number)?.postedAt ?? null) !== null) state = 'sent'
    }
    viewers.push({ name: v.name, state })
  }
  const unreachableSince = viewers.some((v) => v.state === 'waiting') ? sending.unreachableSince : null
  return { viewers, unreachableSince }
}
