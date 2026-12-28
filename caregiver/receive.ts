import { isObject, isSealed, isStream, type Waiting } from '@kinvue/core/sync/protocol'
import type { CheckInStore, Held, Trouble } from './check-ins'
import { openEnvelope, publicKeys, sha256Hex } from './crypto'
import { isRefusal, saysEnded, type ViewerRelay } from './relay-client'
import type { LiveShare } from './shares'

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
 * - **Kept before it is acknowledged.** The relay drops what is acknowledged and the
 *   check-in device lets it go, so an acknowledgement for something not yet kept would lose
 *   a check-in for good. One that is lost on its way is sent again next time, because the
 *   same envelopes are then handed over again.
 */

export type Received =
  /** Sharing has ended (KV-31). Whoever asked deletes what is held. */
  | { kind: 'ended' }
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
   * or stopped the last one that brought anything; `acknowledged` is false when the relay
   * still has to be told what is held.
   */
  | { kind: 'received'; added: number; trouble: Trouble | null; acknowledged: boolean }

/** GET /v1/envelopes's answer, lowest number first, or null when it is not one, read whole. */
function mailboxOf(body: unknown): Waiting[] | null {
  if (!isObject(body) || !Array.isArray(body.envelopes)) return null
  const waiting: Waiting[] = []
  for (const w of body.envelopes as unknown[]) {
    if (!isObject(w) || !isStream(w.stream) || !isSealed(w.sealed)) return null
    waiting.push({ stream: w.stream, sealed: w.sealed, postedAt: Number(w.postedAt) })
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
      if (same.signed !== envelope.signed || same.signature !== envelope.signature) {
        return stopped(stream, 'changed')
      }
      continue
    }
    if (contents.previous !== link) return stopped(stream, 'misplaced')
    envelopes.push(envelope)
    link = await sha256Hex(envelope.signed)
  }
  return { envelopes, link, trouble: null }
}

export async function receiveOnce(steps: {
  share: LiveShare
  relay: ViewerRelay
  store: CheckInStore
}): Promise<Received> {
  const { share, relay, store } = steps
  // First, so a file that will not open stops here with nothing fetched: fetched and not
  // kept, a delivery would be in the person's list of them and nowhere on this phone. But a
  // file nobody can read is still a copy, so it goes if sharing has ended (T12).
  const { key } = await publicKeys(share.secrets)
  let held: Held
  try {
    held = await store.load({ share: share.id, viewer: key, device: share.device.key })
  } catch (err) {
    if ((await relay.standing()) === 'ended') return { kind: 'ended' }
    throw err
  }

  const answer = await relay.mailbox()
  if (answer === null || answer.status >= 500) return { kind: 'unreachable' }
  if (saysEnded(answer)) return { kind: 'ended' }
  if (isRefusal(answer, 401, 'notEnrolled')) return { kind: 'not-known' }
  if (isRefusal(answer, 401, 'clock')) return { kind: 'clock' }
  const waiting = answer.status === 200 ? mailboxOf(answer.body) : null
  if (waiting === null) return { kind: 'refused', status: answer.status }
  // Nothing waits, which says nothing about what stopped the last one.
  if (waiting.length === 0) {
    return { kind: 'received', added: 0, trouble: held.trouble, acknowledged: true }
  }

  const now = await take(share, held, waiting)
  const added = now.envelopes.length - held.envelopes.length
  const { trouble } = now
  const same =
    trouble?.stream === held.trouble?.stream && trouble?.what === held.trouble?.what
  if (added > 0 || !same) await store.save(share.id, now)

  // Up to the last one held, and never past one that failed: a changed copy of one already
  // held stays at the relay, to be seen again, rather than being cleared by saying we have it.
  const through = Math.min(now.envelopes.length, (trouble?.stream ?? Infinity) - 1)
  const all = through === now.envelopes.length
  if (!waiting.some((w) => w.stream <= through)) {
    return { kind: 'received', added, trouble, acknowledged: all }
  }
  const acked = await relay.ack(through)
  if (acked !== null && saysEnded(acked)) return { kind: 'ended' }
  return { kind: 'received', added, trouble, acknowledged: all && acked?.status === 204 }
}
