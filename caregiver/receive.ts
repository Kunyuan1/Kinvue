import { isObject, isSealed, isStream, type Waiting as AtRelay } from '@kinvue/core/sync/protocol'
import {
  type CheckInStore,
  type Held,
  isSame,
  type Trouble,
  whoseOf,
  withoutDeleted,
} from './check-ins'
import { openEnvelope, publicKeys, sha256Hex } from './crypto'
import {
  endedBy,
  endingSoon,
  isRefusal,
  newlyVoid,
  type RelayAnswer,
  type ViewerRelay,
} from './relay-client'
import type { Cards, LiveShare } from './shares'

/**
 * One delivery (KV-315): what waits at the relay for this phone, opened, checked against
 * the check-in device's key and the envelopes already held, kept, and only then
 * acknowledged.
 *
 * - **Checked before it is kept** (T13): it opens with this phone's key, the check-in
 *   device signed it, it names this phone and the number the relay gave it, and it links to
 *   the one before. The relay is the party this is against, so its order is not taken
 *   either: envelopes are read by number.
 * - **It stops at the first one that fails**, keeps the ones before it, and says which and
 *   how. Nothing after a missing one is taken: it cannot be linked, it stays at the relay
 *   unacknowledged, and the check-in device goes on sending until it is. A gap the relay
 *   made by losing something closes by itself that way.
 * - **What the check-in device says was deleted is deleted as it is kept** (KV-325), so what
 *   is acknowledged is a phone that no longer holds it.
 * - **Kept before it is acknowledged.** The relay drops what is acknowledged and the
 *   check-in device lets it go, so an acknowledgement for something not yet kept would lose
 *   a check-in for good. One that is lost on its way is sent again next time, because the
 *   same envelopes are then handed over again.
 */

export type Received =
  /** Sharing has ended (KV-31), and what says so is signed (`endedBy`): what is held goes. */
  | { kind: 'ended' }
  /**
   * The relay says it has, without that signature (KV-317). Nothing is deleted, since whoever
   * runs a relay can say so, and it is asked again as ever: the signature may yet come.
   */
  | { kind: 'ended-unconfirmed' }
  /** No answer: the relay, or the network between. */
  | { kind: 'unreachable' }
  /** The relay does not know this phone: restored from an older backup (T21), or begun again. */
  | { kind: 'not-known' }
  /** This phone's clock and the relay's differ too much. */
  | { kind: 'clock' }
  /** Any other answer, or a mailbox that is not one. */
  | { kind: 'refused'; status: number }
  /**
   * The relay handed over what waits. `added` are new here; `trouble` is what stopped it,
   * or one before it that nothing since has put right.
   */
  | {
      kind: 'received'
      added: number
      trouble: Trouble | null
      ack: Acked
      /**
       * Every share from that computer ends then: a recovery card is in use (KV-332). Checked
       * as an ending is. Said until then even if the relay stops saying it: only the check-in
       * device can call it off (KV-336).
       */
      endsAt?: number
      /**
       * That was said here, and the check-in device has signed that it is called off (KV-336).
       * Said each time until the caregiver has been told (`toldCalledOff`).
       */
      calledOff?: true
    }

/** Whether the relay knows what this phone holds, so the check-in device can let it go. */
export type Acked =
  /** It does. */
  | 'done'
  /** Not yet: no answer came, or what is held is past what stopped the delivery. Asked again next time. */
  | 'owed'
  /** It answered, and would not take it: a gap at the relay, which waiting does not mend. */
  | 'refused'

/** What waits, as this phone uses it. When it was posted is the relay's word, and nothing here's. */
type Waiting = Pick<AtRelay, 'stream' | 'sealed'>

/** GET /v1/envelopes's answer, lowest number first, or null when it is not one, read whole. */
function mailboxOf(body: unknown): Waiting[] | null {
  if (!isObject(body) || !Array.isArray(body.envelopes)) return null
  const waiting: Waiting[] = []
  for (const w of body.envelopes as unknown[]) {
    if (!isObject(w) || !isStream(w.stream) || !isSealed(w.sealed)) return null
    waiting.push({ stream: w.stream, sealed: w.sealed })
  }
  return waiting.sort((a, b) => a.stream - b.stream)
}

/** Takes what waits, one at a time, into `held`; stops at the first that does not check. */
async function take(share: LiveShare, held: Held, waiting: Waiting[]): Promise<Held> {
  const own = await publicKeys(share.secrets)
  const envelopes = [...held.envelopes]
  let link = held.link
  const stopped = (stream: number, what: Trouble['what']): Held => ({
    envelopes,
    link,
    trouble: { stream, what },
  })
  for (const { stream, sealed } of waiting) {
    const next = envelopes.length + 1
    if (stream > next) return stopped(next, 'missing')
    const opened = await openEnvelope(share.secrets, own.receiveKey, share.device.key, sealed)
    if (typeof opened === 'string') return stopped(stream, opened)
    const { envelope, contents } = opened
    if (contents.viewer !== own.key || contents.stream !== stream) return stopped(stream, 'misplaced')
    const same = envelopes[stream - 1]
    if (same !== undefined) {
      // The bytes, never the fields: a reseal is the same signed text and signature in a
      // new box, and anything else at this number is not (T13).
      if (!(await isSame(same, envelope))) return stopped(stream, 'changed')
      continue
    }
    if (contents.previous !== link) return stopped(stream, 'misplaced')
    envelopes.push(envelope)
    link = await sha256Hex(envelope.signed)
  }
  return { envelopes, link, trouble: null }
}

