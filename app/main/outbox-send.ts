import {
  ENVELOPE_RETENTION_MS,
  type Envelope,
  isKey,
  isObject,
  isStream,
  MAX_ENVELOPES_PER_POST,
  MAX_POST_BYTES_AT_MIN_UPLINK,
  MINUTE_MS,
  REFUSED,
  troublesIn,
} from '@kinvue/core/sync/protocol'
import type { CheckInDelivery, DeletedThere, DeliveryState, OnPhones, StuckWhy } from '../shared/sharing'
import type { ApprovedViewer, ViewerStore, ViewersStatus } from './device-viewers'
import type { DeviceSealer } from './envelope-seal'
import {
  deletionAt,
  type Kept,
  type MadeSeal,
  mayBeThere,
  type OutboxStatus,
  type OutboxStore,
  type Stream,
} from './outbox'
import { anyCard } from './card-agrees'
import { agreeing } from './relay-agrees'
import type { RelayHealth } from './relay-health'
import { endedByCard, enrolledBy, errorOf, type RelayAnswer, type RelayClient } from './relay-client'

/**
 * Sending the outbox (KV-304, #41's second half): each viewer's entries sealed to them and
 * posted to the household's relay, and let go once the relay says they acknowledged them.
 * Its own module, free of Electron, so what is posted, to whom and when is tested in plain
 * node.
 *
 * - **The relay is the authority on what was acknowledged** (KV-39): each pass reads
 *   `GET /v1/deliveries` first, and the outbox lets go of what it says each viewer holds.
 *   A relay that says less than it said before, or does not hold a viewer, was restored from
 *   an older backup (T21): it is told again first (`relay-agrees.ts`, KV-351), and is not
 *   posted to for a viewer it still says it of. One that says more than was ever given is not
 *   posted to for them either: that is not this device's stream. Each is said.
 * - **Asked with nothing to post too**, while anyone has or had access, so someone removed is
 *   not left with it until the next check-in. Tried again for that alone only now and then,
 *   while somebody is sent to, to learn whether the relay is still there (KV-361).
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
  /**
   * Fills the outbox (`outbox-fill.ts`), run at the start of each of `createOutboxSender`'s
   * passes and inside them, so a fill — and the check-ins it takes out — never runs while a
   * pass seals or posts (review of #305). `sendOnce` alone does not fill. `ended` is whether
   * the relay last said a recovery card ended every share, when nothing new is given.
   */
  fill?(ended: boolean): Promise<unknown>
  viewers: Pick<ViewerStore, 'load' | 'list' | 'removed' | 'disagreed' | 'endedAtRelay' | 'cards'>
  /** Told whether the relay answered each pass, and what it said was wrong there (KV-361). */
  health?: Pick<RelayHealth, 'heard' | 'silent' | 'clock' | 'unused'>
  outbox: OutboxStore
  /**
   * The relay to post to; `later` while what it needs is there but cannot be read just now
   * (a key store still locked, say: tried again soon); null when there is none to post to.
   */
  relay(): Promise<RelayClient | 'later' | null>
  /** What seals to a viewer; `later` while the device's keys are there but not readable yet; null when there are none. */
  sealer(): DeviceSealer | 'later' | null
  now(): number
  /** Something that stops a viewer's entries being posted, or a pass: said, not thrown. */
  failed(err: unknown): void
}

