import { mkdir, readFile, rm } from 'node:fs/promises'
import { dirname } from 'node:path'
import { OWN_USER_ONLY, replaceFile } from '@kinvue/core/session/replace'
import { isObject, type RelayTrouble } from '@kinvue/core/sync/protocol'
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
 * - **Kept as it is, unsealed**: one time, that says nothing of anybody, and whoever could write
 *   another in its place could as well block the relay. A file that is not one is as none.
 */

/**
 * How long the relay is silent before it is said. Under a day on purpose: with one check-in a day,
 * the second to find it silent may come a little earlier in the day than the first.
 */
export const SILENT_SAID_AFTER_MS = 20 * 60 * 60 * 1000

export interface RelayHealth {
  /** The relay answered, and said this was wrong there. */
  heard(troubles: readonly RelayTrouble[]): Promise<void>
  /** It was asked, and did not answer as a relay does. */
  silent(): Promise<void>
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
  let since: number | null | 'unread' = 'unread'
  let troubles: RelayTrouble[] = []
  let said = ''
  const exclusive = oneAtATime()

  const load = async (): Promise<number | null> => {
    if (since !== 'unread') return since
    since = null
    try {
      const file: unknown = JSON.parse(await readFile(path, 'utf8'))
      if (isObject(file) && typeof file.silentSince === 'number') since = file.silentSince
    } catch (err) {
      if ((err as { code?: unknown }).code !== 'ENOENT') failed(err)
    }
    return since
  }

  const shown = async (): Promise<RelayHealthNow> => {
    const from = await load()
    return { silentSince: from !== null && now() - from >= SILENT_SAID_AFTER_MS ? from : null, troubles }
  }

  const keep = async (next: number | null, wrong: readonly RelayTrouble[]): Promise<void> => {
    const was = await load()
    since = next
    troubles = [...wrong]
    if (next !== was) {
      try {
        if (next === null) await rm(path, { force: true })
        else {
          await mkdir(dirname(path), { recursive: true })
          await replaceFile(path, JSON.stringify({ silentSince: next }), OWN_USER_ONLY)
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
    heard: (wrong) => exclusive(() => keep(null, wrong)),
    silent: () =>
      exclusive(async () => {
        const from = await load()
        const at = now()
        // One still to come was kept with the clock set wrong, and would never be a day ago.
        await keep(from === null || from > at ? at : from, [])
      }),
    unused: () => exclusive(() => keep(null, [])),
    now: () => exclusive(shown),
  }
}
