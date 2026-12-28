import { useCallback, useEffect, useState } from 'react'
import { CARD_BOX } from '@kinvue/ui/boxes'
import { useFocusWhenShown } from '@kinvue/ui/focus'
import SectionBoundary from '@kinvue/ui/SectionBoundary'
import type { PairingState } from '../pairing'
import type { CaregiverClient, ShareListed } from '../phone'
import Followed from './Followed'
import Pair from './Pair'
import { PRIMARY } from './sizes'
import { FRAMING, storageWords } from './words'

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
  return (
    <List
      client={client}
      shares={shares}
      failed={failed}
      now={now}
      onChanged={() => void load()}
      onFollow={() => void follow()}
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
}: {
  client: CaregiverClient
  shares: ShareListed[] | null
  failed: string | null
  now: () => number
  onChanged: () => void
  onFollow: () => void
}): React.JSX.Element {
  const heading = useFocusWhenShown<HTMLHeadingElement>()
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
      <div className="space-y-10">
        {shares?.map((share) => (
          <SectionBoundary
            key={share.id}
            fallback="These check-ins could not be shown. What this phone holds is unchanged."
            className={CARD_BOX}
            resetKey={share}
          >
            <Followed client={client} share={share} now={now} onChanged={onChanged} />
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
