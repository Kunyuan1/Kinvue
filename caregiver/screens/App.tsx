import { useCallback, useEffect, useState } from 'react'
import { CARD_BOX } from '@kinvue/ui/boxes'
import { useFocusWhenShown } from '@kinvue/ui/focus'
import SectionBoundary from '@kinvue/ui/SectionBoundary'
import type { PairingState } from '../pairing'
import type { CaregiverClient, ShareListed } from '../phone'
import Followed, { headingOf } from './Followed'
import History from './History'
import Pair from './Pair'
import { BUTTON, PRIMARY } from './sizes'
import { called, FRAMING, storageWords } from './words'

/**
 * The caregiver's app (KV-318, #42): everyone this phone follows, each with their latest
 * check-ins, and the way to follow someone. The shell mounts it over the client it makes
 * (#179); `dev/` stands in for the shell in a browser on this computer.
 */
export default function App({
  client,
  now = Date.now,
}: {
  client: CaregiverClient
  now?: () => number
}): React.JSX.Element {
  const [shares, setShares] = useState<ShareListed[] | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  /** The pairing drawn instead of the list, as it stood when it was opened. */
  const [pairing, setPairing] = useState<PairingState | null>(null)

  /** The share whose history is drawn instead of the list. */
  const [viewing, setViewing] = useState<string | null>(null)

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
    setPairing(isOpen(state) ? state : { step: 'none' })
  }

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
  const viewed = shares?.find((s) => s.id === viewing)
  if (viewed !== undefined) {
    return (
      <main className="mx-auto max-w-xl px-5 py-8">
        {/* Outside the boundary: a history that cannot be drawn still has a way back. */}
        <button type="button" onClick={() => setViewing(null)} className={`mb-6 ${BUTTON}`}>
          Back to the latest check-ins
        </button>
        <SectionBoundary
          // Another person's is another screen: nothing drawn of one is left for the next.
          key={viewed.id}
          fallback="This history could not be shown. What this phone holds is unchanged."
          className={CARD_BOX}
          resetKey={viewed}
        >
          <History
            client={client}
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
      shares={shares}
      failed={failed}
      now={now}
      onChanged={() => void load()}
      onFollow={() => void follow()}
      onHistory={setViewing}
    />
  )
}

/** Whether a pairing is still this phone's to go on with or stop, one it cannot read included. */
const isOpen = ({ step }: PairingState): boolean =>
  step !== 'none' && step !== 'closed' && step !== 'paired'

function List({
  client,
  shares,
  failed,
  now,
  onChanged,
  onFollow,
  onHistory,
}: {
  client: CaregiverClient
  shares: ShareListed[] | null
  failed: string | null
  now: () => number
  onChanged: () => void
  onFollow: () => void
  onHistory: (share: string) => void
}): React.JSX.Element {
  const heading = useFocusWhenShown<HTMLHeadingElement>()
  const [glances, setGlances] = useState<Readonly<Record<string, string>>>({})
  const onGlance = useCallback((share: string, words: string): void => {
    setGlances((all) => (all[share] === words ? all : { ...all, [share]: words }))
  }, [])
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
                <button
                  type="button"
                  onClick={() => document.getElementById(headingOf(share.id))?.focus()}
                  className={`w-full text-left ${BUTTON}`}
                >
                  <span className="block font-medium">{called(share)}</span>
                  <span className="block text-(--color-muted)">{glances[share.id]}</span>
                </button>
              </li>
            ))}
          </ul>
        </nav>
      )}
      <div className="space-y-10">
        {shares?.map((share) => (
          <SectionBoundary
            key={share.id}
            fallback="These check-ins could not be shown. What this phone holds is unchanged."
            className={CARD_BOX}
            resetKey={share}
          >
            <Followed
              client={client}
              share={share}
              now={now}
              onChanged={onChanged}
              onGlance={onGlance}
              onHistory={() => onHistory(share.id)}
            />
          </SectionBoundary>
        ))}
      </div>
      {shares !== null && (
        <button type="button" onClick={onFollow} className={`mt-10 ${PRIMARY}`}>
          {shares.length === 0 ? 'Follow someone' : 'Follow someone else'}
        </button>
      )}
    </main>
  )
}
