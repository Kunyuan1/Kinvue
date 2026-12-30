import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { CARD_BOX } from '@kinvue/ui/boxes'
import SectionBoundary from '@kinvue/ui/SectionBoundary'
import type { PairingState } from '../pairing'
import type { CaregiverClient, ShareListed } from '../phone'
import type { DailyReminder } from '../reminder'
import BackButton from './BackButton'
import Followed, { headingOf } from './Followed'
import History from './History'
import Pair from './Pair'
import Reminder from './Reminder'
import { createShareStates, type ShareState, type ShareStates } from './share-states'
import { BUTTON, PRIMARY } from './sizes'
import { atAGlance, called, FRAMING, storageWords } from './words'

/**
 * The caregiver's app (KV-318, #42): everyone this phone follows, each with their latest
 * check-ins, and the way to follow someone. The shell mounts it over the client it makes
 * (#179); `dev/` stands in for the shell in a browser on this computer.
 */
export default function App({
  client,
  reminder,
  now = Date.now,
}: {
  client: CaregiverClient
  reminder: DailyReminder
  now?: () => number
}): React.JSX.Element {
  const [shares, setShares] = useState<ShareListed[] | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  /** The pairing drawn instead of the list, as it stood when it was opened. */
  const [pairing, setPairing] = useState<PairingState | null>(null)

  /** The share whose history is drawn instead of the list. */
  const [viewing, setViewing] = useState<string | null>(null)
  /** Whose history was last gone back from: where the list is returned to. */
  const [left, setLeft] = useState<string | null>(null)
  const states = useMemo(() => createShareStates(client, now), [client, now])

  const load = useCallback(async (): Promise<void> => {
    try {
      setShares(await client.shares())
      setFailed(null)
    } catch (e) {
      console.error('Could not read who this phone follows.', e)
      setFailed(storageWords(e))
    }
  }, [client])

  useEffect(() => {
    void load()
    // One under way when the app was closed is gone on with: the code is read over the
    // phone, on this phone, just when the app goes to the background.
    void client.pairing.state().then(
      (state) => {
        if (isOpen(state)) setPairing(state)
      },
      (e: unknown) => console.error('Could not read the pairing this phone had open.', e),
    )
  }, [client, load])

  // With nobody left to look at, it would go on every day, with no way to it on the screen. Read
  // first, so a phone that has yet to follow anyone changes nothing, and one that could not turn
  // it off as the last share ended does the next time it is opened. Not sooner than that: the
  // phone learns that sharing ended only while the app is open.
  const [stopped, setStopped] = useState<'off' | 'failed' | null>(null)
  /** Those whose sharing ended as they were on the screen, which the list was not read since. */
  const [ended, setEnded] = useState<ReadonlySet<string>>(new Set())
  const onEnded = useCallback((id: string) => setEnded((all) => (all.has(id) ? all : new Set(all).add(id))), [])
  const nobody = shares !== null && shares.every((s) => s.ended || ended.has(s.id))
  useEffect(() => {
    if (!nobody) return
    let over = false
    const stop = async (): Promise<void> => {
      if ((await reminder.read()).at === null) return
      const went = await reminder.off().then(
        () => 'off' as const,
        (e: unknown) => {
          console.error('Could not turn the daily reminder off.', e)
          return 'failed' as const
        },
      )
      if (!over) setStopped(went)
    }
    stop().catch((e: unknown) => console.error('Could not read the daily reminder.', e))
    return () => {
      over = true
      setStopped(null)
    }
  }, [nobody, reminder])

  /**
   * At the one this phone still has open, if it has: only one may be, and a form that is
   * refused for it has no way to stop it (review of #319).
   */
  const follow = async (): Promise<void> => {
    let state: PairingState = { step: 'none' }
    try {
      state = await client.pairing.state()
    } catch (e) {
      // The form: starting one says what is wrong, and changes nothing.
      console.error('Could not read the pairing this phone had open.', e)
    }
    setLeft(null)
    setPairing(isOpen(state) ? state : { step: 'none' })
  }

  const viewed = shares?.find((s) => s.id === viewing)

  if (pairing !== null) {
    return (
      <Pair
        client={client}
        opened={pairing}
        onDone={() => {
          setPairing(null)
          void load()
        }}
      />
    )
  }
  if (viewed !== undefined) {
    return (
      <main className="mx-auto max-w-xl px-5 py-8">
        {/* Outside the boundary: a history that cannot be drawn still has a way back. */}
        <BackButton
          onClick={() => {
            setLeft(viewed.id)
            setViewing(null)
          }}
          className="mb-6"
        >
          Back to the latest check-ins
        </BackButton>
        <SectionBoundary
          // Another person's is another screen: nothing drawn of one is left for the next.
          key={viewed.id}
          fallback="This history could not be shown. What this phone holds is unchanged."
          className={CARD_BOX}
          resetKey={viewed}
        >
          <History
            client={client}
            states={states}
            share={viewed}
            others={(shares ?? []).filter((s) => s.id !== viewed.id && !s.ended)}
            now={now}
            onOther={setViewing}
            onChanged={() => void load()}
          />
        </SectionBoundary>
      </main>
    )
  }
  return (
    <List
      client={client}
      reminder={reminder}
      nobody={nobody}
      stopped={stopped}
      states={states}
      returnTo={left}
      shares={shares}
      failed={failed}
      now={now}
      onChanged={() => void load()}
      onEnded={onEnded}
      onFollow={() => void follow()}
      onHistory={setViewing}
    />
  )
}

