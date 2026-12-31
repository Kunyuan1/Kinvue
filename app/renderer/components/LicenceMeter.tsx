import { PERSON_NOTE } from './person'

/**
 * What the SDK reports to Presage, its maker, for every reading: the licence meter, which a capture
 * cannot run without (KV-65). Said on screen since KV-232, not only in the README.
 *
 * Both are held to what KV-65 established: times and counts, read from the runtime's own schema and
 * matched by how little is sent, not by decrypting it. So the video "is not being uploaded", and
 * never "nothing leaves"; and neither says when a report goes, which is only partly known.
 */

/**
 * For the person measured, who agreed to nobody's terms. Beside *Take a reading*, while not pressing
 * it is still open to them: the camera starts with the press. And under *Stop* while it runs, since
 * someone else may have pressed, and that is then the only screen they see. Every time, as the next
 * reading may be another person's.
 */
export function MeterNote({ className }: { className: string }): React.JSX.Element {
  return (
    <p className={`${className} ${PERSON_NOTE}`}>
      For each reading, this computer tells Presage, the company whose software reads the camera,
      when it started and ended and how many measurements it took. The video is not being uploaded.
    </p>
  )
}

/**
 * For whoever registers the key: the reports go under their account. With the key on the dashboard
 * as well as on the setup screen, which a household that has a key does not see again.
 */
export const KEY_METER =
  'For each reading, Presage, the company behind SmartSpectra, is told when it started and ended ' +
  'and how many measurements it took, under the account this key belongs to. So it can tell when ' +
  'each check-in was taken. The video is not being uploaded. The person being measured is told ' +
  'what is reported, where a reading is started.'