/** What one pass came to. */
export type Sent =
  /**
   * Nothing waits to be posted or acknowledged. `silent` when the relay did not answer, with
   * somebody to send to the next time (KV-361).
   */
  | { kind: 'idle'; silent?: true }
  /**
   * Not tried: who is sent to, the outbox, the relay or the keys could not be had. `later`
   * when they are there but could not be read just now, so the pass is tried again soon
   * rather than waiting for the next check-in (review of #305).
   */
  | { kind: 'skipped'; why: 'list' | 'outbox' | 'relay' | 'keys'; later: boolean }
  /** The relay did not answer, or not as a relay does; `since`, when `health` knows. */
  | { kind: 'unreachable'; since?: number }
  /**
   * The relay answered. `posted` envelopes went in; `waiting`, entries are not yet
   * acknowledged; `stuck`, the viewers the relay would not be posted to this pass, and why
   * (review of #305). A viewer this device failed to seal for is said, not listed.
   * `unfinished` when it was told again who has access and may not have done it
   * (`relay-agrees.ts`; review of #353). `troubled` when it said something is wrong there:
   * `slow` when that is only its backups, which are made once a day.
   */
  | {
      kind: 'sent'
      posted: number
      waiting: number
      stuck: { shareId: string; why: StuckWhy }[]
      unfinished?: true
      troubled?: 'soon' | 'slow'
    }
  /** The relay says a recovery card ended every share (KV-342): it takes nothing, for any of `shareIds`. */
  | { kind: 'ended'; shareIds: string[] }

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

/** How long after its bytes were first offered an entry is sealed again: a day before the relay drops it. */
export const RENEW_AFTER_MS = ENVELOPE_RETENTION_MS - 24 * 60 * MINUTE_MS

/**
 * Whether `entry` is near enough to expiring at the relay to be sealed again: counted from
 * when its bytes were first offered, the earliest the relay can have started its time,
 * never from a repost it only held (review of #305).
 *
 * **A deleted check-in's entry has no text to seal again** (KV-325), so from then on its bytes
 * are posted as they are at every pass, until acknowledged (review of #326). The relay holds
 * the same bytes once and starts no new time for them, so a post while it has them changes
 * nothing, and the first one after it dropped them puts them back. When that is cannot be told
 * from here: a first post whose answer was lost started the relay's time and left no mark.
 */
const isAgeing = (entry: Kept, now: number): boolean =>
  entry.offeredAt !== null && now - entry.offeredAt >= RENEW_AFTER_MS

/** Whether `entry` is to be posted this pass, given the relay's `standing`. */
const isDue = (entry: Kept, standing: Standing, now: number): boolean =>
  entry.postedAt === null ||
  standing.highestWaiting === null ||
  entry.stream > standing.highestWaiting ||
  isAgeing(entry, now)

/** Whether a store's status is one that may read as ready soon: unread, its key not saved yet, or locked. */
const notYet = (status: OutboxStatus | ViewersStatus): boolean =>
  status === 'unread' || status === 'not-yet' || status === 'locked'

/** Why a viewer's entries are not posted, said with their name, never their keys. */
const stuckOn = (v: ApprovedViewer, why: string): Error =>
  new Error(`Check-ins for ${v.name} were not sent: ${why}`)

/** What the log says of each reason; the dashboard says it in the caregiver's words (`deliveryLines`). */
const LOGGED: Record<Exclude<StuckWhy, 'refused' | 'ended'>, string> = {
  'not-held': 'the relay does not hold them as a viewer.',
  full: 'their mailbox at the relay is full.',
  behind: 'the relay says they hold less than it said before, as a relay restored from an older backup would.',
  ahead: 'the relay says they hold more than this computer gave them.',
}

/**
 * One pass. A viewer whose entries cannot be posted is told to `failed`, and the rest are
 * still posted; the relay not answering ends the pass, since it would not answer the rest.
 *
 * `ended` is whether the relay last said that a recovery card ended every share: it is asked
 * again then even with nothing waiting, as nothing is given while it says so (`fillOnce`).
 * `unfinished` is whether the last pass was: a relay that does not answer then is tried again.
 */