/** Whether a pairing is still this phone's to go on with or stop, one it cannot read included. */
const isOpen = ({ step }: PairingState): boolean =>
  step !== 'none' && step !== 'closed' && step !== 'paired'

/** Around a person's section, for when the section itself could not be drawn. */
const boxOf = (share: string): string => `box-${share}`

const goTo = (share: string): boolean => {
  const there = document.getElementById(headingOf(share)) ?? document.getElementById(boxOf(share))
  there?.focus()
  return there !== null
}

function List({
  client,
  reminder,
  nobody,
  stopped,
  states,
  returnTo,
  shares,
  failed,
  now,
  onChanged,
  onEnded,
  onFollow,
  onHistory,
}: {
  client: CaregiverClient
  reminder: DailyReminder
  /** Whether it is known that nobody is followed, and what came of turning the reminder off then. */
  nobody: boolean
  stopped: 'off' | 'failed' | null
  states: ShareStates
  /** The person this comes back from, whose section the focus goes to. */
  returnTo: string | null
  shares: ShareListed[] | null
  failed: string | null
  now: () => number
  onChanged: () => void
  onEnded: (share: string) => void
  onFollow: () => void
  onHistory: (share: string) => void
}): React.JSX.Element {
  const heading = useRef<HTMLHeadingElement>(null)
  // To the person whose history was open (review of #322), or the top. Once, as it is shown:
  // `returnTo` changes only while this is not drawn.
  useLayoutEffect(() => {
    if (returnTo === null || !goTo(returnTo)) heading.current?.focus()
  }, [returnTo])
  /** The shares whose sections could not be drawn, as they were then: a new one is tried again. */
  const [undrawn, setUndrawn] = useState<readonly ShareListed[]>([])
  const followed = (shares ?? []).filter((s) => !s.ended)
  return (
    <main className="mx-auto max-w-xl px-5 py-8">
      <header className="mb-6">
        <h1 ref={heading} tabIndex={-1} className="text-2xl font-semibold">
          Latest check-ins
        </h1>
        <p className="mt-1 text-sm text-(--color-muted)">{FRAMING}</p>
      </header>
      {failed !== null && <p role="alert">{failed}</p>}
      {shares?.length === 0 && (
        <p>
          This phone does not follow anyone yet. Someone at the check-in computer starts a
          pairing, and the person there decides what is shared.
        </p>
      )}
      {/* In the order they were paired, always: whoever needs a look first would be a ranking of
          people by how they are, and would move under a thumb (KV-321). */}
      {followed.length > 1 && (
        <nav aria-label="Everyone you follow" className="mb-10">
          <ul className="space-y-3">
            {followed.map((share) => (
              <li key={share.id}>
                <Line states={states} share={share} drawn={!undrawn.includes(share)} now={now} />
              </li>
            ))}
          </ul>
        </nav>
      )}
      <div className="space-y-10">
        {shares?.map((share) => (
          <div key={share.id} id={boxOf(share.id)} tabIndex={-1}>
            <SectionBoundary
              fallback={`${called(share)}: these check-ins could not be shown. What this phone holds is unchanged.`}
              className={CARD_BOX}
              resetKey={share}
              onFailure={() => setUndrawn((all) => [...all, share])}
            >
              <Followed
                client={client}
                states={states}
                share={share}
                now={now}
                onChanged={onChanged}
                onEnded={onEnded}
                onHistory={() => onHistory(share.id)}
              />
            </SectionBoundary>
          </div>
        ))}
      </div>
      {/* There before it says anything, so a screen reader hears it said. */}
      {nobody && (
        <p role="status" className={stopped === null ? undefined : 'mt-10'}>
          {stopped === 'off' &&
            'The daily reminder has been turned off, since this phone follows nobody now. It can ' +
              'be turned on again once it does.'}
          {stopped === 'failed' &&
            'This phone follows nobody now, and the daily reminder could not be turned off just ' +
              'now. Opening the app again tries once more.'}
        </p>
      )}
      {shares !== null && (
        <button type="button" onClick={onFollow} className={`mt-10 ${PRIMARY}`}>
          {shares.length === 0 ? 'Follow someone' : 'Follow someone else'}
        </button>
      )}
      {shares !== null && !nobody && (
        <SectionBoundary
          fallback="The daily reminder could not be shown. It is as it was."
          className={`mt-10 ${CARD_BOX}`}
          resetKey={reminder}
        >
          <Reminder reminder={reminder} />
        </SectionBoundary>
      )}
    </main>
  )
}

/** One person in the list at the top: whose, how they are today, and the way to their section. */
function Line({
  states,
  share,
  drawn,
  now,
}: {
  states: ShareStates
  share: ShareListed
  /** Whether their section is there to go to, and says what this would. */
  drawn: boolean
  now: () => number
}): React.JSX.Element {
  const state = useSyncExternalStore(states.subscribe, () => states.of(share.id))
  return (
    <button
      type="button"
      onClick={() => void goTo(share.id)}
      className={`w-full text-left ${BUTTON}`}
    >
      <span className="block font-medium">{called(share)}</span>
      <span className="block text-(--color-muted)">
        {drawn ? glanceOf(state, now()) : NOT_SHOWN}
      </span>
    </button>
  )
}

const NOT_SHOWN = 'Could not be shown'

/** Outside any boundary, so one that cannot be worked out does not take the list with it. */
function glanceOf(state: ShareState, now: number): string {
  try {
    return atAGlance(state, now)
  } catch {
    return NOT_SHOWN
  }
}
