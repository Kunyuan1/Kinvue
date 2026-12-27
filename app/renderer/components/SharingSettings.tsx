import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { MAX_NAME_LENGTH, normalName } from '@kinvue/core/session/people'
import { shareSetStart } from '@kinvue/core/share'
import type { PersonShown } from '../../shared/people'
import {
  type AccessNow,
  type ApproveResult,
  dayOf,
  FETCHED_CUT,
  FETCHED_MEANS,
  fetchedDays,
  fetchedLine,
  fetchedNotAsked,
  type FetchedNow,
  fetchedTitle,
  type KeptViewer,
  type PairingCloses,
  type PairingResult,
  type PairingShown,
  type ForgetResult,
  type RemoveResult,
  type SetUpResult,
  type SharingStatus,
} from '../../shared/sharing'

const BUTTON =
  'rounded-lg border border-(--color-line) px-4 py-2' +
  ' enabled:hover:bg-(--color-raised) disabled:cursor-not-allowed disabled:opacity-50'
const FIELD = 'min-w-64 rounded-lg border border-(--color-line) bg-transparent px-2 py-1'

/** How often a pairing that is open is asked about (#40). */
export const POLL_MS = 3000

/** What a call to the main process that threw comes to: it never reached a decision. */
export const UNREACHABLE = 'Sharing could not be reached just now. Nothing has changed.'

/** Who has access, when asking threw: never shown as nobody (KV-286). */
const ACCESS_UNREAD: AccessNow = {
  known: false,
  words: 'Who has access could not be asked just now. Nothing has changed.',
}

/** Who has access, as main says; that it could not be asked, if the call threw. */
const readAccess = (): Promise<AccessNow> =>
  window.kinvue.sharingAccess().catch((e: unknown) => {
    console.error('Could not ask who has access.', e)
    return ACCESS_UNREAD
  })

/** When each phone fetched check-ins, when asking threw: never shown as nobody fetching. */
const FETCHED_UNREAD: FetchedNow = {
  known: false,
  words: 'When each phone last fetched check-ins could not be asked just now.',
}

/** What the dashboard calls someone kept from before names (KV-18). */
const whose = (person: PersonShown): string =>
  person.name === null ? "this person's" : `${person.name}'s`

/**
 * Where sharing stands, in words, for each status. Total over `SharingStatus` (as the
 * key's `LINE` is), so a status added later does not compile until it is said here.
 */
const STATUS: { [K in SharingStatus['step']]: (s: Extract<SharingStatus, { step: K }>) => string } =
  {
    'not-offered': (s) => s.words,
    'will-not-open': (s) => s.words,
    'no-relay': () =>
      "Nobody else can see check-ins from this computer. Sharing them starts with the address of your household's own relay.",
    unreachable: (s) => s.words,
    'not-enrolled': (s) =>
      `The relay at ${s.address} does not know this computer yet. Enter the one-time token from ` +
      'whoever runs it.',
    ready: (s) => `Sharing goes through your household's relay at ${s.address}.`,
  }

/** A pairing's id, as two groups of five, to read off one screen and type into another. */
export const grouped = (pairing: string): string => `${pairing.slice(0, 5)} ${pairing.slice(5)}`

/** A time of day, for when a pairing ends. */
const clock = (at: number): string =>
  new Date(at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })

/**
 * Sharing, at the foot of the dashboard (KV-298, #40): where it stands, setting it up,
 * pairing someone's phone, and who has access.
 *
 * Everything it does is asked of the main process, which keeps the keys, the relay's
 * address and the list of who has access, and which confirms keeping a relay and
 * approving a viewer in a dialog of its own that this page cannot answer (KV-296). This
 * screen only says where things stand and asks; the words it shows for a refusal are
 * main's.
 *
 * A pairing starts here, never from a phone (KV-31). Approving is the cared-for person's
 * decision, made at this computer, so that one step is worded to them, with what KV-31
 * says each approval must show on one screen.
 */
