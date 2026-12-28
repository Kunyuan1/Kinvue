import { useEffect, useState } from 'react'
import type { SessionRecord } from '@kinvue/core/session/types'
import { chosenFor, type Removal } from '@kinvue/core/session/lifecycle'
import { DEMO_PERSON_ID } from '@kinvue/core/seed/persona'
import { deletedThereToo } from '../../shared/sharing'
import ConfirmDeletion from './ConfirmDeletion'

/** A moment on this device, for the confirm screen: "3 October, 23:40". */
const moment = (instant: string): string =>
  new Date(instant).toLocaleString(undefined, {
    day: 'numeric',
    month: 'long',
    hour: 'numeric',
    minute: '2-digit',
  })

/** Said when this computer cannot tell who is sent these check-ins just now. */
const UNKNOWN =
  'This computer cannot tell just now whose phones these are on. A phone that was sent any of ' +
  'them keeps it until this computer can tell it.'

/**
 * Whose a history is, as the history panel's heading, its delete-everything
 * button and this step's heading say it: one person's since KV-18, never the
 * household's. The demo's are its days, as its own heading says, not a
 * person's, whatever name is passed; someone not yet named is "this person",
 * as the dashboard calls them (KV-209).
 */
export const whoseHistory = (
  personId: string,
  name: string | null,
): { heading: string; all: string } => {
  if (personId === DEMO_PERSON_ID) return { heading: 'The demo’s days', all: 'all the demo’s days' }
  return name === null
    ? { heading: 'This person’s history', all: 'all of this person’s check-ins' }
    : { heading: `${name}’s history`, all: `all of ${name}’s check-ins` }
}

/**
 * The step before a deletion (KV-21): what will go, and what deleting means,
 * said before anything goes — ARCHITECTURE.md, "Exporting, deleting, and how
 * long a history is kept".
 *
 * It names how many check-ins and when the last of them was taken; says it
 * cannot be undone, not even by restoring an export, so the export it offers
 * is a copy to keep and not an undo; and says older cards compared against
 * these days may note they would read differently now, so a line appearing on
 * a settled card has been explained before it appears. Deleting everything also
 * says what is kept of it, and why that cannot go. Where someone is sent these check-ins, it
 * says their phone deletes them too, and until when it does not (KV-325).
 *
 * The buttons, the export and the focus are `ConfirmDeletion`'s, shared with
 * deleting a person.
 */
export default function ConfirmRemoval({
  sessions,
  personId,
  name,
  which,
  onExport,
  onDone,
  onCancel,
  onFailure,
}: {
  sessions: readonly SessionRecord[]
  personId: string
  /** The person shown's name; null when they have not been named yet. */
  name: string | null
  which: Removal
  /** Makes an export first, resolving to what to say, or null (`ConfirmDeletion`). */
  onExport: (passphrase?: string) => Promise<string | null>
  /**
   * Called with how many were deleted, once they are. Whatever it does next,
   * a reload most of all, it answers for itself (`ConfirmDeletion`, KV-235).
   */
  onDone: (removed: number) => void
  onCancel: () => void
  /** A step that failed: the dashboard says so the way it says any other. */
  onFailure: (e: unknown) => void
}) {
  // By what it says: the dashboard makes `which` anew each time it is drawn.
  const asked = JSON.stringify(which)
  const [answer, setAnswer] = useState<{ asked: string; said: string | null } | null>(null)
  useEffect(() => {
    if (personId === DEMO_PERSON_ID) return
    let live = true
    const answered = (said: string | null): void => {
      if (live) setAnswer({ asked, said })
    }
    window.kinvue.onPhones(personId, JSON.parse(asked) as Removal).then(
      ({ known, names }) => answered(known ? deletedThereToo(names) : UNKNOWN),
      (err: unknown) => {
        console.error('Whose phones these check-ins are on could not be read.', err)
        answered(UNKNOWN)
      },
    )
    return () => {
      live = false
    }
  }, [personId, asked])
  // Undefined until it is read, and Delete waits: this is said before anything goes.
  const elsewhere = answer?.asked === asked ? answer.said : undefined
  const chosen = chosenFor(sessions, personId, which)
  const last = chosen.at(-1)
  if (last === undefined) return null
  const count = chosen.length === 1 ? 'this check-in' : `${String(chosen.length)} check-ins`
  // A demo day leaves no tombstone, so the note is promised only when a real
  // check-in is going (review of #185) — on a fresh install, none is.
  const leavesANote = chosen.some((r) => r.seeded !== true)

  return (
    <ConfirmDeletion
      heading={
        (which.kind === 'all' ? `Delete ${whoseHistory(personId, name).all}` : `Delete ${count}`) +
        (chosen.length > 1 ? `, the last taken ${moment(last.capturedAt)}?` : '?')
      }
      deleteLabel="Delete"
      ready={!leavesANote || elsewhere !== undefined}
      afterNote="An export is a copy to keep: restoring it will not bring these back."
      onDelete={() => window.kinvue.removeCheckIns(personId, which)}
      onDeleted={onDone}
      onExport={onExport}
      onCancel={onCancel}
      onFailure={onFailure}
    >
      <li>This cannot be undone, not even by restoring an export.</li>
      <li>
        Older cards compared against {chosen.length === 1 ? 'this day' : 'these days'} may
        note that they would read differently now.
      </li>
      {elsewhere != null && leavesANote && <li>{elsewhere}</li>}
      {which.kind === 'all' && leavesANote && (
        <li>
          A note of which check-ins were deleted, and when, stays on this computer, so that an
          export made earlier cannot bring them back. It holds no readings and no answers.
        </li>
      )}
      {!leavesANote && <li>These are demo days, so nothing is kept of them.</li>}
    </ConfirmDeletion>
  )
}
