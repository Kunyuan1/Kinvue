import type { ApprovedViewer, ViewerStore } from './device-viewers'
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
 */

/** What this needs of the list of who has access. */
export type Listed = Pick<ViewerStore, 'list' | 'disagreed'>

/** Whether `list` still has `v` as someone sent to: read again around each ask, which takes time. */
const isSentTo = (list: Listed, v: ApprovedViewer): boolean =>
  list.list()?.some((x) => x.shareId === v.shareId && x.confirmed && x.ending === null) ?? false

/**
 * `standings` as the relay has them once it was told again what it had wrong. `sentTo` is who
 * was sent to, and `removed` the keys taken off the list, **before** the relay was asked, so a
 * change made while it answered is not taken for something forgotten; `had` is how far the relay last said each phone had got. One the relay will not
 * take back is left as it was, for the pass to say. Throws nothing: each is told to `failed`.
 */
export async function agreeing(steps: {
  client: RelayClient
  viewers: Listed
  sentTo: readonly ApprovedViewer[]
  removed: readonly string[]
  standings: readonly Standing[]
  had: (v: ApprovedViewer) => number
  failed: (err: unknown) => void
}): Promise<Standing[]> {
  const { client, viewers, sentTo, removed, had, failed } = steps
  let standings = [...steps.standings]
  let told = false

  for (const { viewer } of steps.standings) {
    if (!removed.includes(viewer)) continue
    try {
      const answer = await client.endViewer(viewer)
      if (answer?.status === 204) told = true
      else failed(new Error('Someone removed here is still listed at the relay, which did not end it.'))
    } catch (err) {
      failed(err)
    }
  }

  for (const v of sentTo) {
    const { key } = v.viewer
    const at = standings.find((s) => s.viewer === key)
    const ackedThrough = had(v)
    if (at !== undefined && at.ackedThrough >= ackedThrough) continue
    // Removed while the relay was being asked: not put back.
    if (!isSentTo(viewers, v)) continue
    try {
      const answer = await client.putBack(v.viewer, ackedThrough)
      if (answer?.status !== 204) continue
      // Removed while this was on its way: the relay may have answered the removal first, as
      // holding nobody by that key, and then taken them back.
      if (!isSentTo(viewers, v)) {
        await client.endViewer(key)
        continue
      }
      told = true
      const now = { viewer: key, ackedThrough, highestWaiting: at?.highestWaiting ?? null }
      standings = [...standings.filter((s) => s.viewer !== key), now]
    } catch (err) {
      failed(err)
    }
  }

  if (told) {
    // Kept for the Sharing screen: what else such a relay has forgotten, a recovery card, this
    // cannot put right.
    await viewers.disagreed.note().catch(failed)
  }
  return standings
}
