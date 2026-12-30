import { useCallback, useEffect, useRef, useState } from 'react'
import { PERSON_BUTTON } from './person'
import {
  type AccessNow,
  FETCHED_CUT,
  FETCHED_MEANS,
  fetchedDays,
  fetchedLine,
  fetchedNotAsked,
  type FetchedNow,
  fetchedTitle,
  NOTE_ASKING,
  noteLine,
  type NoteReaders,
  type RemoveResult,
} from '../../shared/sharing'

/**
 * Who has access, as both places that show it need it: the sharing section (KV-298) and
 * the list the person is shown after a check-in (KV-313).
 */

/** What a call to the main process that threw comes to: it never reached a decision. */
export const UNREACHABLE = 'Sharing could not be reached just now. Nothing has changed.'

/** Who has access, when asking threw: never shown as nobody (KV-286). */
const ACCESS_UNREAD: AccessNow = {
  known: false,
  words: 'Who has access could not be asked just now. Nothing has changed.',
}

/** Who has access, as main says; that it could not be asked, if the call threw. */
export const readAccess = (): Promise<AccessNow> =>
  window.kinvue.sharingAccess().catch((e: unknown) => {
    console.error('Could not ask who has access.', e)
    return ACCESS_UNREAD
  })

/**
 * Who will be able to read this person's pain note, in words (KV-355). Asked as the questions
 * open, so it is known by the one with the note. What was said is kept while it is asked again,
 * but only for the same person: another's readers are never shown as theirs (review of #356).
 */
export function useNoteLine(personId: string | null, changes: number): string {
  const [said, setSaid] = useState<{ of: string | null; line: string } | null>(null)
  useEffect(() => {
    let live = true
    const say = (readers: NoteReaders): void => {
      if (live) setSaid({ of: personId, line: noteLine(readers) })
    }
    if (personId === null) say({ known: false })
    else {
      window.kinvue.noteReaders(personId).then(say, (e: unknown) => {
        console.error('Could not ask who will be able to read the pain note.', e)
        say({ known: false })
      })
    }
    return () => {
      live = false
    }
  }, [personId, changes])
  return said !== null && said.of === personId ? said.line : NOTE_ASKING
}

/** When each phone fetched check-ins, when asking threw: never shown as nobody fetching. */
const FETCHED_UNREAD: FetchedNow = {
  known: false,
  words: 'When each phone last fetched check-ins could not be asked just now.',
}

/** What a removal came to, said under the list (KV-300). */
export const removedWords = (name: string, result: RemoveResult): string =>
  !result.ok
    ? result.words
    : result.ended
      ? `${name} no longer has access.`
      : // "Has not ended", not "has not answered": it may have answered with a refusal
        // (review of #301).
        `Nothing more will be sent to ${name}. The relay has not ended their share yet, so ` +
        `${name} is listed as being removed until it does; this computer asks it again each ` +
        'time sharing is opened.'

/** When each phone fetched check-ins, and whether it is being asked now. */
export interface AskedFetched {
  fetched: FetchedNow | null
  asking: boolean
  askAgain: () => void
}

/**
 * When the phone of each viewer in `access` fetched check-ins (KV-311), asked of the relay
 * apart from the list, so neither the list nor its Remove buttons wait for it.
 */
export function useFetched(access: AccessNow | null): AskedFetched {
  const listed = access?.known === true ? access.viewers.map((v) => v.shareId).join(' ') : ''
  // Null until it is first answered. Kept while it is asked again, so a list of times being
  // read is not closed for as long as the relay takes (review of #312).
  const [fetched, setFetched] = useState<FetchedNow | null>(null)
  const [asking, setAsking] = useState(false)
  /** The last ask made: an answer to an earlier one, or after the list is gone, is dropped. */
  const asked = useRef(0)
  const askFetched = useCallback((): void => {
    const mine = (asked.current += 1)
    const say = (now: FetchedNow): void => {
      if (asked.current !== mine) return
      setFetched(now)
      setAsking(false)
    }
    setAsking(true)
    window.kinvue.sharingFetched().then(say, (e: unknown) => {
      console.error('Could not ask when each phone fetched check-ins.', e)
      say(FETCHED_UNREAD)
    })
  }, [])
  // Asked when the list is first drawn and when who is on it changes, and never for nobody.
  useEffect(() => {
    if (listed !== '') askFetched()
    return () => {
      asked.current += 1
    }
  }, [listed, askFetched])
  return { fetched, asking, askAgain: askFetched }
}

/** A time of day. */
export const clock = (at: number): string =>
  new Date(at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })

/** What the times are, or that they are not known, said once under the list; and asking again. */
export function FetchedNote({ asked }: { asked: AskedFetched }) {
  const { fetched, asking, askAgain } = asked
  return (
    <>
      <p aria-live="polite" className="mt-2 text-(--color-muted)">
        {asking || fetched === null
          ? 'Asking the relay when each phone last fetched check-ins…'
          : !fetched.known && fetched.words}
        {fetched?.known === true &&
          `${asking ? ' Until it answers, this is as' : 'As'} the relay had it at ` +
            `${clock(fetched.readAt)}. ${FETCHED_MEANS}`}
      </p>
      <button
        type="button"
        disabled={asking}
        onClick={askAgain}
        aria-label="Ask again when each phone last fetched check-ins"
        className={`mt-2 ${PERSON_BUTTON}`}
      >
        Ask again
      </button>
    </>
  )
}

/**
 * When one viewer's phone fetched check-ins, under their name: the last time, and each time
 * to open. Nothing while it is first asked or not known of anyone, which is said once under
 * the list; one the answer leaves out, listed since, is said to be not known (review of #312).
 */
export function FetchedBy({
  name,
  shareId,
  fetched,
}: {
  name: string
  shareId: string
  fetched: FetchedNow | null
}) {
  if (fetched?.known !== true) return null
  const theirs = fetched.viewers.find((f) => f.shareId === shareId)
  if (theirs === undefined) {
    return <p className="basis-full text-(--color-muted)">{fetchedNotAsked(name)}</p>
  }
  return (
    <div className="basis-full text-(--color-muted)">
      <p>{fetchedLine(name, theirs)}</p>
      {theirs.times !== null && theirs.times.length > 0 && (
        <details className="mt-1">
          {/* Pressed to open, so as tall as any control for the person (KV-20). */}
          <summary className="min-h-12 py-2">{fetchedTitle(name, theirs.times)}</summary>
          <ul className="mt-1 space-y-1 pl-4">
            {fetchedDays(theirs.times).map((day) => (
              <li key={day}>{day}</li>
            ))}
          </ul>
          {theirs.mayBeCut && <p className="mt-1 pl-4">{FETCHED_CUT}</p>}
        </details>
      )}
    </div>
  )
}
