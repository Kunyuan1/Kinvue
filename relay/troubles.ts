import { readFile } from 'node:fs/promises'
import { isTime, type RelayTrouble } from '@kinvue/core/sync/protocol'
import { replaceFile } from '@kinvue/core/session/replace'
import { RELAY_FILE_MODE } from './store'

/**
 * What is wrong at the relay that its household should hear of (KV-361): backups that stopped or
 * never were, a file it cannot write, and old data it cannot delete. Told to the check-in device
 * alone, with its deliveries, since the household looks at that and nobody looks at a server.
 *
 * - **The relay judges, by its own clock.** When a backup was made and how long ago that is are
 *   then one machine's, and the device shows what it is told.
 * - **Nothing here fails a request.** What cannot be found out is told on standard error, and left
 *   out of the answer (`relay/server.ts`).
 */

/**
 * How long after the last backup they are said to have stopped. They are made daily (`README.md`):
 * one missed, or one that ran late, is not yet that.
 */
export const BACKUP_LATE_MS = 2 * 24 * 60 * 60 * 1000

/**
 * Beside the relay's file: when `backup` last made one, or the backup it was restored from was
 * made. `README.md` gives its form, for whoever backs the relay up another way (review of #362). A file of its own, since the relay alone
 * writes the other, and since a relay is not told where its backups go: only that command is.
 */
const noteBeside = (dataFile: string): string => `${dataFile}.backup`

/** Keeps that a backup of `dataFile` was made at `madeAt`. */
export const noteBackup = (dataFile: string, madeAt: number): Promise<void> =>
  replaceFile(noteBeside(dataFile), JSON.stringify({ madeAt }), RELAY_FILE_MODE)

/** When the last backup of `dataFile` was made on this machine, or null when none is known. */
export async function backedUpAt(dataFile: string): Promise<number | null> {
  let text: string
  try {
    text = await readFile(noteBeside(dataFile), 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
  try {
    const { madeAt } = JSON.parse(text) as { madeAt?: unknown }
    return isTime(madeAt) ? madeAt : null
  } catch {
    // Not a note this wrote: the next backup writes it again.
    return null
  }
}

/** What `troublesFrom` goes by. */
export interface Found {
  /** The last backup, or null when there was none. */
  backupAt: number | null
  /** When the first of the viewers here now was enrolled, or null with none. */
  firstViewerAt: number | null
  /** Since when the relay's file could not be written, or null when it can be. */
  savingSince: number | null
  /** Since when deleting what is past its time has failed, more than once, or null. */
  retentionSince: number | null
}

/**
 * - **A backup never made counts from the first viewer here**, so a household still setting up is
 *   not told at once. With no viewers there is nobody to lose.
 * - **That nothing is deleted is not said beside a file that cannot be written**, which is why it
 *   fails then and is said itself.
 */
export function troublesFrom({ backupAt, firstViewerAt, savingSince, retentionSince }: Found, now: number): RelayTrouble[] {
  const troubles: RelayTrouble[] = []
  if (savingSince !== null) troubles.push({ kind: 'saving', since: savingSince })
  else if (retentionSince !== null) troubles.push({ kind: 'retention', since: retentionSince })
  const from = backupAt ?? firstViewerAt
  if (firstViewerAt !== null && from !== null && now - from >= BACKUP_LATE_MS) {
    troubles.push({ kind: 'backup', last: backupAt })
  }
  return troubles
}