export async function sendOnce(steps: SendSteps, ended = false, unfinished = false): Promise<Sent> {
  const listed = await steps.viewers.load()
  const list = steps.viewers.list()
  if (list === null) return { kind: 'skipped', why: 'list', later: notYet(listed) }
  const standing = await steps.outbox.load()
  if (standing !== 'ready') return { kind: 'skipped', why: 'outbox', later: notYet(standing) }
  const sentTo = list.filter((v) => v.confirmed && v.ending === null)
  if (sentTo.length === 0) await steps.health?.unused()
  const removed = steps.viewers.removed() ?? []
  const cards = steps.viewers.cards.now()
  const streamOf = (v: ApprovedViewer): Stream | undefined =>
    steps.outbox.streams()?.find((s) => s.shareId === v.shareId && s.viewer === v.viewer.key)
  const toSend = sentTo.flatMap((v) => {
    const stream = streamOf(v)
    return stream !== undefined && stream.entries.length > 0 ? [{ v, before: stream }] : []
  })
  const nothing = toSend.length === 0 && !unfinished && !(ended && sentTo.length > 0)
  // A card is checked with nobody listed too (review of #354): a void one in use there lets nobody
  // be paired, and then ends this computer's enrolment.
  if (nothing && sentTo.length === 0 && removed.length === 0 && (cards === null || !anyCard(cards))) {
    return { kind: 'idle' }
  }

  const client = await steps.relay()
  if (client === null || client === 'later') return { kind: 'skipped', why: 'relay', later: client === 'later' }
  // Only what is sent needs sealing (review of #353).
  const sealer = toSend.length === 0 ? null : steps.sealer()
  if (sealer === 'later' || (sealer === null && toSend.length > 0)) {
    return { kind: 'skipped', why: 'keys', later: sealer === 'later' }
  }

  const answer = await client.deliveries()
  /** One called off that this relay may not have heard of: asked until it has (review of #354). */
  const unheard = cards?.void.some((v) => !v.told && v.address === client.address) === true
  /**
   * Nothing waits, so the relay is asked only whether it agrees who has access. For that alone it
   * is not tried again and again: it may be gone for good.
   */
  const only = nothing && !unheard
  const unanswered = async (clock = false): Promise<Sent> => {
    let since: number | undefined
    if (sentTo.length > 0) {
      if (clock) await steps.health?.clock()
      else since = await steps.health?.silent()
    }
    if (!only) return { kind: 'unreachable', ...(since === undefined ? {} : { since }) }
    return sentTo.length > 0 ? { kind: 'idle', silent: true } : { kind: 'idle' }
  }
  if (answer === null) return unanswered()
  // With nobody sent to, nothing goes unsent for a card that ended every share (review of #353),
  // nor before this computer is enrolled at a new relay (second review of #354).
  if (sentTo.length === 0 && enrolledBy(answer) === false) return { kind: 'idle' }
  if (endedByCard(answer)) {
    await steps.health?.unused()
    return { kind: 'ended', shareIds: sentTo.map((v) => v.shareId) }
  }
  const read = standingsIn(answer)
  if (read === null) {
    steps.failed(new Error(`The relay's answer about deliveries was not read (status ${String(answer.status)}).`))
    // Not silence: it is there, and says what is wrong (review of #362).
    return unanswered(answer.status === 401 && errorOf(answer.body) === REFUSED.clock)
  }
  const troubles = sentTo.length === 0 || !isObject(answer.body) ? [] : troublesIn(answer.body.troubles)
  await steps.health?.heard(troubles)
  const agreed = await agreeing({
    client,
    viewers: steps.viewers,
    sentTo,
    removed,
    cards,
    standings: read,
    had: (v) => streamOf(v)?.acknowledged ?? 0,
    now: steps.now(),
    failed: (err) => steps.failed(err),
  })
  const { standings } = agreed

  let posted = 0
  // Whoever it would not take back and has nothing waiting: the rest are found below.
  const stuck: { shareId: string; why: StuckWhy }[] = agreed.refused
    .filter((v) => !toSend.some((x) => x.v === v))
    .map((v) => ({
      shareId: v.shareId,
      why: standings.some((s) => s.viewer === v.viewer.key) ? 'behind' : 'not-held',
    }))
  const stop = (v: ApprovedViewer, why: StuckWhy, words: string): void => {
    steps.failed(stuckOn(v, words))
    stuck.push({ shareId: v.shareId, why })
  }
  for (const { v, before } of toSend) {
    if (sealer === null) break
    try {
      const at = standings.find((s) => s.viewer === v.viewer.key)
      if (at === undefined) {
        stop(v, 'not-held', LOGGED['not-held'])
        continue
      }
      if (at.ackedThrough >= before.next) {
        stop(v, 'ahead', LOGGED.ahead)
        continue
      }
      if (at.ackedThrough < before.acknowledged) {
        stop(v, 'behind', LOGGED.behind)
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
        const { stream, previous, record } = e
        if (record === null || (e.sealed !== null && !renewed)) continue
        const s = await sealer.seal(v.viewer, { stream, previous, record })
        const seal = { stream, previous, record, sealed: s.envelope.sealed }
        made.push(renewed ? { ...seal, renewed } : seal)
      }
      if (made.length > 0) await steps.outbox.keepSealed(v.shareId, made)
      const sealed = (streamOf(v)?.entries ?? []).filter((e) => due.some((d) => d.stream === e.stream))
      const envelopes = sealed.flatMap((e) =>
        e.sealed === null ? [] : [{ viewer: v.viewer.key, stream: e.stream, sealed: e.sealed }],
      )
      for (const batch of batchesOf(envelopes)) {
        // Offered before it is posted: an answer lost on the way back still leaves the relay,
        // and perhaps the phone, holding it, so it is never changed here again.
        await steps.outbox.offering(v.shareId, batch.map((e) => e.stream), steps.now())
        const took = await client.postEnvelopes(batch)
        if (took === null) return { kind: 'unreachable' }
        if (took.status === 422) {
          stop(v, 'not-held', LOGGED['not-held'])
          break
        }
        if (took.status === 507) {
          stop(v, 'full', LOGGED.full)
          break
        }
        if (took.status !== 200) {
          stop(v, 'refused', `the relay refused them (status ${String(took.status)}).`)
          break
        }
        await steps.outbox.posted(v.shareId, batch.map((e) => e.stream), steps.now())
        posted += batch.length
      }
    } catch (err) {
      // This device's own doing (a seal, the outbox), not the relay's: said, and tried again.
      steps.failed(err)
    }
  }
  const waiting = sentTo.reduce((n, v) => n + (streamOf(v)?.entries.length ?? 0), 0)
  return {
    kind: 'sent',
    posted,
    waiting,
    stuck,
    ...(agreed.unfinished ? { unfinished: true } : {}),
    ...(troubles.length > 0 ? { troubled: troubles.every((t) => t.kind === 'backup') ? 'slow' : 'soon' } : {}),
  }
}

