import { METER_REPORTS, VIDEO_NOT_UPLOADED } from '../../shared/licence-meter'
import { PERSON_NOTE } from './person'

/**
 * What the SDK reports to Presage for every reading, said on screen since KV-232 and not only in
 * the README. What may be said of it, and why no more, is in `shared/licence-meter.ts`.
 */

/** The note's id, for the button described by it. One is on screen at a time, which the tests hold. */
export const METER_NOTE_ID = 'licence-meter'

/**
 * For the person measured, who agreed to nobody's terms. Wherever a press opens the camera, while
 * not pressing is still open to them: beside *Take a reading*, and above the names where more than
 * one person takes readings, since there it is the name that opens it. The first such button that
 * focus reaches is described by it too (`METER_NOTE_ID`), as going from one to the next by Tab
 * passes text by (review of #373). And under *Stop* while it runs, since someone else may have pressed. Every
 * time, as the next reading may be another person's.
 */
export function MeterNote({ className }: { className: string }): React.JSX.Element {
  return (
    <p id={METER_NOTE_ID} className={`${className} ${PERSON_NOTE}`}>
      For each reading, this computer tells Presage, the company whose software reads the camera,{' '}
      {METER_REPORTS}. {VIDEO_NOT_UPLOADED}
    </p>
  )
}

/**
 * For whoever registers the key: the reports go under their account. With the key on the dashboard
 * as well as on the setup screen, which a household that has a key does not see again.
 */
export const KEY_METER =
  `For each reading, Presage, the company behind SmartSpectra, is told ${METER_REPORTS}, under the ` +
  'account the key belongs to. Presage can see from this when each reading was taken, whether or ' +
  `not it became a check-in. ${VIDEO_NOT_UPLOADED} The person being measured is told what is ` +
  'reported, where a reading is started.'
