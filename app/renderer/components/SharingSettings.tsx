import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { MAX_NAME_LENGTH, normalName } from '@kinvue/core/session/people'
import { shareSetStart } from '@kinvue/core/share'
import { knownZone } from '@kinvue/core/session/time'
import type { PersonShown } from '../../shared/people'
import type {
  AccessNow,
  ApproveResult,
  PairingCloses,
  PairingResult,
  PairingShown,
  SetUpResult,
  SharingStatus,
} from '../../shared/sharing'

const BUTTON =
  'rounded-lg border border-(--color-line) px-4 py-2' +
  ' enabled:hover:bg-(--color-raised) disabled:cursor-not-allowed disabled:opacity-50'
const FIELD = 'min-w-64 rounded-lg border border-(--color-line) bg-transparent px-2 py-1'

/** How often a pairing that is waiting for a phone is asked about (#40). */
export const POLL_MS = 3000

/** What a call to the main process that threw comes to: it never reached a decision. */
export const UNREACHABLE = 'Sharing could not be reached just now. Nothing has changed.'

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

/** A check-in's day, named in the zone it was taken in (KV-28). */
export function dayOf(at: { capturedAt: string; timeZone?: string }): string {
  const zone = knownZone(at.timeZone)
  return new Date(at.capturedAt).toLocaleDateString(undefined, {
    ...(zone === undefined ? {} : { timeZone: zone }),
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  })
}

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
    try {
      const next = await window.kinvue.sharingStatus()
      setStatus(next)
      setFailed(false)
      if (next.step === 'ready') {
        setAccess(await window.kinvue.sharingAccess())
        // A pairing held in main, from before this screen was drawn, is shown again.
        setPairing(await window.kinvue.pairing())
      }
    } catch (e) {
      console.error('Could not ask where sharing stands.', e)
      setFailed(true)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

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
              onKept={setStatus}
            />
          )}
          {status.step === 'unreachable' && (
            <>
              <button type="button" onClick={() => void load()} className={`mt-3 ${BUTTON}`}>
                Ask the relay again
              </button>
              <SetUpField
                label="Or a different relay's address"
                hint="Only while nobody has access through this one."
                button="Keep this relay"
                save={(typed) => window.kinvue.setRelay(typed)}
                onKept={setStatus}
              />
            </>
          )}
          {status.step === 'not-enrolled' && (
            <SetUpField
              label="Enrolment token"
              hint="It is used once, to introduce this computer to the relay."
              button="Enrol this computer"
              save={(typed) => window.kinvue.enrolDevice(typed)}
              onKept={(next) => {
                setStatus(next)
                if (next.step === 'ready') void load()
              }}
            />
          )}
          {status.step === 'ready' && (
            <>
              <Access access={access} people={people} />
              <Pairing
                pairing={pairing}
                address={status.address}
                people={people}
                onPairing={setPairing}
                onAdded={() => {
                  void window.kinvue.sharingAccess().then(setAccess, (e: unknown) => {
                    console.error('Could not ask who has access.', e)
                  })
                }}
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

/**
 * Who has access, or that this computer cannot tell: never an empty list in its place
 * (KV-286). Nothing is sent to anyone on it yet, and nobody can be taken off it here yet;
 * both are said, so the list is not read as more than it is.
 */
function Access({ access, people }: { access: AccessNow | null; people: PersonShown[] }) {
  if (access === null) return null
  if (!access.known) return <p className="mt-3 text-(--color-elevated)">{access.words}</p>
  const named = (personId: string): string => {
    const person = people.find((p) => p.id === personId)
    return person === undefined ? "someone's" : whose(person)
  }
  return (
    <div className="mt-4">
      <h3 className="font-semibold">Who has access</h3>
      {access.viewers.length === 0 ? (
        <p className="mt-2 text-(--color-muted)">Nobody yet.</p>
      ) : (
        <ul className="mt-2 list-disc pl-5">
          {access.viewers.map((v) => (
            <li key={v.shareId}>
              {v.name}: {named(v.personId)} check-ins,{' '}
              {v.painNote ? 'with the pain note' : 'without the pain note'}, since{' '}
              {new Date(v.approvedAt).toLocaleDateString(undefined, {
                day: 'numeric',
                month: 'long',
                year: 'numeric',
              })}
            </li>
          ))}
        </ul>
      )}
      <p className="mt-2 text-(--color-muted)">
        No check-in is sent to anyone yet: this computer does not send them yet. Taking someone off
        this list cannot be done from here yet.
      </p>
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
 * A pairing, from opening it to the person's decision (#40). Polled while it waits for a
 * phone, and only then; each new step moves the focus to its heading, so a screen reader
 * hears where things stand.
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
  const [added, setAdded] = useState<string | null>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const first = useRef(true)

  // Focus follows the step, not the first drawing of the dashboard, which would pull it
  // down here from the top. Not `useFocusWhenShown`, which focuses on that first drawing
  // too; a layout effect like it, so focus moves in the commit that draws the step
  // (review of #196).
  useLayoutEffect(() => {
    if (first.current) {
      first.current = false
      return
    }
    heading.current?.focus()
  }, [pairing.step])

  const call = useCallback(
    async (ask: () => Promise<PairingResult>): Promise<void> => {
      setBusy(true)
      setSaid(null)
      try {
        const result = await ask()
        if (result.ok) onPairing(result.pairing)
        else setSaid(result.words)
      } catch (e) {
        console.error('Could not ask about the pairing.', e)
        setSaid(UNREACHABLE)
      } finally {
        setBusy(false)
      }
    },
    [onPairing],
  )

  // While a phone is awaited, and only then.
  const waiting = pairing.step === 'waiting' || pairing.step === 'joined'
  useEffect(() => {
    if (!waiting) return
    const timer = setInterval(() => {
      window.kinvue.pollPairing().then(
        (result) => {
          if (result.ok) onPairing(result.pairing)
          else setSaid(result.words)
        },
        (e: unknown) => console.error('Could not ask about the pairing.', e),
      )
    }, POLL_MS)
    return () => clearInterval(timer)
  }, [waiting, onPairing])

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
                  setAdded(normalName(name))
                  onPairing(result.pairing)
                  if (result.pairing.step === 'confirmed') onAdded()
                  return null
                }
                // A problem with the name is the field's to say; anything else, the
                // pairing's, which may have closed (KV-296).
                if (result.problem !== null) return result.words
                // Shown as main now holds the pairing: a closed one says its own words
                // in the step, so they are not said a second time beneath it.
                const now = await window.kinvue.pairing()
                onPairing(now)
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
    <div className="mt-6 rounded-lg border border-(--color-line) p-4">
      <h3 ref={heading} tabIndex={-1} className="font-semibold">
        {STEP_HEADING[pairing.step]}
      </h3>
      {body}
      <p aria-live="polite" className="mt-2 min-h-5 text-(--color-muted)">
        {said}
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
  person,
  busy,
  onClose,
  onApprove,
}: {
  code: string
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
        if (busy || blank || from === undefined) return
        void onApprove(name, painNote).then(setProblem)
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
          value={name}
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
          checked={painNote}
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
      <p className="mt-3 text-(--color-muted)">
        Kinvue asks once more, in a window of its own, before anything is kept.
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <button
          type="submit"
          disabled={busy || blank || from === undefined || fromFailed}
          className={BUTTON}
        >
          The codes match: let them see check-ins&hellip;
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