export default function SharingSettings({ people }: { people: PersonShown[] }) {
  const [status, setStatus] = useState<SharingStatus | null>(null)
  const [access, setAccess] = useState<AccessNow | null>(null)
  const [pairing, setPairing] = useState<PairingShown>({ step: 'none' })
  const [failed, setFailed] = useState(false)

  const load = useCallback(async (): Promise<void> => {
    let next: SharingStatus
    try {
      next = await window.kinvue.sharingStatus()
    } catch (e) {
      console.error('Could not ask where sharing stands.', e)
      setFailed(true)
      return
    }
    // Everything read before anything is drawn, so a pairing held in main is first drawn at
    // its own step, not at none and then moved on (review of #299). Each read is caught on
    // its own: sharing was reached, even if one of them was not.
    let nowAccess: AccessNow | null = null
    let held: PairingShown | null = null
    // Who has access is read whatever the step (KV-300; review of #301): removing needs
    // only the list, so someone can be removed while the relay cannot be reached, its
    // address is refused, or sharing is not offered here any more.
    if (next.step !== 'ready') nowAccess = await readAccess()
    if (next.step === 'ready') {
      ;[nowAccess, held] = await Promise.all([
        readAccess(),
        // A pairing held in main, from before this screen was drawn, is shown again; one
        // that could not be asked is left as it was, and main refuses to open a second.
        window.kinvue.pairing().catch((e: unknown) => {
          console.error('Could not ask about the pairing.', e)
          return null
        }),
      ])
    }
    setStatus(next)
    setFailed(false)
    setAccess(nowAccess)
    if (held !== null) setPairing(held)
  }, [])

  // A step of setting up that ends ready is read whole, as the first drawing is: who has
  // access and any pairing held come with it, whichever field got there (review of #299).
  const kept = useCallback(
    (next: SharingStatus): void => {
      if (next.step === 'ready') void load()
      else setStatus(next)
    },
    [load],
  )

  useEffect(() => {
    void load()
  }, [load])

  // Stable, as `setPairing` is, so the pairing's poll is not set up again on every drawing.
  const onAdded = useCallback(() => {
    void readAccess().then(setAccess)
  }, [])

  return (
    <section
      aria-labelledby="sharing-heading"
      className="mt-10 border-t border-(--color-line) pt-6 text-sm"
    >
      <h2 id="sharing-heading" className="text-base font-semibold">
        Sharing check-ins
      </h2>
      {failed ? (
        <>
          <p className="mt-2 text-(--color-muted)">{UNREACHABLE}</p>
          <button type="button" onClick={() => void load()} className={`mt-3 ${BUTTON}`}>
            Ask again
          </button>
        </>
      ) : status === null ? (
        <p className="mt-2 text-(--color-muted)">Asking where sharing stands&hellip;</p>
      ) : (
        <>
          <p className="mt-2 text-(--color-muted)">
            {(STATUS[status.step] as (s: SharingStatus) => string)(status)}
          </p>
          {status.step === 'not-offered' && status.why === 'not-yet' && (
            // Main's words say to try again in a minute (KV-290): the way to, here.
            <button type="button" onClick={() => void load()} className={`mt-3 ${BUTTON}`}>
              Ask again
            </button>
          )}
          {status.step === 'no-relay' && (
            <SetUpField
              label="The relay's address"
              hint="It starts with https://."
              button="Keep this relay"
              save={(typed) => window.kinvue.setRelay(typed)}
              onKept={kept}
            />
          )}
          {status.step === 'unreachable' && (
            <>
              <button type="button" onClick={() => void load()} className={`mt-3 ${BUTTON}`}>
                Ask the relay again
              </button>
              <Access access={access} people={people} onChanged={onAdded} />
              <SetUpField
                label="Or a different relay's address"
                hint="Only while nobody has access through this one."
                button="Keep this relay"
                save={(typed) => window.kinvue.setRelay(typed)}
                onKept={kept}
              />
            </>
          )}
          {status.step !== 'ready' &&
            status.step !== 'unreachable' &&
            access?.known === true &&
            access.viewers.length > 0 && (
              <Access access={access} people={people} onChanged={onAdded} />
            )}
          {status.step === 'not-enrolled' && (
            <SetUpField
              label="Enrolment token"
              hint="It is used once, to introduce this computer to the relay."
              button="Enrol this computer"
              save={(typed) => window.kinvue.enrolDevice(typed)}
              onKept={kept}
            />
          )}
          {status.step === 'ready' && (
            <>
              <Access access={access} people={people} onChanged={onAdded} />
              <Pairing
                pairing={pairing}
                address={status.address}
                people={people}
                onPairing={setPairing}
                onAdded={onAdded}
              />
            </>
          )}
        </>
      )}
    </section>
  )
}

