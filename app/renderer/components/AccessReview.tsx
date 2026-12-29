import { useEffect, useRef, useState } from 'react'
import { type AccessNow, dayOf } from '../../shared/sharing'
import { FetchedBy, FetchedNote, readAccess, removedWords, UNREACHABLE, useFetched } from './access'
import { PERSON_BUTTON, PERSON_NOTE, PERSON_PRIMARY } from './person'

type Known = Extract<AccessNow, { known: true }>

/**
 * Who can see this person's check-ins, shown to them after one is saved, once every four
 * weeks, without anyone asking (KV-313, #40): KV-31's list "offered unprompted", which
 * #36's T1 rests on. Main says whether it is to be shown.
 *
 * - **Beside the check-in, never in its way.** The check-in is saved before this is asked
 *   for, nothing waits for it, it covers nothing, and it does not take the focus: it is
 *   said to a screen reader instead. Where it is not due, or cannot be told, nothing is
 *   drawn; what cannot be told is said in the sharing section, and is due still.
 * - **Worded to the person whose check-ins they are**, and sized for them (KV-20): whether
 *   to go on sharing is their own decision, made at this computer, as approving was.
 * - **Shown still while the relay says a recovery card ended sharing** (review of #343), as who
 *   could see them, until the list is cleared: its word alone stops nothing here. There is
 *   nothing to remove then, and the sharing section is where the list is cleared.
 * - **Only their own viewers**, never another person's here.
 * - **Closing it counts as shown**, since the app cannot tell who is at the computer; the
 *   sharing section keeps the day in view. Left open, it is shown again next time.
 */
export default function AccessReview({
  personId,
  name,
  changes,
  onChanged,
  onClose,
}: {
  personId: string
  name: string | null
  /** Counts up when who has access may have changed elsewhere on the page. */
  changes: number
  onChanged: () => void
  onClose: () => void
}): React.JSX.Element {
  // Null until it is due and read. Once shown it stays until it is closed, so removing the
  // last person on it does not take away the sentence that says so.
  const [access, setAccess] = useState<Known | null>(null)
  const [busy, setBusy] = useState(false)
  const [said, setSaid] = useState<string | null>(null)
  const heading = useRef<HTMLHeadingElement>(null)

  useEffect(() => {
    let live = true
    void readAccess().then((now) => {
      // One that cannot be told leaves the last list as it was, and is never an empty one.
      if (!live || !now.known) return
      const show = now.offers.some((o) => o.personId === personId && o.show)
      const theirs = { ...now, viewers: now.viewers.filter((v) => v.personId === personId) }
      setAccess((was) => (was !== null || show ? theirs : null))
    })
    return () => {
      live = false
    }
  }, [personId, changes])
  const over = access?.over === true && access.viewers.length > 0
  const asked = useFetched(over ? null : access)
  const who = over ? 'who could see your check-ins' : 'who can see your check-ins'
  const Who = `W${who.slice(1)}`

  const remove = async (shareId: string, viewer: string): Promise<void> => {
    if (busy) return
    setBusy(true)
    setSaid(null)
    try {
      setSaid(removedWords(viewer, await window.kinvue.removeViewer(shareId)))
    } catch (e) {
      console.error('Could not ask to remove someone.', e)
      setSaid(UNREACHABLE)
    } finally {
      setBusy(false)
      onChanged()
      // The button pressed may go with its row: the focus is given to the list, not lost.
      heading.current?.focus()
    }
  }

  const close = (): void => {
    // Closed either way. Not kept, it is shown again after the next check-in.
    void window.kinvue
      .accessShown(personId)
      .catch((e: unknown) => {
        console.error('That the list of who has access was shown could not be kept.', e)
      })
      .then(onChanged)
    onClose()
  }

  return (
    <>
      {/* Always here, so what arrives in it is said: this comes a moment after the dashboard. */}
      <p role="status" className="sr-only">
        {access !== null && `${Who} is shown here, before the check-ins.`}
      </p>
      {access !== null && (
        <section
          aria-labelledby="access-review-heading"
          className="mb-6 rounded-xl border-2 border-(--color-control) p-6 text-lg"
        >
          <h2
            id="access-review-heading"
            ref={heading}
            tabIndex={-1}
            className="text-xl font-semibold"
          >
            {name === null ? Who : `${name}, ${who}`}
          </h2>
          <p className={`mt-2 ${PERSON_NOTE}`}>
            {access.viewers.length === 0
              ? 'Nobody can see new check-ins of yours now.'
              : over
                ? 'The relay says a recovery card was used and sharing has ended, so nothing new ' +
                  'is sent to the people here. This list is cleared under Sharing check-ins, ' +
                  'further down this page.'
                : 'You said yes to sharing your check-ins with the people here. You can stop at any ' +
                  'time. Nothing changes unless you remove someone.'}
          </p>
          <ul className="mt-4 space-y-4">
            {access.viewers.map((v) => (
              <li key={v.shareId} className="space-y-2">
                <p>
                  {over
                    ? `${v.name}, from ${dayOf({ capturedAt: v.approvedAt })}.`
                    : v.ending
                    ? `${v.name} is being removed. Nothing is sent to them; the relay has not ` +
                      'ended their share yet.'
                    : `${v.name}, since ${dayOf({ capturedAt: v.approvedAt })}, ` +
                      `${v.painNote ? 'with' : 'without'} your pain note.`}
                </p>
                {!over && (
                  <>
                    {/* Pressed to open, so as tall as any control on this path (KV-20). */}
                    <FetchedBy
                      name={v.name}
                      shareId={v.shareId}
                      fetched={asked.fetched}
                      opener="min-h-12 py-2"
                    />
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void remove(v.shareId, v.name)}
                      className={PERSON_BUTTON}
                    >
                      {v.ending ? `Finish removing ${v.name}` : `Remove ${v.name}…`}
                    </button>
                  </>
                )}
              </li>
            ))}
          </ul>
          <p aria-live="polite" className="mt-3 min-h-7">
            {said}
          </p>
          {access.viewers.length > 0 && !over && (
            <FetchedNote asked={asked} button={PERSON_BUTTON} />
          )}
          <p className={`mt-4 ${PERSON_NOTE}`}>
            This is shown every four weeks, after a check-in. It is always further down this page,
            under Sharing check-ins.
          </p>
          {/* Not while someone is being removed: what that came to is said here. */}
          <button
            type="button"
            disabled={busy}
            onClick={close}
            className={`mt-4 ${PERSON_PRIMARY}`}
          >
            Close this list
          </button>
        </section>
      )}
    </>
  )
}
