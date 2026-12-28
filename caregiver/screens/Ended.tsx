import { useState } from 'react'
import { CARD_BOX } from '@kinvue/ui/boxes'
import type { CaregiverClient } from '../phone'
import { BUTTON } from './sizes'

/** Sharing that has ended says that, and nothing else: no date, no reason (KV-31). */
export default function Ended({
  client,
  heading,
  id,
  name,
  onChanged,
}: {
  client: CaregiverClient
  /** Where a line about it goes: it has no other heading. */
  heading: string
  id: string
  name: string | null
  onChanged: () => void
}): React.JSX.Element {
  const [failed, setFailed] = useState(false)
  return (
    <section className={CARD_BOX}>
      <p id={heading} tabIndex={-1} role="status">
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
