import { knownZone, localDateOf } from '@kinvue/core/session/time'
import type { Aside, Trouble } from '../check-ins'
import { NewerKeptError } from '../keeping'
import type { Received } from '../receive'

/**
 * What the screens say when it is not simply a check-in (KV-318), written to the caregiver.
 * Each says what is known, what it means for the cards below it, and what can be done. None
 * says why it happened when that is not known, and none is a reason for alarm about the
 * person: these are all about the devices (#44 is where silence becomes a signal).
 */

/** What a phone says it is not (README, "not an emergency alert"), on the screen that is read. */
export const FRAMING = 'Not a diagnosis, and not an emergency alert.'

/** Whose a share is, in a sentence, until the caregiver has named them. */
export const SOMEONE = 'Someone you follow'

/** Said of someone not named yet: two of them are otherwise the same on the screen. */
export const pairedWords = (pairedAt: string): string =>
  `Paired with this phone on ${new Date(pairedAt).toLocaleString(undefined, {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    hour: 'numeric',
    minute: '2-digit',
  })}.`

/** What stopped the last delivery. The cards already held stand in every case. */
export function troubleWords({ what }: Trouble): string {
  const after = 'Nothing after it is shown, so the latest below may not be the latest there is.'
  switch (what) {
    case 'missing':
      return (
        `A check-in sent to this phone has not arrived. ${after} This phone keeps asking for ` +
        'it, and shows it if it comes.'
      )
    case 'unopened':
      return `Something arrived that this phone could not open. ${after} ${IF_IT_STAYS}`
    case 'unsigned':
      return (
        'Something arrived that their check-in computer did not sign, so it is not shown. ' +
        `${after} ${IF_IT_STAYS}`
      )
    case 'misplaced':
      return (
        'Something arrived that does not follow the check-ins before it, so it is not shown. ' +
        `${after} ${IF_IT_STAYS}`
      )
    case 'changed':
      return (
        'A check-in this phone already had arrived again, and it was not the same. The one ' +
        `first received is still shown. ${after} ${IF_IT_STAYS}`
      )
  }
}
const IF_IT_STAYS =
  'If this stays, tell whoever looks after the relay. Pairing this phone again starts afresh.'

/** What the relay's answer means for what is shown, or null when it says nothing is wrong. */
export function answerWords(answer: Received): string | null {
  const older = 'What is below is what this phone already had, and there may be newer.'
  switch (answer.kind) {
    case 'ended':
      return null
    case 'unreachable':
      return `The relay could not be reached. ${older} This phone keeps trying.`
    case 'not-known':
      return (
        `The relay does not know this phone. ${older} Tell whoever looks after the relay: it ` +
        'may have been set up again, and then this phone has to be paired again.'
      )
    case 'clock':
      return (
        `This phone’s clock and the relay’s are too far apart, so it gave no check-ins. ${older} ` +
        'Check the date and time on this phone.'
      )
    case 'refused':
      return `The relay did not answer as it should. ${older} This phone keeps trying.`
    case 'received':
      return answer.ack === 'refused'
        ? 'The relay would not note that this phone has these check-ins, so the check-in ' +
            'computer may say they have not reached it.'
        : null
  }
}

/** The messages held aside, one line for each kind, with how many. */
export function asideWords(aside: readonly Aside[]): string[] {
  const count = (kind: Aside['kind']): number => aside.filter((a) => a.kind === kind).length
  const [newer, unreadable, differs] = [count('newer'), count('unreadable'), count('differs')]
  const things = (n: number): string => (n === 1 ? '1 message is' : `${String(n)} messages are`)
  return [
    ...(newer > 0
      ? [`${things(newer)} not shown here: reading ${newer === 1 ? 'it' : 'them'} needs a newer version of this app.`]
      : []),
    ...(unreadable > 0
      ? [`${things(unreadable)} not shown here: ${unreadable === 1 ? 'it' : 'they'} could not be read.`]
      : []),
    ...(differs > 0
      ? [
          `${differs === 1 ? 'A second copy of a check-in' : `${String(differs)} second copies of check-ins`} ` +
            'came that did not match the first. The first is the one shown.',
        ]
      : []),
  ]
}

/** What this phone keeps would not open, or would not be kept: nothing is removed for it. */
export const storageWords = (error: unknown): string =>
  error instanceof NewerKeptError
    ? 'What this phone keeps for them was kept by a newer version of this app. Update the app to see it.'
    : 'What this phone keeps for them could not be read or saved just now. Nothing has been removed.'

/** A day, and the zone it is a day in. */
interface Taken {
  capturedAt: string
  timeZone?: string
}

/** The day a check-in was taken, where it was taken; in this phone's zone if that is not known. */
function dayIn(capturedAt: string, timeZone: string | undefined): string | null {
  const zone = knownZone(timeZone) ?? Intl.DateTimeFormat().resolvedOptions().timeZone
  return localDateOf({ capturedAt, timeZone: zone })
}

/** The check-ins of the latest day any was taken, newest first; `all` is oldest first. */
export function latestDay<T extends Taken>(all: readonly T[]): T[] {
  const last = all.at(-1)
  if (last === undefined) return []
  const day = dayIn(last.capturedAt, last.timeZone)
  return all.filter((c) => c === last || dayIn(c.capturedAt, c.timeZone) === day).reverse()
}

/**
 * Said above a latest check-in that is not from today, where the person is, or null. An older
 * card under "today" would be read as today's, and its "nothing notable" as news.
 */
export function notToday(latest: Taken, now: number): string | null {
  const day = dayIn(latest.capturedAt, latest.timeZone)
  const today = dayIn(new Date(now).toISOString(), latest.timeZone)
  if (day === null || today === null || day >= today) return null
  const zone = knownZone(latest.timeZone)
  const named = new Date(latest.capturedAt).toLocaleDateString(undefined, {
    ...(zone === undefined ? {} : { timeZone: zone }),
    weekday: 'long',
    day: 'numeric',
    month: 'long',
  })
  return `No check-in from today has reached this phone. The latest is from ${named}.`
}