/** A step of setting up: one field, kept by main, which says why if it is not. */
function SetUpField({
  label,
  hint,
  button,
  save,
  onKept,
}: {
  label: string
  hint: string
  button: string
  save: (typed: string) => Promise<SetUpResult>
  onKept: (status: SharingStatus) => void
}) {
  const id = useId()
  const [typed, setTyped] = useState('')
  const [busy, setBusy] = useState(false)
  const [said, setSaid] = useState<string | null>(null)

  const keep = async (): Promise<void> => {
    setBusy(true)
    setSaid(null)
    try {
      const result = await save(typed)
      if (result.ok) onKept(result.status)
      else setSaid(result.words)
    } catch (e) {
      console.error('Could not keep a step of setting up sharing.', e)
      setSaid(UNREACHABLE)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="mt-3">
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault()
          if (!busy && typed.trim() !== '') void keep()
        }}
      >
        <label htmlFor={`${id}-field`}>{label}</label>
        <input
          id={`${id}-field`}
          type="text"
          autoComplete="off"
          spellCheck={false}
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          aria-describedby={`${id}-said`}
          className={FIELD}
        />
        <button type="submit" disabled={busy || typed.trim() === ''} className={BUTTON}>
          {button}
        </button>
      </form>
      <p id={`${id}-said`} aria-live="polite" className="mt-2 min-h-5 text-(--color-muted)">
        {said ?? hint}
      </p>
    </div>
  )
}

/** What a removal came to, said under the list (KV-300). */
const removedWords = (name: string, result: RemoveResult): string =>
  !result.ok
    ? result.words
    : result.ended
      ? `${name} no longer has access.`
      : // "Has not ended", not "has not answered": it may have answered with a refusal
        // (review of #301).
        `Nothing more will be sent to ${name}. The relay has not ended their share yet, so ` +
        `${name} is listed as being removed until it does; this computer asks it again each ` +
        'time sharing is opened.'

/** What taking someone off without the relay came to (review of #301). */
const forgottenWords = (name: string, result: ForgetResult): string =>
  result.ok ? `${name} is off this list. The relay did not confirm that their share ended.` : result.words

/**
 * Who has access, or that this computer cannot tell: never an empty list in its place
 * (KV-286). With each, when their phone last fetched something, as the relay recorded it
 * (KV-311, #36's T1): asked of the relay on its own, so the list and its Remove buttons
 * never wait for it, and said as not known when it is not.
 *
 * Each viewer can be removed (KV-300, #45). Main asks the person first, in a window of its
 * own, then the relay; one the relay has not ended is listed as being removed, never as
 * gone, with a way to finish it, which asks the person nothing more, and a way to take them
 * off without the relay, asked in main's window too, for a relay gone for good (review of
 * #301).
 */
