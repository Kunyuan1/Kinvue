import { useEffect, useState } from 'react'
import type { CaregiverClient, ShareListed } from '../phone'
import CheckIn from './CheckIn'
import { AskButton, LastAnswered, WhatIsWrong } from './Delivery'
import Ended from './Ended'
import NameForm from './NameForm'
import type { ShareStates } from './share-states'
import { BUTTON } from './sizes'
import StopFollowing from './StopFollowing'
import { useShare } from './useShare'
import { deletedWords, gapSince, gapWords, latestDay, noneWords, notToday, pairedWords, SOMEONE } from './words'

/** The heading of a followed person's section, which their line at the top goes to. */
export const headingOf = (share: string): string => `followed-${share}`

/**
 * One person's latest check-ins, on the phone of someone who looks after them (KV-318).
 *
 * What is held is shown at once and the relay asked after, so a phone with no signal still
 * shows what it has, and says so.
 */
export default function Followed({
  client,
  states,
  share,
  now,
  onChanged,
  onEnded,
  onHistory,
}: {
  client: CaregiverClient
  states: ShareStates
  share: ShareListed
  now: () => number
  /** The list of shares is no longer as it was. */
  onChanged: () => void
  /** Sharing has ended, whether it had when the list was read or does so while it is shown. */
  onEnded: (share: string) => void
  onHistory: () => void
}): React.JSX.Element {
  const { id } = share
  const heading = headingOf(id)
  const on = useShare(client, states, share)
  const { held, ended } = on
  useEffect(() => {
    if (ended) onEnded(id)
  }, [ended, id, onEnded])
  const [naming, setNaming] = useState(false)

  if (ended) {
    return (
      <Ended client={client} heading={heading} id={id} name={share.name} left={on.left} onChanged={onChanged} />
    )
  }

  const cards = held === null || held.ended ? null : latestDay(held.checkIns)
  const latest = cards?.[0]
  const deleted = held === null || held.ended ? { count: 0, latest: false } : held.deleted
  const older = latest === undefined ? null : notToday(latest, now())
  const gap = older === null ? null : gapSince(on)

  return (
    <section aria-labelledby={`${heading} ${heading}-paired`}>
      <h2 id={heading} tabIndex={-1} className="text-xl font-semibold">
        {share.name ?? SOMEONE}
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

      <WhatIsWrong on={on} now={now} about={heading}>
        {gap === null
          ? older !== null && <p>{older}</p>
          : gapWords(gap, now()).map((words) => <p key={words}>{words}</p>)}
        {/* Here only while what is drawn is not the last that came: the history says it always. */}
        {latest !== undefined && deleted.latest && <p>{deletedWords(deleted.count)}</p>}
        {cards?.length === 0 && !on.saidEnded && (
          <p>
            {noneWords(deleted.count)} Their check-in computer sends them when it is on and online.
          </p>
        )}
      </WhatIsWrong>

      <div className="mt-4 space-y-4">
        {cards?.map((record) => (
          <CheckIn key={record.id} record={record} />
        ))}
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-3">
        {latest !== undefined && (
          <button type="button" onClick={onHistory} aria-describedby={heading} className={BUTTON}>
            History and trends
          </button>
        )}
        <AskButton on={on} about={heading} />
        {share.name !== null && !naming && (
          <button
            type="button"
            onClick={() => setNaming(true)}
            aria-describedby={heading}
            className={BUTTON}
          >
            Change the name
          </button>
        )}
      </div>
      <StopFollowing
        client={client}
        share={id}
        about={heading}
        offered={on.saidEnded || on.lostSince !== null}
        lostSince={on.saidEnded ? null : on.lostSince}
        answer={on.answer?.was ?? null}
        now={now}
        onStopped={onChanged}
        onRefused={on.lookAgain}
      />
      <LastAnswered on={on} />
    </section>
  )
}