/** What a mailbox, or a standing, adds to what `share` knows of the recovery cards. */
async function cardsAfter(
  answer: RelayAnswer,
  share: LiveShare,
  whose: { viewer: string; device: string },
): Promise<Cards> {
  const { countdown } = share
  const fresh = await newlyVoid(answer, { ...whose, voidCards: share.voidCards })
  const voidCards = [...share.voidCards, ...fresh]
  // One in use stands until another is, the share ends, or the caregiver is told that it was
  // called off. Another takes its place even before that: the day sharing ends now is what
  // matters, and it was not called off for good (review of #339).
  return { voidCards, countdown: (await endingSoon(answer, { ...whose, voidCards })) ?? countdown }
}

/** What there is to say of a countdown: when every share ends, or that it was called off. */
export function countdownSaid(
  { voidCards, countdown }: Cards,
  now: number,
): { endsAt?: number; calledOff?: true } {
  if (countdown === null) return {}
  if (voidCards.includes(countdown.card)) return { calledOff: true }
  // Past it with the share still going, the relay is not ending it, and nothing signed says why.
  return now < countdown.endsAt ? { endsAt: countdown.endsAt } : {}
}

export async function receiveOnce(steps: {
  share: LiveShare
  relay: ViewerRelay
  store: CheckInStore
  /** Keeps what the share now knows of the recovery cards. */
  heardOfCards: (cards: Cards) => Promise<void>
  /** This phone's clock, in milliseconds. */
  now: () => number
}): Promise<Received> {
  const { share, relay, store, heardOfCards, now } = steps
  // First, so a file that will not open stops here with nothing fetched: fetched and not
  // kept, a delivery would be in the person's list of them and nowhere on this phone. But a
  // file nobody can read is still a copy, so it goes if sharing has ended (T12), which the
  // check-in device has to have signed here as anywhere. Said and not signed, that is what
  // this comes to, so the caregiver may let the file go (review of #324): that it would not
  // open is found again by whoever reads it.
  const whose = { ...(await whoseOf(share)), voidCards: share.voidCards }
  /** Keeps what `answer` tells of the cards, before anything is said of it or taken from one. */
  const learnOfCards = async (answer: RelayAnswer): Promise<Cards> => {
    const cards = await cardsAfter(answer, share, whose)
    whose.voidCards = cards.voidCards
    const { voidCards, countdown } = share
    if (JSON.stringify(cards) !== JSON.stringify({ voidCards, countdown })) await heardOfCards(cards)
    return cards
  }
  let held: Held
  try {
    held = await store.load(whose)
  } catch (err) {
    const said = await relay.standing()
    // Told of void cards here too, since the mailbox is not asked for while the file stays shut
    // (review of #339).
    if (said !== null) await learnOfCards(said)
    const over = said === null ? null : await endedBy(said, whose, now())
    if (over !== null) return { kind: over }
    throw err
  }

  const answer = await relay.mailbox()
  if (answer === null || answer.status >= 500) return { kind: 'unreachable' }
  const over = await endedBy(answer, whose, now())
  if (over !== null) return { kind: over }
  if (isRefusal(answer, 401, 'notEnrolled')) return { kind: 'not-known' }
  if (isRefusal(answer, 401, 'clock')) return { kind: 'clock' }
  const waiting = answer.status === 200 ? mailboxOf(answer.body) : null
  if (waiting === null) return { kind: 'refused', status: answer.status }
  const ending = countdownSaid(await learnOfCards(answer), now())
  // Nothing waits, which says nothing about what stopped the last one.
  if (waiting.length === 0) {
    return { kind: 'received', added: 0, trouble: held.trouble, ack: 'done', ...ending }
  }

  // What was deleted goes before anything is kept, so what is acknowledged below is held
  // without it (KV-325).
  const taken = await withoutDeleted(await take(share, held, waiting))
  const added = taken.envelopes.length - held.envelopes.length
  // What stopped an earlier one stands until something new is taken or the envelope it names
  // checks: copies of others already held say nothing about it, and a relay that could clear
  // the record that way could hide what it had tried (review of #316).
  const before = held.trouble
  const mended = before === null || added > 0 || waiting.some((w) => w.stream === before.stream)
  const trouble = taken.trouble ?? (mended ? null : before)
  const same = trouble?.stream === before?.stream && trouble?.what === before?.what
  if (added > 0 || !same) await store.save(whose, { ...taken, trouble })

  // Up to the last one held, and never past one that failed: a changed copy of one already
  // held stays at the relay, to be seen again, rather than being cleared by saying we have it.
  const through = Math.min(taken.envelopes.length, (trouble?.stream ?? Infinity) - 1)
  const all = through === taken.envelopes.length
  if (!waiting.some((w) => w.stream <= through)) {
    return { kind: 'received', added, trouble, ack: all ? 'done' : 'owed', ...ending }
  }
  const acked = await relay.ack(through)
  // Ended as they came: what was just kept goes too, if the check-in device signed it. If
  // not it stays, and so does what stopped the delivery, which is kept with it.
  const since = acked === null ? null : await endedBy(acked, whose, now())
  if (since !== null) return { kind: since }
  const refused = acked !== null && acked.status !== 204 && acked.status < 500
  const ack = refused ? 'refused' : all && acked?.status === 204 ? 'done' : 'owed'
  return { kind: 'received', added, trouble, ack, ...ending }
}