function Access({
  access,
  people,
  onChanged,
}: {
  access: AccessNow | null
  people: PersonShown[]
  /** Once a removal has come back: who has access is asked again. */
  onChanged: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [said, setSaid] = useState<string | null>(null)
  const heading = useRef<HTMLHeadingElement>(null)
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
  const listed = access?.known === true ? access.viewers.map((v) => v.shareId).join(' ') : ''
  useEffect(() => {
    if (listed !== '') askFetched()
    return () => {
      asked.current += 1
    }
  }, [listed, askFetched])
  if (access === null) return null
  if (!access.known) return <p className="mt-3 text-(--color-elevated)">{access.words}</p>
  const named = (personId: string): string => {
    const person = people.find((p) => p.id === personId)
    return person === undefined ? "someone's" : whose(person)
  }

  /** Runs one of the list's steps, says what it came to, and reads the list again. */
  const run = async (step: () => Promise<string>): Promise<void> => {
    setBusy(true)
    setSaid(null)
    try {
      setSaid(await step())
    } catch (e) {
      console.error('Could not ask to change who has access.', e)
      setSaid(UNREACHABLE)
    } finally {
      setBusy(false)
      onChanged()
      // The button pressed may go with its row: the focus is given to the list, not lost.
      heading.current?.focus()
    }
  }

  return (
    <div className="mt-4">
      <h3 ref={heading} tabIndex={-1} className="font-semibold">
        Who has access
      </h3>
      {access.viewers.length === 0 ? (
        <p className="mt-2 text-(--color-muted)">Nobody yet.</p>
      ) : (
        <ul className="mt-2 space-y-2">
          {access.viewers.map((v) => (
            <li key={v.shareId} className="flex flex-wrap items-center gap-x-3 gap-y-1">
              {v.ending ? (
                <span>
                  {v.name}: being removed. Nothing is sent to them; the relay has not ended their
                  share yet.
                </span>
              ) : (
                <span>
                  {v.name}: {named(v.personId)} check-ins,{' '}
                  {v.painNote ? 'with the pain note' : 'without the pain note'}, since{' '}
                  {new Date(v.approvedAt).toLocaleDateString(undefined, {
                    day: 'numeric',
                    month: 'long',
                    year: 'numeric',
                  })}
                </span>
              )}
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  void run(async () => removedWords(v.name, await window.kinvue.removeViewer(v.shareId)))
                }
                // Not "Ask the relay again", which the status beside it says while the relay
                // cannot be reached: two buttons alike would be two things to tell apart (seen
                // in the built app).
                aria-label={v.ending ? `Finish removing ${v.name}` : `Remove ${v.name}…`}
                className={BUTTON}
              >
                {v.ending ? 'Finish removing' : 'Remove…'}
              </button>
              {v.ending && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    void run(async () => forgottenWords(v.name, await window.kinvue.forgetViewer(v.shareId)))
                  }
                  aria-label={`Take ${v.name} off this list without the relay…`}
                  className={BUTTON}
                >
                  Take off this list…
                </button>
              )}
              <FetchedBy name={v.name} shareId={v.shareId} fetched={fetched} />
            </li>
          ))}
        </ul>
      )}
      <p aria-live="polite" className="mt-2 min-h-5">
        {said}
      </p>
      {access.viewers.length > 0 && (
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
            onClick={askFetched}
            aria-label="Ask again when each phone last fetched check-ins"
            className={`mt-2 ${BUTTON}`}
          >
            Ask again
          </button>
          <p className="mt-2 text-(--color-muted)">
            Each new check-in is sent, through the relay, to everyone listed for that person,
            except anyone being removed. Under the latest check-in it says whether each phone has
            collected it.
          </p>
        </>
      )}
    </div>
  )
}

/**
 * When one viewer's phone fetched check-ins, under their name: the last time, and each time
 * to open. Nothing while it is first asked or not known of anyone, which is said once under
 * the list; one the answer leaves out, listed since, is said to be not known (review of #312).
 */
