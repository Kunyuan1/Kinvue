import { mkdir, readFile, rm } from 'node:fs/promises'
import { dirname } from 'node:path'
import { OWN_USER_ONLY, replaceFile } from '@kinvue/core/session/replace'
import { isObject, isTime, type RelayTrouble } from '@kinvue/core/sync/protocol'
import type { RelayHealthNow } from '../shared/relay-health'
import { oneAtATime } from './one-at-a-time'

/**
 * Whether the relay answers, and what it says is wrong there (KV-361), for the dashboard. It is
 * told by each of the outbox's passes (`outbox-send.ts`) and asks the relay nothing itself.
 *
 * - **Since when it has not answered is kept across restarts.** Kinvue is often open only for a
 *   check-in, so a count that began again each time would never reach a day.
 * - **Counted from the first ask that failed**, never from the last one answered: a computer off
 *   for a week has not found the relay silent for a week.
 * - **Asks too far apart are not one silence** (review of #362): the last to fail is kept too, and
 *   one more than `SILENT_GAP_MS` after it begins the count again. A lid closed on Monday and
 *   opened a week later, each before the network was up, is not a relay silent for a week.
 * - **Nor is what was kept said before this run has asked and had no answer.**
 * - **What it last said was wrong there stays** while it does not answer: it may be why.
 * - **Kept as it is, unsealed**: two times, that say nothing of anybody, and whoever could write
 *   another in its place could as well block the relay. A file that is not one is as none.
 */

/**
 * How long the relay is silent before it is said. Under a day on purpose: with one check-in a day,
 * the second to find it silent may come a little earlier in the day than the first.
 */
export const SILENT_SAID_AFTER_MS = 20 * 60 * 60 * 1000

/**
 * How far apart two asks may fail and still be one silence. Not shorter: with a check-in every
 * other day the asks are that far apart, and a silence would never be said there.
 */
export const SILENT_GAP_MS = 3 * 24 * 60 * 60 * 1000

/** Since when the relay has not answered, and when it was last asked and did not. */
interface Silence {
  silentSince: number
  askedAt: number
}

export interface RelayHealth {
  /** The relay answered, and said this was wrong there. */
  heard(troubles: readonly RelayTrouble[]): Promise<void>
  /** It was asked, and did not answer as a relay does. Returns since when it has not. */
  silent(): Promise<number>
  /** It answered, and refused: this computer's clock and its own disagree. */
  clock(): Promise<void>
  /** Nobody is sent anything, so whether it answers is nothing to anyone here. */
  unused(): Promise<void>
  now(): Promise<RelayHealthNow>
}

export function createRelayHealth(
  path: string,
  { now, changed, failed }: {
    now: () => number
    /** What `now()` gives may be other than it was. */
    changed: () => void
    /** The file could not be read or written. What is known still holds until the app closes. */
    failed: (err: unknown) => void
  },
): RelayHealth {
  let silence: Silence | null | 'unread' = 'unread'
  /** The last ask, in this run, had no answer. */
  let unanswered = false
  let clock = false
  let troubles: RelayTrouble[] = []
  let said = ''
  const exclusive = oneAtATime()

  const load = async (): Promise<Silence | null> => {
    if (silence !== 'unread') return silence
    silence = null
    try {
      const file: unknown = JSON.parse(await readFile(path, 'utf8'))
      if (isObject(file) && isTime(file.silentSince) && isTime(file.askedAt)) {
        silence = { silentSince: file.silentSince, askedAt: file.askedAt }
      }
    } catch (err) {
      if ((err as { code?: unknown }).code !== 'ENOENT') failed(err)
    }
    return silence
  }

  const shown = async (): Promise<RelayHealthNow> => {
    const kept = await load()
    const at = now()
    const long =
      unanswered &&
      kept !== null &&
      at - kept.askedAt <= SILENT_GAP_MS &&
      at - kept.silentSince >= SILENT_SAID_AFTER_MS
    return { silentSince: long ? kept.silentSince : null, clock, troubles }
  }

  const keep = async (next: Silence | null): Promise<void> => {
    const was = await load()
    silence = next
    unanswered = next !== null
    if (next !== was) {
      try {
        if (next === null) await rm(path, { force: true })
        else {
          await mkdir(dirname(path), { recursive: true })
          await replaceFile(path, JSON.stringify(next), OWN_USER_ONLY)
        }
      } catch (err) {
        failed(err)
      }
    }
    const saying = JSON.stringify(await shown())
    if (saying !== said) changed()
    said = saying
  }

  return {
    heard: (wrong) =>
      exclusive(() => {
        clock = false
        troubles = [...wrong]
        return keep(null)
      }),
    silent: () =>
      exclusive(async () => {
        const was = await load()
        const at = now()
        // One still to come was kept with the clock set wrong, and would never be a day ago.
        const goesOn = was !== null && was.silentSince <= at && at - was.askedAt <= SILENT_GAP_MS
        const silentSince = goesOn ? was.silentSince : at
        clock = false
        await keep({ silentSince, askedAt: at })
        return silentSince
      }),
    clock: () =>
      exclusive(() => {
        clock = true
        return keep(null)
      }),
    unused: () =>
      exclusive(() => {
        clock = false
        troubles = []
        return keep(null)
      }),
    now: () => exclusive(shown),
  }
}
