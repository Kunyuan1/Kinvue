import type { SessionRecord } from '@kinvue/core/session/types'
import { shareSince } from '@kinvue/core/share'
import { checkInMessage } from '@kinvue/core/sync/message'
import { sharingWith, type ViewerStore } from './device-viewers'
import type { OutboxStatus, OutboxStore } from './outbox'

/**
 * Filling the outbox (KV-302): each viewer still sent to is given, in their stream, every
 * check-in they are missing. Its own module, free of Electron, so who is given what is
 * tested in plain node.
 *
 * - **Who is sent to: `confirmed && ending === null`**, read off the list, never by catching
 *   `sharingWith`'s refusal (KV-300). Anyone else's stream is dropped: a viewer being
 *   removed is never sent what waits in it, so it is not kept either.
 * - **What: `shareSince`, from when their history begins as the person was shown it** — kept
 *   with the viewer on approving, or their approval itself (`ApprovedViewer.from`), and
 *   never worked out again (review of #303). A viewer approved a moment ago and one whose
 *   stream has run for months are filled by one rule, and `toShared` decides every record
 *   of it (#37).
 * - **A check-in deleted here before it was ever offered to the relay is taken out**
 *   (KV-304; review of #305): one given to a stream and no longer in the person's history
 *   goes from it, and those after it are numbered again (`OutboxStore.withdraw`), before
 *   anything new is given. Asked of the history the stream's person has now, read whole: one
 *   that cannot be read takes out nothing.
 * - **One offered already is followed by its deletion** (KV-325), since the phone may hold it.
 *   Only one the person deleted (`SessionStore.deleted`), never one merely missing: a history
 *   set aside because it would not open (KV-98) must not empty a caregiver's phone, which
 *   nothing here could undo.
 * - **Never waited on, and safe to run twice.** It runs after a check-in is saved, after a
 *   restore, after check-ins are deleted, after the list of who has access changes and
 *   when the app starts. The stream
 *   keeps which check-ins it was given, so a pass that finds nothing new writes nothing; a
 *   pass that fails leaves the outbox as it was, and the next one gives what this did not.
 *   A check-in's own reply never waits for it: the person in front of the camera is not
 *   kept waiting for a caregiver (#41).
 */

export interface FillSteps {
  viewers: Pick<ViewerStore, 'load' | 'list'>
  outbox: OutboxStore
  /** One person's check-ins, as the history hands them over. */
  sessions(personId: string): Promise<SessionRecord[]>
  /** The ids of that person's check-ins deleted here. */
  deleted(personId: string): Promise<string[]>
  /** A viewer's stream that could not be filled, or a pass that could not run: said, not thrown. */
  failed(err: unknown): void
}

/**
 * What one pass did: how many check-ins it gave, how many it took out before they were
 * offered, and how many deletions it gave; or why it did none of them.
 */
export type Filled =
  | { given: number; withdrawn: number; deleted: number }
  | { skipped: 'list' | Exclude<OutboxStatus, 'ready'> }

/**
 * One pass. Throws only when the streams of viewers no longer sent to could not be
 * dropped; a viewer whose stream could not be filled is told to `failed`, and the rest are
 * still filled.
 *
 * While the relay says sharing has `ended` (review of #343), no check-in is given: it would wait
 * for a relay that takes nothing. Deleted ones are still taken out, and still said to phones,
 * since that is the relay's word alone and may stop being so.
 */
export async function fillOnce(steps: FillSteps, ended = false): Promise<Filled> {
  await steps.viewers.load()
  // Not told who has access: nothing is given, and nothing dropped.
  const list = steps.viewers.list()
  if (list === null) return { skipped: 'list' }
  const standing = await steps.outbox.load()
  if (standing !== 'ready') return { skipped: standing }
  const sentTo = list.filter((v) => v.confirmed && v.ending === null)
  await steps.outbox.keepOnly(sentTo.map((v) => v.shareId))
  let given = 0
  let withdrawn = 0
  let deleted = 0
  const streams = steps.outbox.streams() ?? []
  for (const v of sentTo) {
    try {
      const records = await steps.sessions(v.personId)
      // Taken out first, so nothing deleted is waiting when a post goes out after this pass.
      const stream = streams.find((s) => s.shareId === v.shareId)
      if (stream !== undefined) {
        const here = new Set(records.map((r) => r.id))
        const waiting = stream.entries.map((e) => stream.given[e.stream - 1])
        const gone = waiting.filter((id): id is string => id !== undefined && !here.has(id))
        if (gone.length > 0) withdrawn += await steps.outbox.withdraw(v.shareId, gone)
        // What is left of them was offered, so the phone is told. Never of one that is here:
        // the history is read first, so one deleted between the two reads is told next pass,
        // once it has had its chance to be taken out unsent.
        const told = (await steps.deleted(v.personId)).filter((id) => !here.has(id))
        deleted += await steps.outbox.followDeleted(v.shareId, told)
      }
      if (ended) continue
      const from = v.from ?? v.approvedAt
      const items = shareSince(records, v.personId, sharingWith(v), from).map((r) => ({
        id: r.id,
        message: checkInMessage(r),
      }))
      const made = await steps.outbox.give({ shareId: v.shareId, key: v.viewer.key }, items)
      given += made.given
      // Said once: a check-in left out is kept as left out, and not tried again.
      if (made.skipped.length > 0) {
        steps.failed(
          new Error(
            `${String(made.skipped.length)} check-in(s) were too long to seal and send, and were ` +
              `left out of a viewer's stream: ${made.skipped.join(', ')}`,
          ),
        )
      }
    } catch (err) {
      steps.failed(err)
    }
  }
  return { given, withdrawn, deleted }
}

/**
 * Passes one at a time, and never one too few: a fill asked for while a pass runs gets a
 * pass that starts after it — the running one may have read the history before the
 * check-in that asked was saved — and every fill asked for meanwhile shares that one, which
 * gives if any of them would (`fillOnce`'s `ended`). The promise is of that pass, and never
 * rejects.
 */
export function createOutboxFiller(steps: FillSteps): { fill(ended?: boolean): Promise<void> } {
  let tail: Promise<void> = Promise.resolve()
  let waiting: Promise<void> | null = null
  let gives = false
  const pass = async (): Promise<void> => {
    waiting = null
    const ended = !gives
    gives = false
    try {
      await fillOnce(steps, ended)
    } catch (err) {
      steps.failed(err)
    }
  }
  return {
    fill(ended = false) {
      gives ||= !ended
      if (waiting !== null) return waiting
      const next = tail.then(pass)
      waiting = next
      tail = next
      return next
    },
  }
}

/**
 * `store`, telling `changed` after each change that decides who is sent to: a viewer
 * confirmed, being removed, or taken off the list, alone or with everyone, or the list itself
 * set aside or put back (KV-357). Sharing (`sharing.ts`) makes those changes on the screen's
 * calls and while settling against the relay, so the outbox hears of each wherever it was made,
 * not only from the handlers that happen to make it.
 */
export function tellingOnChange(store: ViewerStore, changed: () => void): ViewerStore {
  const then =
    <A extends unknown[], R>(change: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      const made = await change(...args)
      changed()
      return made
    }
  return {
    ...store,
    confirm: then(store.confirm),
    end: then(store.end),
    forget: then(store.forget),
    clear: then(store.clear),
    setAside: then(store.setAside),
    putBack: then(store.putBack),
  }
}