function FetchedBy({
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
          <summary>{fetchedTitle(name, theirs.times)}</summary>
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

/** Each step of a pairing, said. Total over `PairingShown`, as `STATUS` is. */
const STEP_HEADING: Record<PairingShown['step'], string> = {
  none: 'Add someone who can see check-ins',
  waiting: 'Waiting for their phone',
  joined: 'Their phone has joined',
  code: 'Compare the codes',
  confirmed: 'Added',
  closed: 'The pairing was closed',
}

/**
 * A pairing, from opening it to the person's decision (#40). Polled while it is open; each
 * new step moves the focus to its heading while the person is working here, and is said
 * otherwise, so a screen reader hears where things stand either way.
 */
function Pairing({
  pairing,
  address,
  people,
  onPairing,
  onAdded,
}: {
  pairing: PairingShown
  address: string
  people: PersonShown[]
  onPairing: (next: PairingShown) => void
  /** Once a viewer has been kept: who has access is asked again. */
  onAdded: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [said, setSaid] = useState<string | null>(null)
  // The poll's own line: what its last answer said, cleared by the next that moves on
  // fine, so an old refusal does not follow the pairing to its next step (review of #299).
  const [polled, setPolled] = useState<string | null>(null)
  const [added, setAdded] = useState<string | null>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const first = useRef(true)
  // Whether the person is working in this box: the focus was last in it. A step moves the
  // focus to its heading only then; otherwise the step is said, and the focus left where it
  // is, so a step a poll brings never takes it from someone typing elsewhere on the
  // dashboard (review of #299).
  const inside = useRef(false)
  const [spoken, setSpoken] = useState<string | null>(null)

  // Focus follows the step, not the first drawing of the dashboard, which would pull it
  // down here from the top. Not `useFocusWhenShown`, which focuses on that first drawing
  // too; a layout effect like it, so focus moves in the commit that draws the step
  // (review of #196).
  useLayoutEffect(() => {
    if (first.current) {
      first.current = false
      return
    }
    if (inside.current) heading.current?.focus()
    else setSpoken(STEP_HEADING[pairing.step])
  }, [pairing.step])

  // A viewer kept on the code step is remembered as main kept them, however the step came
  // (a held pairing drawn again included), so the step that confirms them names them as
  // kept (review of #299). Set while drawing, as React has props-derived state set.
  const keptName = pairing.step === 'code' && pairing.kept !== null ? pairing.kept.name : null
  if (keptName !== null && keptName !== added) setAdded(keptName)

  // Every new step a call or a poll brings: who has access is asked again once a viewer is
  // confirmed, whichever brought it.
  const moved = useCallback(
    (next: PairingShown): void => {
      onPairing(next)
      if (next.step === 'confirmed') onAdded()
    },
    [onPairing, onAdded],
  )

  const call = useCallback(
    async (ask: () => Promise<PairingResult>): Promise<void> => {
      setBusy(true)
      setSaid(null)
      try {
        const result = await ask()
        if (result.ok) moved(result.pairing)
        else setSaid(result.words)
      } catch (e) {
        console.error('Could not ask about the pairing.', e)
        setSaid(UNREACHABLE)
      } finally {
        setBusy(false)
      }
    },
    [moved],
  )

  // While the pairing is open, as main reads it (`pairingOpen`), the code included: there a
  // poll only ever closes it or finds it confirmed, and either is for the person to see
  // before they approve, as is a confirmation whose answer was lost (review of #299). The
  // step stays the code otherwise, so the form being filled in is not drawn again.
  const open = pairing.step === 'waiting' || pairing.step === 'joined' || pairing.step === 'code'
  useEffect(() => {
    if (!open) return
    const timer = setInterval(() => {
      window.kinvue.pollPairing().then(
        (result) => {
          if (result.ok) {
            setPolled(null)
            moved(result.pairing)
          } else setPolled(result.words)
        },
        (e: unknown) => {
          console.error('Could not ask about the pairing.', e)
          setPolled(UNREACHABLE)
        },
      )
    }, POLL_MS)
    return () => {
      clearInterval(timer)
      setPolled(null)
    }
  }, [open, moved])

  const close = (reason: PairingCloses): void => void call(() => window.kinvue.closePairing(reason))
  const person = people.length === 1 ? people[0] : undefined

  const body = ((): React.ReactNode => {
    switch (pairing.step) {
      case 'none':
      case 'confirmed':
      case 'closed':
        return (
          <>
            {pairing.step === 'closed' && <p className="mt-2">{pairing.words}</p>}
            {pairing.step === 'confirmed' && added !== null && person !== undefined && (
              <p className="mt-2">
                {added} can now see {whose(person)} check-ins, once this computer sends them.
              </p>
            )}
            {person === undefined ? (
              <p className="mt-2 text-(--color-muted)">
                Add the person whose check-ins these are first, under People on this computer.
              </p>
            ) : (
              <>
                <p className="mt-2 text-(--color-muted)">
                  Pairing starts here, at this computer: their phone cannot add itself. Have their
                  phone to hand; you will be shown what to enter on it.
                </p>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void call(() => window.kinvue.openPairing())}
                  className={`mt-3 ${BUTTON}`}
                >
                  {pairing.step === 'none' ? 'Pair a phone…' : 'Pair another phone…'}
                </button>
              </>
            )}
          </>
        )
      case 'waiting':
      case 'joined':
        return (
          <>
            {pairing.step === 'waiting' ? (
              <>
                <p className="mt-2">On their phone, in Kinvue, enter:</p>
                <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
                  <dt className="text-(--color-muted)">Relay</dt>
                  <dd className="font-mono">{address}</dd>
                  <dt className="text-(--color-muted)">Pairing</dt>
                  <dd className="font-mono text-lg tracking-widest">{grouped(pairing.pairing)}</dd>
                </dl>
              </>
            ) : (
              <p className="mt-2">Waiting for the code to appear on both screens&hellip;</p>
            )}
            <p className="mt-2 text-(--color-muted)">
              This pairing ends at {clock(pairing.expiresAt)} if it is not finished.
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => close('cancelled')}
                className={BUTTON}
              >
                Cancel
              </button>
              {pairing.step === 'joined' && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => close('other-code')}
                  className={BUTTON}
                >
                  Their phone shows a code, and this computer does not
                </button>
              )}
            </div>
          </>
        )
      case 'code':
        return person === undefined ? (
          <p className="mt-2 text-(--color-muted)">
            Nobody here to share check-ins for. Cancel this pairing, and add the person first.
          </p>
        ) : (
          <Approval
            code={pairing.code}
            kept={pairing.kept}
            expiresAt={pairing.expiresAt}
            person={person}
            busy={busy}
            onClose={close}
            onApprove={async (name, painNote) => {
              setBusy(true)
              setSaid(null)
              try {
                const result: ApproveResult = await window.kinvue.approvePairing({
                  personId: person.id,
                  name,
                  painNote,
                })
                if (result.ok) {
                  // Named as main kept them, never from the field (review of #299).
                  setAdded(result.kept.name)
                  moved(result.pairing)
                  return null
                }
                // A problem with the name is the name field's to say. Keys already held are
                // not, as no name puts them right: the pairing's, as is anything else, and a
                // pairing may have closed (KV-296; review of #299).
                if (result.problem === 'keys-held') {
                  setSaid(result.words)
                  return null
                }
                if (result.problem !== null) return result.words
                // Shown as main now holds the pairing: a closed one says its own words
                // in the step, so they are not said a second time beneath it.
                const now = await window.kinvue.pairing()
                moved(now)
                if (now.step !== 'closed') setSaid(result.words)
                return null
              } catch (e) {
                console.error('Could not approve the pairing.', e)
                setSaid(UNREACHABLE)
                return null
              } finally {
                setBusy(false)
              }
            }}
          />
        )
    }
  })()

  return (
    <div
      className="mt-6 rounded-lg border border-(--color-line) p-4"
      onFocus={() => {
        inside.current = true
      }}
      onBlur={(e) => {
        // Left for somewhere else on the page. A control that went with its step takes the
        // focus nowhere (`relatedTarget` null), which is still working here.
        const to = e.relatedTarget
        if (to !== null && !e.currentTarget.contains(to)) inside.current = false
      }}
    >
      <p aria-live="polite" className="sr-only">
        {spoken}
      </p>
      <h3 ref={heading} tabIndex={-1} className="font-semibold">
        {STEP_HEADING[pairing.step]}
      </h3>
      {body}
      <p aria-live="polite" className="mt-2 min-h-5 text-(--color-muted)">
        {said ?? polled}
      </p>
    </div>
  )
}

