import { readFile, rm, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { TLSSocket } from 'node:tls'
import { ROUTES } from '@kinvue/core/sync/protocol'
import { wordsOf } from './server'
import { RELAY_FILE_MODE, relayFileSummary } from './store'
import { BACKUP_LATE_MS, backedUpAt } from './troubles'

/**
 * `node main.js status` (KV-361): whether the relay is well, for whoever runs it and for any alert
 * of their own, which goes by the exit code.
 *
 * **It looks from outside**, as another process beside the relay: whether one is running and
 * answers, whether its file can be read and another written beside it, and when it was last backed
 * up. What only the relay knows, that deleting old data fails for a reason of its own, is on its
 * standard error and is told to the check-in device.
 */

/** One thing looked at. */
export interface Looked {
  ok: boolean
  line: string
}

/** How long the relay has to answer: it is on this machine. */
const ANSWER_WITHIN_MS = 5 * 1000
/** A certificate with less than this left is said: a renewed one is read when the relay starts. */
export const CERTIFICATE_SOON_MS = 7 * 24 * 60 * 60 * 1000

const day = (at: number): string => new Date(at).toISOString().slice(0, 10)

/** What answers at `url`: the status, and until when its certificate holds. Throws when nothing does. */
function ask(url: string): Promise<{ status: number; until: number | null }> {
  return new Promise((resolve, reject) => {
    // Its certificate names the household's address and not this machine, so it is not checked
    // against it: nothing is sent, and what comes back is only a status.
    const options = { timeout: ANSWER_WITHIN_MS, agent: false as const, rejectUnauthorized: false }
    const req = (url.startsWith('https:') ? httpsRequest : httpRequest)(`${url}${ROUTES.standing}`, options, (res) => {
      const { getPeerCertificate } = res.socket as Partial<TLSSocket>
      const until = getPeerCertificate === undefined ? NaN : Date.parse(getPeerCertificate.call(res.socket as TLSSocket).valid_to)
      res.resume()
      resolve({ status: res.statusCode ?? 0, until: Number.isNaN(until) ? null : until })
    })
    req.on('timeout', () => req.destroy(new Error('no answer')))
    req.on('error', reject)
    req.end()
  })
}

async function answering(url: string, now: number): Promise<Looked> {
  let answer: Awaited<ReturnType<typeof ask>>
  try {
    answer = await ask(url)
  } catch (err) {
    return { ok: false, line: `The relay is running, and does not answer at ${url}: ${wordsOf(err)}.` }
  }
  // Unsigned, so a relay refuses it. Anything else is another program, or another port than its own.
  if (answer.status !== 401) {
    return { ok: false, line: `What answers at ${url} is not the relay (status ${String(answer.status)}).` }
  }
  const { until } = answer
  if (until !== null && until - now < CERTIFICATE_SOON_MS) {
    const runs = until <= now ? 'ran out' : 'runs out'
    return {
      ok: false,
      line: `The relay answers at ${url}, but its certificate ${runs} on ${day(until)}. Renew it, and start the relay again.`,
    }
  }
  return { ok: true, line: `The relay is running, and answers at ${url}.` }
}

/** Whether `dataFile` reads as a relay's, and as much again can be written beside it. */
async function keeping(dataFile: string): Promise<Looked> {
  let text: string
  try {
    text = await readFile(dataFile, 'utf8')
    relayFileSummary(text)
  } catch (err) {
    return { ok: false, line: `Its file, ${dataFile}, cannot be read: ${wordsOf(err)}.` }
  }
  // As the relay writes: a whole new file, before the old one goes.
  const probe = `${dataFile}.status.${String(process.pid)}`
  try {
    await writeFile(probe, 'x'.repeat(Buffer.byteLength(text)), { mode: RELAY_FILE_MODE, flush: true })
  } catch (err) {
    return { ok: false, line: `Its file, ${dataFile}, cannot be written: ${wordsOf(err)}.` }
  } finally {
    await rm(probe, { force: true }).catch(() => undefined)
  }
  return { ok: true, line: `Its file, ${dataFile}, can be read and written.` }
}

async function backedUp(dataFile: string, now: number): Promise<Looked> {
  const at = await backedUpAt(dataFile)
  if (at === null) return { ok: false, line: 'No backup of it has been made on this machine.' }
  const line = `It was last backed up on ${day(at)}`
  return now - at >= BACKUP_LATE_MS
    ? { ok: false, line: `${line}. Backups have stopped: they are made daily.` }
    : { ok: true, line: `${line}.` }
}

/** All of it. `running` is whether a relay holds `dataFile`, and `url` where this machine reaches it. */
export async function relayStatus(dataFile: string, running: boolean, url: string, now: number): Promise<Looked[]> {
  return [
    running ? await answering(url, now) : { ok: false, line: `No relay is running on ${dataFile}.` },
    await keeping(dataFile),
    await backedUp(dataFile, now),
  ]
}
