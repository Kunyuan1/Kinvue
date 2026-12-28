import { presentAsSent } from '@kinvue/core/scoring'
import { asRecord, type SharedRecord } from '@kinvue/core/share'
import { CARD_BOX } from '@kinvue/ui/boxes'
import SectionBoundary from '@kinvue/ui/SectionBoundary'
import SessionCard from '@kinvue/ui/SessionCard'

/** One check-in, on the dashboard's own card, saying what was sent (KV-32, KV-318). */
export default function CheckIn({ record }: { record: SharedRecord }): React.JSX.Element {
  return (
    <SectionBoundary
      fallback="This check-in could not be shown. It is still on this phone, unchanged."
      className={CARD_BOX}
      resetKey={record}
    >
      <Card record={record} />
    </SectionBoundary>
  )
}

/** Composed inside the boundary, so a record that cannot be costs its own card and no other. */
function Card({ record }: { record: SharedRecord }): React.JSX.Element {
  const session = asRecord(record)
  return <SessionCard session={session} presentation={presentAsSent(session)} />
}
