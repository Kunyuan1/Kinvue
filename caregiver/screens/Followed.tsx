import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { presentAsSent } from '@kinvue/core/scoring'
import { asRecord, type SharedRecord } from '@kinvue/core/share'
import { CARD_BOX } from '@kinvue/ui/boxes'
import SectionBoundary from '@kinvue/ui/SectionBoundary'
import SessionCard from '@kinvue/ui/SessionCard'
import type { CaregiverClient, ShareListed, ShareShown } from '../phone'
import type { Received } from '../receive'
import NameForm from './NameForm'
import { BUTTON, NOTE } from './sizes'
import { answerWords, asideWords, latestDay, notToday, pairedWords, SOMEONE, storageWords, troubleWords } from './words'

/**
 * How often a shown share asks the relay for more. The check-in computer sends within
 * moments of a check-in, so this is how late one can be seen by someone watching. Asking
 * hands nothing over when nothing is new, so it leaves no time in the person's list of when
 * this phone fetched (KV-311).
 */
export const ASK_EVERY_MS = 5 * 60 * 1000

/**
 * One person's latest check-ins, on the phone of someone who looks after them (KV-318).
 *
 * What is held is shown at once and the relay asked after, so a phone with no signal still
 * shows what it has, and says so. Nothing that goes wrong takes the cards away, and nothing
 * that went wrong is left unsaid beside them (T13).
 */