/** The first wait after the relay did not answer; each one after it is twice the last. */
export const RETRY_FIRST_MS = 30 * 1000
/** The longest wait between tries while the relay does not answer. */
export const RETRY_MOST_MS = 15 * MINUTE_MS
/** How often the relay is asked what was acknowledged while anything waits to be. */
export const ASK_AGAIN_MS = 5 * MINUTE_MS
/**
 * How often it is asked with nothing waiting, while it could not write or delete something (KV-361),
 * so that the dashboard stops saying so in the hour after it is put right.
 */
export const ASK_TROUBLED_MS = 60 * MINUTE_MS
/** And while that is only its backups: more often would learn nothing (T4; review of #362). */
export const ASK_BACKUP_MS = 24 * 60 * MINUTE_MS

/** Where sending stands, for the dashboard: when it last tried, and since when it has not reached the relay. */
export interface SendingNow {
  /** When the last pass ended, or null before the first. */
  lastAt: number | null
  /** When the relay first went unanswered, of the tries since it last answered; null while it answers. */
  unreachableSince: number | null
  /** Each viewer the relay would not be posted to at the last pass it answered, by share id (review of #305). */
  stuck: Record<string, StuckWhy>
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
 * Passes one at a time, and never one too few, as the filler's are, each filling the outbox
 * first and then sending it as one step; and the next one set
 * by how the last went: soon and then less often while the relay does not answer, every few
 * minutes while anything waits to be acknowledged, and not at all while nothing does — a
 * check-in, a restore or a change to who is sent to asks again (`send`). But for a relay that did
 * not answer, or said something is wrong there, which is asked again to learn when it is not
 * (KV-361).
 *
 * Nor once the relay says a recovery card ended every share (review of #343): it takes nothing
 * however often it is asked, so it is asked only as those ask, and what is new is kept out of
 * the outbox. Should it say otherwise, the same pass gives what was kept out, and sends it.
 *
 * **A pass left unfinished is run again as an unanswered one is** (review of #353), and so are
 * those after it that the relay does not answer: someone removed may still have access there.
 */
export function createOutboxSender(
  steps: SendSteps,
  wait: Later = later,
): { send(): Promise<void>; now(): SendingNow } {
  let tail: Promise<void> = Promise.resolve()
  let waiting: Promise<void> | null = null
  let cancel: (() => void) | null = null
  let backoff = RETRY_FIRST_MS
  let ended = false
  let unfinished = false
  const state: SendingNow = { lastAt: null, unreachableSince: null, stuck: {} }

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
      await steps.fill?.(ended)
      sent = await sendOnce(steps, ended, unfinished)
      if (ended && (sent.kind === 'sent' || sent.kind === 'idle')) {
        ended = false
        await steps.fill?.(ended)
        sent = await sendOnce(steps, ended, unfinished)
      }
    } catch (err) {
      // Not the relay's doing (the outbox, say): tried again, but not said as unreachable.
      steps.failed(err)
      sent = null
    }
    const at = steps.now()
    state.lastAt = at
    if (sent === null || sent.kind === 'unreachable' || (sent.kind === 'skipped' && sent.later)) {
      // As the note at the top of the dashboard counts it, across restarts, so that the two never
      // give two dates (review of #362).
      if (sent?.kind === 'unreachable') state.unreachableSince = sent.since ?? state.unreachableSince ?? at
      schedule(backoff)
      backoff = Math.min(backoff * 2, RETRY_MOST_MS)
      return
    }
    unfinished = sent.kind === 'sent' && sent.unfinished === true
    const soon = backoff
    backoff = unfinished ? Math.min(backoff * 2, RETRY_MOST_MS) : RETRY_FIRST_MS
    // Answered, nothing to send, or nothing to send it to: the relay is not waited on
    // (review of #305), so the dashboard does not say it is tried again, and who it would
    // not take is what this pass found.
    state.unreachableSince = null
    if (sent.kind === 'ended') {
      // Said once, not at every pass that finds it so.
      if (!ended) steps.failed(new Error('Check-ins are not sent: the relay says a recovery card ended every share.'))
      ended = true
      state.stuck = Object.fromEntries(sent.shareIds.map((id) => [id, 'ended']))
      return
    }
    state.stuck = sent.kind === 'sent' ? Object.fromEntries(sent.stuck.map((x) => [x.shareId, x.why])) : {}
    const waits = sent.kind === 'sent' && sent.waiting > 0
    if (unfinished) schedule(waits ? Math.min(soon, ASK_AGAIN_MS) : soon)
    else if (waits) schedule(ASK_AGAIN_MS)
    else if (sent.kind === 'idle' && sent.silent === true) schedule(RETRY_MOST_MS)
    else if (sent.kind === 'sent' && sent.troubled !== undefined) {
      schedule(sent.troubled === 'slow' ? ASK_BACKUP_MS : ASK_TROUBLED_MS)
    }
  }

  const send = (): Promise<void> => {
    if (waiting !== null) return waiting
    const next = tail.then(pass)
    waiting = next
    tail = next
    return next
  }

  return { send, now: () => ({ ...state, stuck: { ...state.stuck } }) }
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
    // Not collected, and the relay would not take it: said why, never as merely not yet.
    const why = sending.stuck[v.shareId]
    if (why !== undefined && (state === 'waiting' || state === 'sent')) {
      viewers.push({ shareId: v.shareId, name: v.name, state: 'stuck', why })
      continue
    }
    viewers.push({ shareId: v.shareId, name: v.name, state })
  }
  const unreachableSince = viewers.some((v) => v.state === 'waiting') ? sending.unreachableSince : null
  return { viewers, unreachableSince }
}

