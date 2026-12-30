import { agreeCard } from './card-agrees'
import type { ApprovedViewer, CardsKept, Removed, ViewerStore } from './device-viewers'
import type { Standing } from './outbox-send'
import type { RelayClient } from './relay-client'

/**
 * Telling the relay again what it has forgotten (KV-351, #45). A relay restored from an older
 * backup serves a past: it lists someone removed since, does not know someone approved since,
 * and says a phone has less than it said before (T21). This device is the authority on who has
 * access, so it says so again, from its own list, each time the outbox asks the relay where its
 * viewers stand. Free of Electron, as the outbox is.
 *
 * - **Someone removed here and listed there is ended again**, with this device's signature, so
 *   what waits for them goes and their phone deletes what it holds (KV-317). So is someone
 *   taken off the list without the relay. Only those this device removed: one it does not know
 *   at all is left alone, since it may be this device whose list is the older one.
 * - **Someone approved here and not held there is put back**, by the keys the person approved,
 *   from where the relay last said their phone had got to. No pairing: the person compared
 *   the code for these keys already, and the phone carries on. The relay refuses one whose
 *   share it has as ended.
 * - **A phone the relay says has less than before** is put forward to where it had got to: it
 *   signed for that much, and what it signed for is no longer kept here to send.
 * - **And the recovery card** (KV-352, `card-agrees.ts`), before anyone is put back: the relay
 *   lets nobody in while one is in use, as one called off since the backup may be again.
 */

/** What this needs of the list of who has access. */
export type Listed = Pick<ViewerStore, 'list' | 'disagreed' | 'endedAtRelay' | 'cards'>

/** What the relay has once it was told again. */
export interface Agreed {
  /** Where each viewer stands there now. */
  standings: Standing[]
  /** Who it would not take back, or put forward: left as they were. */
  refused: ApprovedViewer[]
  /**
   * Whether something it was told may not have been done (review of #353): someone removed whom
   * it did not say it ended, or someone put back with no answer. To be asked again soon, not at
   * the next check-in: one removed can fetch until then, and their phone is told nothing.
   */
  unfinished: boolean
}

/**
 * Whether `list` still has `v` as someone sent to, or null while it cannot say: read again
 * around each ask, which takes time. Null is never taken for removed, which would end the share
 * of someone still approved.
 */
const isSentTo = (list: Listed, v: ApprovedViewer): boolean | null =>
  list.list()?.some((x) => x.shareId === v.shareId && x.confirmed && x.ending === null) ?? null

/**
 * What the relay has once it was told again what it had wrong. `sentTo` is who was sent to, and
 * `removed` whoever was taken off the list, and `cards` what was kept of the recovery cards,
 * **before** the relay was asked, so a change made while it answered is not taken for something
 * forgotten; `had` is how far the relay last said each phone had got. Throws nothing: what was not
 * done is told to `failed`.
 *
 * **It never waits for the list to be written** (review of #353): a write waits for an approval
 * in progress, dialog and all, and every check-in would wait to be sent behind it.
 */
export async function agreeing(steps: {
  client: RelayClient
  viewers: Listed
  sentTo: readonly ApprovedViewer[]
  removed: readonly Removed[]
  cards: CardsKept | null
  standings: readonly Standing[]
  had: (v: ApprovedViewer) => number
  now: number
  failed: (err: unknown) => void
}): Promise<Agreed> {
  const { client, viewers, sentTo, removed, had, failed } = steps
  let standings = [...steps.standings]
  const refused: ApprovedViewer[] = []
  const card = await agreeCard({ client, viewers, before: steps.cards, now: steps.now, failed })
  let { unfinished } = card
  /** Whether the relay had forgotten something it was known to have. */
  let { forgot } = card

  /** Asks for `key`'s share to be ended: whether the relay said that it did. */
  const end = async (key: string): Promise<boolean> => {
    try {
      const answer = await client.endViewer(key)
      if (answer?.status === 204) return true
      const said = answer === null ? 'did not answer' : `answered ${String(answer.status)}`
      failed(new Error(`Someone removed here is still at the relay, which ${said} when asked to end it.`))
    } catch (err) {
      failed(err)
    }
    unfinished = true
    return false
  }

  for (const { viewer } of steps.standings) {
    const was = removed.find((r) => r.key === viewer)
    if (was === undefined || !(await end(viewer))) continue
    // Taken off without the relay, it was only never told: nothing says it was restored.
    if (was.ended) forgot = true
    else void viewers.endedAtRelay(viewer).catch(failed)
  }

  for (const v of sentTo) {
    const { key } = v.viewer
    const at = standings.find((s) => s.viewer === key)
    const ackedThrough = had(v)
    if (at !== undefined && at.ackedThrough >= ackedThrough) continue
    // Removed while the relay was being asked, or no longer known not to be: not put back.
    if (isSentTo(viewers, v) !== true) continue
    try {
      const answer = await client.putBack(v.viewer, ackedThrough)
      // With no answer, or a failure of the relay's or a proxy's, it may have been done.
      const unknown = answer === null || answer.status >= 500
      if (isSentTo(viewers, v) === false) {
        // Removed while this was on its way: the relay may have answered the removal first, as
        // holding nobody by that key, and then taken them back.
        if (unknown || answer.status === 204) await end(key)
        continue
      }
      if (answer?.status !== 204) {
        const said = answer === null ? 'did not answer' : `answered ${String(answer.status)}`
        failed(new Error(`The relay has forgotten ${v.name}, or what they had, and ${said} when told again.`))
        refused.push(v)
        if (unknown) unfinished = true
        continue
      }
      forgot = true
      // The relay lets go of everything up to there.
      const waits = at?.highestWaiting ?? null
      const highestWaiting = waits !== null && waits > ackedThrough ? waits : null
      standings = [...standings.filter((s) => s.viewer !== key), { viewer: key, ackedThrough, highestWaiting }]
    } catch (err) {
      failed(err)
    }
  }

  // Kept for the Sharing screen, with what became of the recovery card.
  if (forgot) void viewers.disagreed.note(card).catch(failed)
  return { standings, refused, unfinished }
}
