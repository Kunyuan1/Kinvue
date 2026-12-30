import type { RelayTrouble } from '@kinvue/core/sync/protocol'
import { dayOf } from './sharing'

/**
 * What the dashboard says when the relay, or its backups, stopped (KV-361). Whoever opens Kinvue
 * here is the one person sure to be told: the relay may be run by someone else, or by nobody who
 * looks at it. Amber, and only words: nothing here is urgent, since check-ins wait here safely.
 */
export interface RelayHealthNow {
  /** Since when it has not answered, once that is long enough to say, or null. */
  silentSince: number | null
  /** What it last said was wrong there. Nothing, while it does not answer. */
  troubles: RelayTrouble[]
}

const day = (at: number): string => dayOf({ capturedAt: new Date(at).toISOString() })

function troubleWords(trouble: RelayTrouble): string {
  switch (trouble.kind) {
    case 'saving':
      return (
        `It has not been able to save anything since ${day(trouble.since)}, so new check-ins may ` +
        'not reach anyone’s phone. They are kept here, and sent once it can. Its disk may be full.'
      )
    case 'retention':
      return (
        `Since ${day(trouble.since)} it has not been able to delete what it should no longer ` +
        'keep, such as when each phone collected check-ins.'
      )
    case 'backup':
      return (
        (trouble.last === null
          ? 'No backup of it has been made on the machine it runs on now.'
          : `It was last backed up on ${day(trouble.last)}. That should be every day.`) +
        ' Without a recent backup, sharing may have to be set up again if that machine is lost.'
      )
  }
}

/** The heading over `healthLines`: worth a look, and no more than that. */
export const HEALTH_HEADING = 'The relay needs a look'

/** What to say of the relay, a paragraph each; none when nothing is wrong. */
export function healthLines({ silentSince, troubles }: RelayHealthNow): string[] {
  if (silentSince !== null) {
    return [
      `The relay, which passes check-ins on to phones, has not answered as it should since ` +
        `${day(silentSince)}. New check-ins are kept here, and sent once it does.`,
      'Check that this computer is online. If it is, whoever runs the relay needs to look at it.',
    ]
  }
  if (troubles.length === 0) return []
  return [
    'The relay, which passes check-ins on to phones, says something is wrong there.',
    ...troubles.map(troubleWords),
    'Whoever runs the relay needs to look at it. This goes by itself once it is put right.',
  ]
}