/** The viewers `personId`'s check-ins are still sent to. */
const sentToFor = (personId: string, list: readonly ApprovedViewer[] | null): ApprovedViewer[] =>
  (list ?? []).filter((v) => v.confirmed && v.ending === null && v.personId === personId)

/**
 * Whether what `viewers` were sent can be told. With nobody sent to there is nothing to tell,
 * so an outbox that will not open is no doubt about them (review of #326).
 */
const canTell = (
  list: readonly ApprovedViewer[] | null,
  streams: readonly Stream[] | null,
  viewers: readonly ApprovedViewer[],
): boolean => list !== null && (streams !== null || viewers.length === 0)

const streamFor = (streams: readonly Stream[] | null, v: ApprovedViewer): Stream | undefined =>
  streams?.find((s) => s.shareId === v.shareId && s.viewer === v.viewer.key)

/**
 * Whose phones may have any of the check-ins `ids` (review of #326): what a deletion is about
 * to reach, said before it is made. Not a viewer whose history begins after all of them, nor
 * one none of them was ever offered for: those are taken out, and their phone never knows.
 */
export function onPhones(
  personId: string,
  ids: readonly string[],
  list: readonly ApprovedViewer[] | null,
  streams: readonly Stream[] | null,
): OnPhones {
  const viewers = sentToFor(personId, list)
  const names = viewers
    .filter((v) => {
      const stream = streamFor(streams, v)
      return stream !== undefined && ids.some((id) => {
        const number = stream.given.indexOf(id) + 1
        return number > 0 && mayBeThere(stream, number)
      })
    })
    .map((v) => v.name)
  return { known: canTell(list, streams, viewers), names }
}