export default function Followed({
  client,
  share,
  now,
  onChanged,
}: {
  client: CaregiverClient
  share: ShareListed
  now: () => number
  /** The list of shares is no longer as it was. */
  onChanged: () => void
}): React.JSX.Element {
  const { id } = share
  const heading = useId()
  const [held, setHeld] = useState<ShareShown | null>(null)
  const [answer, setAnswer] = useState<{ was: Received; at: number } | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  const [asking, setAsking] = useState(false)
  const [naming, setNaming] = useState(false)
  const ended = share.ended || held?.ended === true

  /** The one running, which another ask joins: two would end each other's "Asking…". */
  const running = useRef<Promise<void> | null>(null)
  const askOnce = useCallback(async (): Promise<void> => {
    setAsking(true)
    let problem: string | null = null
    try {
      const was = await client.receive(id)
      setAnswer({ was, at: now() })
    } catch (e) {
      console.error('Could not receive check-ins.', e)
      problem = storageWords(e)
    }
    // Read whatever became of asking: what is held is shown beside what went wrong.
    try {
      setHeld(await client.read(id))
    } catch (e) {
      console.error('Could not read what is held.', e)
      problem = storageWords(e)
    }
    setFailed(problem)
    setAsking(false)
  }, [client, id, now])
  const ask = useCallback((): Promise<void> => {
    running.current ??= askOnce().finally(() => {
      running.current = null
    })
    return running.current
  }, [askOnce])

  // Reading an ended share is what deletes check-ins an app killed as it ended left behind
  // (T12, review of #319), and tries again a removal that failed. Nothing of it is drawn.
  useEffect(() => {
    if (!ended) return
    client.read(id).catch((e: unknown) => console.error('Could not tidy an ended share.', e))
  }, [client, id, ended])

  useEffect(() => {
    if (ended) return
    let gone = false
    void client
      .read(id)
      .then((first) => {
        if (!gone) setHeld((now) => now ?? first)
      })
      // Said by `ask`, which reads it again.
      .catch(() => undefined)
    // Only while it is seen (review of #319): what a hidden app fetched at 3 in the morning
    // the person's list would show as fetched then, with nobody looking.
    const askIfSeen = (): void => {
      if (document.visibilityState === 'visible') void ask()
    }
    askIfSeen()
    const timer = setInterval(askIfSeen, ASK_EVERY_MS)
    // Back from another app: what was drawn may be hours old.
    document.addEventListener('visibilitychange', askIfSeen)
    return () => {
      gone = true
      clearInterval(timer)
      document.removeEventListener('visibilitychange', askIfSeen)
    }
  }, [client, id, ended, ask])

  const name = share.name ?? SOMEONE
  if (ended) return <Ended client={client} id={id} name={share.name} onChanged={onChanged} />

  const cards = held === null || held.ended ? null : latestDay(held.checkIns)
  const latest = cards?.[0]
  const older = latest === undefined ? null : notToday(latest, now())
  const relay = answer === null ? null : answerWords(answer.was)
  const notes =
    held === null || held.ended
      ? []
      : [...(held.trouble === null ? [] : [troubleWords(held.trouble)]), ...asideWords(held.aside)]

  return (
    <section aria-labelledby={`${heading} ${heading}-paired`}>
      <h2 id={heading} className="text-xl font-semibold">
        {name}
      </h2>
      {share.name === null && share.pairedAt !== null && (
        <p id={`${heading}-paired`} className="mt-1 text-(--color-muted)">
          {pairedWords(share.pairedAt)}
        </p>
      )}
      {share.name === null || naming ? (
        <div className="mt-3">
          <NameForm
            client={client}
            share={id}
            name={share.name}
            onNamed={() => {
              setNaming(false)
              onChanged()
            }}
          />
        </div>
      ) : null}

      {/* The phone's own storage failing, as the list says it: at once, not in its turn. */}
      {failed !== null && (
        <p role="alert" className={`mt-3 ${NOTE}`}>
          {failed}
        </p>
      )}
      {/* Always there, so what arrives in it is spoken. */}
      <div role="status" className="mt-3 space-y-3">
        {[relay, ...notes].map(
          (words) =>
            words !== null && (
              <p key={words} className={NOTE}>
                {words}
              </p>
            ),
        )}
        {older !== null && <p>{older}</p>}
        {cards?.length === 0 && (
          <p>
            No check-in has reached this phone yet. Their check-in computer sends them when it is
            on and online.
          </p>
        )}
      </div>

      <div className="mt-4 space-y-4">
        {cards?.map((record) => (
          <SectionBoundary
            key={record.id}
            fallback="This check-in could not be shown. It is still on this phone, unchanged."
            className={CARD_BOX}
            resetKey={record}
          >
            <Card record={record} />
          </SectionBoundary>
        ))}
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-3">
        <button type="button" disabled={asking} onClick={() => void ask()} className={BUTTON}>
          {asking ? 'Asking…' : 'Ask for new check-ins'}
        </button>
        {share.name !== null && !naming && (
          <button type="button" onClick={() => setNaming(true)} className={BUTTON}>
            Change the name
          </button>
        )}
      </div>
      {answer?.was.kind === 'received' && (
        <p className="mt-3 text-sm text-(--color-muted)">
          The relay last answered at{' '}
          {new Date(answer.at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}.
        </p>
      )}
    </section>
  )
}

/** Composed inside the boundary, so a record that cannot be costs its own card and no other. */
function Card({ record }: { record: SharedRecord }): React.JSX.Element {
  const session = asRecord(record)
  return <SessionCard session={session} presentation={presentAsSent(session)} />
}

/** Sharing that has ended says that, and nothing else: no date, no reason (KV-31). */
function Ended({
  client,
  id,
  name,
  onChanged,
}: {
  client: CaregiverClient
  id: string
  name: string | null
  onChanged: () => void
}): React.JSX.Element {
  const [failed, setFailed] = useState(false)
  return (
    <section className={CARD_BOX}>
      <p role="status">
        {name === null ? 'Sharing with this phone has ended.' : `${name}: sharing with this phone has ended.`}
      </p>
      <button
        type="button"
        onClick={() => {
          setFailed(false)
          client.forget(id).then(onChanged, (e: unknown) => {
            console.error('Could not take an ended share off the list.', e)
            setFailed(true)
          })
        }}
        className={`mt-4 ${BUTTON}`}
      >
        Take this off the list
      </button>
      {failed && (
        <p role="alert" className="mt-3">
          That did not work just now. Try again.
        </p>
      )}
    </section>
  )
}
