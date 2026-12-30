import { useState } from 'react'
import { PERSON_BUTTON } from './person'

/**
 * The way to use a recovery card (KV-342, #45): under Sharing, and on the first screen of a
 * computer where Kinvue was never set up, since the card is for the day the one that was is gone.
 *
 * Only the way there. The card is typed into a window main draws, so its code is never on this
 * page (#36's T8), and this page is not told what came of it.
 */
export default function UseCard({
  heading: Heading,
}: {
  /** The level its heading is at, where it is put. */
  heading: 'h2' | 'h3'
}) {
  const [busy, setBusy] = useState(false)
  const [said, setSaid] = useState<string | null>(null)
  const open = async (): Promise<void> => {
    setBusy(true)
    setSaid(null)
    try {
      await window.kinvue.useRecoveryCard()
    } catch (e) {
      console.error('The window for using a recovery card could not be opened.', e)
      setSaid('The window for it could not be opened, so nothing has changed. Try again in a moment.')
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="mt-6 text-lg">
      <Heading className="font-semibold">Use a recovery card</Heading>
      <p className="mt-2 text-(--color-muted)">
        For someone whose check-ins were shared from a computer that is now lost, stolen or broken,
        or whose sharing keys will not open. With their card, sharing can be ended from here.
      </p>
      <button type="button" disabled={busy} onClick={() => void open()} className={`mt-3 ${PERSON_BUTTON}`}>
        Use a recovery card&hellip;
      </button>
      <p aria-live="polite" className="mt-2 min-h-7">
        {said}
      </p>
    </div>
  )
}