/**
 * The person's decision, on one screen (KV-31): who will see whose check-ins, what they
 * will see, whether the pain note is shared (off unless chosen, T11), and the date their
 * history reaches back to. Then the codes compared. Worded to the person, whose decision
 * it is; main asks once more before anything is kept (KV-296).
 */
function Approval({
  code,
  kept,
  expiresAt,
  person,
  busy,
  onClose,
  onApprove,
}: {
  code: string
  /** The viewer main has kept for this pairing, if yes has been said: shown, not editable. */
  kept: KeptViewer | null
  /** When the pairing ends: said here too, where the person spends longest. */
  expiresAt: number
  person: PersonShown
  busy: boolean
  onClose: (reason: PairingCloses) => void
  /** Resolves to what to say under the name, or null. */
  onApprove: (name: string, painNote: boolean) => Promise<string | null>
}) {
  const id = useId()
  const [name, setName] = useState('')
  const [painNote, setPainNote] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  // Undefined while it is worked out; null when nothing from before today would be sent.
  const [from, setFrom] = useState<string | null | undefined>(undefined)
  const [fromFailed, setFromFailed] = useState(false)
  const blank = normalName(name) === ''

  useEffect(() => {
    let current = true
    window.kinvue.listSessions(person.id).then(
      (records) => {
        if (!current) return
        const start = shareSetStart(records, person.id)
        setFrom(start === null ? null : dayOf(start))
      },
      (e: unknown) => {
        console.error('Could not work out where a new viewer’s history begins.', e)
        if (current) setFromFailed(true)
      },
    )
    return () => {
      current = false
    }
  }, [person.id])

  const who = person.name ?? 'this person'
  return (
    <form
      className="mt-2"
      onSubmit={(e) => {
        e.preventDefault()
        if (busy || (kept === null && blank) || from === undefined) return
        void onApprove(kept?.name ?? name, kept?.painNote ?? painNote).then(setProblem)
      }}
    >
      <p>The code on this computer:</p>
      <p className="mt-1 font-mono text-2xl tracking-widest">{code}</p>
      <p className="mt-1">Their phone should show exactly the same.</p>
      <p className="mt-3">
        This is {who}&rsquo;s decision. Approving lets the person with this phone see what this
        dashboard shows: the readings, your answers and what the app made of them.
      </p>
      <p className="mt-2" aria-live="polite">
        {fromFailed
          ? 'Where their history would begin could not be worked out just now, so they cannot be approved yet.'
          : from === undefined
            ? 'Working out where their history would begin…'
            : from === null
              ? 'Nothing from before today would be shared: they would see check-ins from now on.'
              : `Their history would begin on ${from}: the first check-in behind the usual. Nothing before it would be shared.`}
      </p>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <label htmlFor={`${id}-name`}>Their name</label>
        <input
          id={`${id}-name`}
          type="text"
          autoComplete="off"
          value={kept?.name ?? name}
          readOnly={kept !== null}
          onChange={(e) => setName(e.target.value)}
          aria-describedby={`${id}-problem`}
          className={FIELD}
        />
      </div>
      <p id={`${id}-problem`} aria-live="polite" className="mt-2 min-h-5 text-(--color-muted)">
        {problem ??
          `How they will appear on the list of who has access. Up to ${String(MAX_NAME_LENGTH)} characters.`}
      </p>
      <div className="mt-2 flex items-start gap-2">
        <input
          id={`${id}-pain`}
          type="checkbox"
          checked={kept?.painNote ?? painNote}
          disabled={kept !== null}
          onChange={(e) => setPainNote(e.target.checked)}
          aria-describedby={`${id}-pain-said`}
          className="mt-1"
        />
        <div>
          <label htmlFor={`${id}-pain`}>Share the pain note with them</label>
          <p id={`${id}-pain-said`} className="text-(--color-muted)">
            Off unless you choose it. The note is in your own words.
          </p>
        </div>
      </div>
      {kept === null ? (
        <p className="mt-3 text-(--color-muted)">
          Kinvue asks once more, in a window of its own, before anything is kept.
        </p>
      ) : (
        // Kept, and the relay has not answered the confirmation: what is sent again is
        // this, whatever was typed, so the fields show it and cannot change (review of #299).
        <p className="mt-3">
          {kept.name} is kept, {kept.painNote ? 'with' : 'without'} the pain note. The relay has
          not answered yet. Confirm again to finish, or cancel and nobody is added.
        </p>
      )}
      <p className="mt-2 text-(--color-muted)">
        This pairing ends at {clock(expiresAt)} if it is not finished.
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <button
          type="submit"
          disabled={busy || (kept === null && blank) || from === undefined || fromFailed}
          className={BUTTON}
        >
          {kept === null ? <>The codes match: let them see check-ins&hellip;</> : 'Confirm again'}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => onClose('codes-differ')}
          className={BUTTON}
        >
          The codes differ
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => onClose('cancelled')}
          className={BUTTON}
        >
          Cancel
        </button>
      </div>
    </form>
  )
}
