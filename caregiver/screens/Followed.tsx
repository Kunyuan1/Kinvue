import { useEffect, useState } from 'react'
import type { CaregiverClient, ShareListed } from '../phone'
import CheckIn from './CheckIn'
import { AskButton, LastAnswered, WhatIsWrong } from './Delivery'
import Ended from './Ended'
import NameForm from './NameForm'
import { BUTTON } from './sizes'
import { useShare } from './useShare'
import { atAGlance, latestDay, notToday, pairedWords, SOMEONE } from './words'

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
  share,
  now,
  onChanged,
  onGlance,
  onHistory,
}: {
  client: CaregiverClient
  share: ShareListed
  now: () => number
  /** The list of shares is no longer as it was. */
  onChanged: () => void
  /** What the line at the top says of them, whenever that changes. */
  onGlance: (share: string, words: string) => void
  onHistory: () => void
}): React.JSX.Element {
  const { id } = share
  const heading = headingOf(id)
  const on = useShare(client, share, now)
  const { held, ended } = on
  const [naming, setNaming] = useState(false)

  const glance = atAGlance(on, now())
  useEffect(() => onGlance(id, glance), [onGlance, id, glance])

  if (ended) return <Ended client={client} heading={heading} id={id} name={share.name} onChanged={onChanged} />

  const cards = held === null || held.ended ? null : latestDay(held.checkIns)
  const latest = cards?.[0]
  const older = latest === undefined ? null : notToday(latest, now())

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

      <WhatIsWrong on={on}>
        {older !== null && <p>{older}</p>}
        {cards?.length === 0 && (
          <p>
            No check-in has reached this phone yet. Their check-in computer sends them when it is
            on and online.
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
      <LastAnswered on={on} />
    </section>
  )
}