/**
 * Which phones have deleted `personId`'s deleted check-ins (KV-325), from the list and the
 * outbox alone, as `deliveryOf`. One for each viewer still sent to, whether or not there is
 * anything to delete.
 *
 * `ids` are the check-ins deleted here. Counted from them and not from the deletions given,
 * so one deleted a moment ago, which no pass has seen yet, is never said to be done. One
 * never offered to the relay is not counted: it is on nobody's phone, and is taken out.
 */
export function deletedThere(
  personId: string,
  ids: readonly string[],
  list: readonly ApprovedViewer[] | null,
  streams: readonly Stream[] | null,
  sending: SendingNow,
): DeletedThere {
  const sentTo = sentToFor(personId, list)
  const viewers = sentTo.map((v) => {
    const stream = streamFor(streams, v)
    let done = 0
    let waiting = 0
    for (const id of stream === undefined ? [] : ids) {
      const number = stream!.given.indexOf(id) + 1
      if (number === 0) continue
      const said = deletionAt(stream!, id)
      if (said !== null && said <= stream!.acknowledged) done += 1
      else if (said !== null || mayBeThere(stream!, number)) waiting += 1
    }
    return { shareId: v.shareId, name: v.name, done, waiting, stuck: sending.stuck[v.shareId] ?? null }
  })
  return { known: canTell(list, streams, sentTo), deletions: ids.length, viewers }
}
