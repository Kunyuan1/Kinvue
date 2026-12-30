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
  /** It refuses this computer, whose clock and its own disagree. Said at once: it will not pass. */
  clock: boolean
  /** What it last said was wrong there, though it may not answer now. */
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
          ? 'It knows of no backup of itself where it runs now.'
          : `It was last backed up on ${day(trouble.last)}. That should be every day.`) +
        ' Without a recent backup, sharing may have to be set up again if that machine is lost.'
      )
  }
}

/** The heading over `healthLines`: worth a look, and no more than that. */
export const HEALTH_HEADING = 'The relay needs a look'

const RELAY = 'The relay, which passes check-ins on to phones,'

/** What to say of the relay, a paragraph each; none when nothing is wrong. */
export function healthLines({ silentSince, clock, troubles }: RelayHealthNow): string[] {
  const wrong = troubles.map(troubleWords)
  if (clock) {
    return [
      `${RELAY} refuses what this computer sends, because their clocks disagree. New check-ins ` +
        'are kept here, and sent once the clocks agree.',
      'Check the date and time on this computer. If they are right, whoever runs the relay needs ' +
        'to check the clock there.',
    ]
  }
  if (silentSince !== null) {
    return [
      `${RELAY} has not answered as it should since ${day(silentSince)}. New check-ins are kept ` +
        'here, and sent once it does.',
      'Check that this computer is online. If it is, whoever runs the relay needs to look at it.',
      ...(wrong.length === 0 ? [] : ['When it last answered, it said that something was wrong there.', ...wrong]),
    ]
  }
  if (wrong.length === 0) return []
  return [
    `${RELAY} says that something is wrong there.`,
    ...wrong,
    'Whoever runs the relay needs to look at it. This goes by itself within a day of being put right.',
  ]
}
