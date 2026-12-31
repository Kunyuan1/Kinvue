import { useEffect, useMemo, useRef, useState } from 'react'
import { asRecord, type SharedRecord } from '@kinvue/core/share'
import { CHART_BOX } from '@kinvue/ui/boxes'
import { useFocusWhenShown } from '@kinvue/ui/focus'
import SectionBoundary from '@kinvue/ui/SectionBoundary'
import TrendChart from '@kinvue/ui/TrendChart'
import type { CaregiverClient, ShareListed } from '../phone'
import CheckIn from './CheckIn'
import { AskButton, LastAnswered, WhatIsWrong } from './Delivery'
import Ended from './Ended'
import type { ShareStates } from './share-states'
import { BUTTON } from './sizes'
import { useShare } from './useShare'
import {
  betweenWords,
  byDay,
  called,
  dayWords,
  deletedWords,
  FRAMING,
  noneWords,
  startWords,
} from './words'

const WHOSE = 'whose'

/** Days drawn at first, and added by each press: about a fortnight, as the chart spans. */
export const DAYS_AT_ONCE = 14

/**
 * Everything this phone holds for one person (KV-321): the dashboard's chart, then every
 * check-in by day, newest first, each with its rules in full. What is missing is said where it
 * is missing, and so is where the history starts: where sharing did, and not where their
 * check-ins did. A long one says it again at its end.
 */
export default function History({
  client,
  states,
  share,
  others,
  now,
  onOther,
  onChanged,
}: {
  client: CaregiverClient
  states: ShareStates
  share: ShareListed
  /** Everyone else this phone follows, in the order it lists them. */
  others: readonly ShareListed[]
  now: () => number
  onOther: (share: string) => void
  onChanged: () => void
}): React.JSX.Element {
  const on = useShare(client, states, share)
  const heading = useFocusWhenShown<HTMLHeadingElement>()
  const checkIns = on.held === null || on.held.ended ? null : on.held.checkIns
  const first = checkIns?.[0]
  const deleted = on.held === null || on.held.ended ? 0 : on.held.deleted.count
  return (
    <>
      <h1 id={WHOSE} ref={heading} tabIndex={-1} className="text-2xl font-semibold">
        {called(share)}
      </h1>
      <p className="mt-1 text-sm text-(--color-muted)">{FRAMING}</p>
      {others.length > 0 && (
        <nav aria-label="Others you follow" className="mt-4 flex flex-wrap gap-3">
          {others.map((other) => (
            <button key={other.id} type="button" onClick={() => onOther(other.id)} className={BUTTON}>
              Go to {called(other)}
            </button>
          ))}
        </nav>
      )}

      {on.ended ? (
        <div className="mt-6">
          <Ended client={client} heading={`${WHOSE}-ended`} id={share.id} name={share.name} left={on.left} onChanged={onChanged} />
        </div>
      ) : (
        <>
          <WhatIsWrong on={on} now={now} about={WHOSE}>
            {checkIns !== null && first === undefined && <p>{noneWords(deleted)}</p>}
          </WhatIsWrong>
          {checkIns !== null && first !== undefined && (
            <>
              <div className="mt-6">
                <SectionBoundary
                  fallback="The trend could not be drawn. The check-ins themselves are listed below."
                  className={CHART_BOX}
                  resetKey={checkIns}
                >
                  <Chart checkIns={checkIns} share={share.id} />
                </SectionBoundary>
              </div>
              <p>{startWords(first, now())}</p>
              {deleted > 0 && <p className="mt-3">{deletedWords(deleted)}</p>}
              <Days checkIns={checkIns} now={now} />
            </>
          )}
          <div className="mt-8">
            <AskButton on={on} about={WHOSE} />
          </div>
          <LastAnswered on={on} />
        </>
      )}
    </>
  )
}

/** All one person's, because all one share's: whatever id each came under. */
function Chart({ checkIns, share }: { checkIns: SharedRecord[]; share: string }): React.JSX.Element {
  const records = useMemo(
    () => checkIns.map((r) => ({ ...asRecord(r), personId: share })),
    [checkIns, share],
  )
  return <TrendChart records={records} personId={share} asSent compact />
}

function Days({ checkIns, now }: { checkIns: SharedRecord[]; now: () => number }): React.JSX.Element {
  const days = useMemo(() => byDay(checkIns), [checkIns])
  const [shown, setShown] = useState(DAYS_AT_ONCE)
  /** The first of the days a press added, which is where reading goes on from. */
  const added = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    if (shown > DAYS_AT_ONCE) added.current?.focus()
  }, [shown])
  const more = days.length - shown
  return (
    <>
      <ol className="mt-6 space-y-8">
        {days.slice(0, shown).map((day, i) => {
          const between = betweenWords(day, days[i + 1])
          const first = day.checkIns[0]
          return (
            <li key={first.id}>
              <h2
                ref={i === shown - DAYS_AT_ONCE ? added : undefined}
                tabIndex={-1}
                className="text-lg font-semibold"
              >
                {dayWords(first, now())}
              </h2>
              <div className="mt-3 space-y-4">
                {day.checkIns.map((record) => (
                  <CheckIn key={record.id} record={record} />
                ))}
              </div>
              {between !== null && <p className="mt-6 text-(--color-muted)">{between}</p>}
            </li>
          )
        })}
      </ol>
      {more > 0 ? (
        <button
          type="button"
          onClick={() => setShown((n) => n + DAYS_AT_ONCE)}
          className={`mt-8 ${BUTTON}`}
        >
          Show earlier check-ins
        </button>
      ) : (
        days.length > DAYS_AT_ONCE &&
        checkIns[0] !== undefined && (
          <p className="mt-8 text-(--color-muted)">{startWords(checkIns[0], now())}</p>
        )
      )}
    </>
  )
}
