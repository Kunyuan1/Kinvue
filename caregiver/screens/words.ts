import { presentAsSent } from '@kinvue/core/scoring'
import { daysSince, type LongGap, longerThanUsual, usualGapWords } from '@kinvue/core/session/gap'
import { IN_YOUR_ZONE, knownZone, localDateOf, zoneUnreadable } from '@kinvue/core/session/time'
import { asRecord, type SharedRecord } from '@kinvue/core/share'
import type { Aside, Trouble } from '../check-ins'
import { NewerKeptError } from '../keeping'
import type { CardSaid, ShareListed } from '../phone'
import type { Received } from '../receive'
import { type CardStage, cardStage } from './card-stage'
import type { ShareState } from './share-states'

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

/** A moment, in this phone's own zone, as the caregiver's own clock will show it. */
const momentWords = (at: number | string): string =>
  new Date(at).toLocaleString(undefined, {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    hour: 'numeric',
    minute: '2-digit',
  })

/** Said of someone not named yet: two of them are otherwise the same on the screen. */
export const pairedWords = (pairedAt: string): string =>
  `Paired with this phone on ${momentWords(pairedAt)}.`

/**
 * That a recovery card is in use (KV-344): when sharing ends, what this phone does then, and who
 * can call it off. Whoever used it is not known, so it is not guessed at; a card found and used
 * to cut the person off is why it is worth asking (T14). Past the time, it is not dropped, which
 * would read as called off: only the check-in computer's signature says that (KV-336). That
 * something may be wrong is said only once the relay has answered since (`cardStage`). A
 * paragraph each, the day first.
 */
export function inUseWords(endsAt: number, stage: CardStage): string[] {
  const when = momentWords(endsAt)
  if (stage === 'to-come') {
    return [
      `Sharing with this phone is set to end on ${when}.`,
      'Someone used a recovery card: a printed card that ends sharing with everyone, without the ' +
        'check-in computer. Only their check-in computer can call it off, not this phone. If ' +
        'you did not know about this, it is worth asking them.',
      // Of the card, and not that they come: the relay may be saying otherwise beside this (KV-317).
      'The card does not stop new check-ins before then. When sharing ends, this phone deletes ' +
        'the check-ins it has from them.',
    ]
  }
  return [
    `Sharing with this phone was set to end on ${when}, because a recovery card was used.`,
    stage === 'due'
      ? 'This phone keeps asking the relay whether sharing has ended. Once it can check that it ' +
        'has, it deletes their check-ins.'
      : 'This phone has asked since, and could not check that it ended. Nor has it been told that ' +
        'it was called off. It keeps the check-ins it has, and keeps asking. If this stays, tell ' +
        'whoever looks after the relay.',
  ]
}

/** Not that sharing goes on, which the relay may be saying otherwise of beside this (KV-317). */
export const calledOffWords = [
  'Sharing with this phone is no longer set to end.',
  'A recovery card had been used to end it for everyone, and their check-in computer has called ' +
    'that off.',
]

/**
 * The same, where there is only a line to say it in, which leads to the rest. Called off, that
 * there is something to close: it stays until then, and long after it is news (review of #345).
 */
function cardAtAGlance(card: CardSaid, state: Pick<ShareState, 'answer'>, now: number): string {
  if (card.kind === 'called-off') return 'Sharing is no longer set to end, with a message to close'
  const day = new Date(card.endsAt).toLocaleDateString(undefined, { day: 'numeric', month: 'long' })
  return `Sharing ${cardStage(card.endsAt, state, now) === 'to-come' ? 'is' : 'was'} set to end on ${day}`
}

/**
 * Whose a share is, where there is only a line to say it in. With the time, as above: two
 * paired on one day are the same without it (review of #322).
 */
export const called = ({ name, pairedAt }: ShareListed): string =>
  name ??
  (pairedAt === null
    ? SOMEONE
    : `${SOMEONE}, paired ${new Date(pairedAt).toLocaleString(undefined, {
        day: 'numeric',
        month: 'long',
        hour: 'numeric',
        minute: '2-digit',
      })}`)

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
    // No cause, and nobody to ask (KV-31): it may be true, and only unsigned. True whether
    // or not anything is held, and only of now: the relay may stop saying it.
    case 'ended-unconfirmed':
      return (
        'The relay says that sharing with this phone has ended. This phone could not check that ' +
        'their check-in computer said so, so it has deleted nothing. No newer check-ins come ' +
        'while the relay says this. This phone keeps asking.'
      )
    case 'unreachable':
      return `The relay could not be reached. ${older} This phone keeps trying.`
    case 'not-known':
      return (
        `The relay does not know this phone. ${older} The relay may have been set up again. ` +
        'Ask for Kinvue to be opened at their check-in computer: that tells the relay who ' +
        'follows them. If this stays after that, tell whoever looks after the relay. This phone ' +
        'may have to be paired again.'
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

/**
 * Why leaving is offered with no word that sharing ended (KV-364). The first paragraph holds for
 * every cause. The second goes by the last answer (review of #366): with none, this phone may have
 * been offline each time, which it cannot tell from a relay that is gone.
 */
export function lostWords(since: number, now: number, answer: Received | null): string[] {
  const [day, today] = [new Date(since), new Date(now)]
  const when = day.toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'long',
    ...(day.getFullYear() === today.getFullYear() ? {} : { year: 'numeric' }),
  })
  const answered = answer?.kind === 'not-known' || answer?.kind === 'refused'
  return [
    `This phone has got nothing from the relay since ${when}. It keeps asking.`,
    (answered
      ? 'Something does answer at the relay’s address, so it is not that this phone is offline. '
      : 'That may be the relay, or this phone may have been offline each time it asked: check ' +
        'first that its internet connection works. ') +
      'If whoever looks after the relay says that this will not come right, you can stop ' +
      'following them here.',
  ]
}

/** What leaving does. With the relay `lost`, nobody hears of it, and their computer may be gone too. */
export const leavingWords = (lost: boolean): string[] =>
  lost
    ? [
        'This deletes their check-ins from this phone, and they cannot be fetched again. To ' +
          'follow them again, this phone has to be paired again.',
        'Nobody is told, and it does not end sharing. Their check-in computer goes on listing this ' +
          'phone until someone removes it there, so ask for that.',
      ]
    : [
        'This deletes their check-ins from this phone, and they cannot be fetched again. Their ' +
          'check-in computer keeps its own. To follow them again, this phone has to be paired again.',
      ]

/** All that is said of a share that is over: that sharing ended, or that they `left` (review of #366). */
export function endedWords(name: string | null, left: boolean): string {
  const whose = name === null ? '' : `${name}: `
  const what = left ? 'you stopped following them on this phone.' : 'sharing with this phone has ended.'
  return whose === '' ? what.charAt(0).toUpperCase() + what.slice(1) : whose + what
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

/**
 * That check-ins were deleted at the check-in computer, and so here (KV-325). Said, so that a
 * history that has changed is not taken for a fault, or for check-ins that never came. Not
 * which, when they were deleted, or why: those are the person's own, and this phone was
 * told none of them (KV-31).
 */
export const deletedWords = (count: number): string =>
  count === 1
    ? '1 check-in sent to this phone was deleted on their check-in computer, so it is no longer here.'
    : `${String(count)} check-ins sent to this phone were deleted on their check-in computer, so ` +
      'they are no longer here.'

/** What is said where there is no check-in to show. */
export const noneWords = (deleted: number): string =>
  deleted === 0
    ? 'No check-in has reached this phone yet.'
    : `${deletedWords(deleted)} There is no other to show yet.`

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
  // Not that none has reached it: one may have, and been deleted since (KV-325).
  return `This phone has no check-in from today. The latest here is from ${dayWords(latest, now)}.`
}

/**
 * That there may be check-ins this phone does not have: it could not ask, was told no, or holds
 * something it could not use. What it has is then no sign of what there is.
 */
const mayBeNewer = ({ held, answer, failed }: Pick<ShareState, 'held' | 'answer' | 'failed'>): boolean =>
  failed !== null ||
  (held !== null &&
    !held.ended &&
    (held.trouble !== null || held.aside.some(({ kind }) => kind !== 'differs'))) ||
  (answer !== null && answer.was.kind !== 'received')

/**
 * The gap since their last check-in, when it is longer than usual for them (KV-346), or null.
 *
 * Only as of an answer from the relay with nothing wrong in it, and as of when it came: a day
 * gone by since is one this phone has not asked about. And not when the last to come was since
 * deleted, since they did check in.
 */
export function gapSince(
  state: Pick<ShareState, 'held' | 'answer' | 'failed'>,
): LongGap<SharedRecord> | null {
  const { held, answer } = state
  if (held === null || held.ended || answer === null || mayBeNewer(state)) return null
  return held.deleted.latest ? null : longerThanUsual(held.checkIns, answer.at)
}

/**
 * The gap in full. Whether to say it was decided as of the relay's answer; how long ago it was
 * is counted from `now`, beside a date read as from today, since the answer can be days old
 * when the app is come back to (review of #348).
 *
 * What it cannot know is said with it: a check-in nobody took and one that was not sent look the
 * same from here. Not that a computer switched off is the only reason for the second: one can be
 * deleted before it is ever sent, which this phone is not told and does not hint at.
 */
export const gapWords = (gap: LongGap<SharedRecord>, now: number): string[] => [
  `No check-in has reached this phone since ${dayWords(gap.last, now)}, ` +
    `${String(Math.max(gap.days, daysSince(gap.last, now) ?? 0))} days ago. ` +
    `That is longer than usual for them. ${usualGapWords(gap)}`,
  'There may have been none, or there may be one that was not sent, as when their check-in ' +
    'computer is off or offline: this phone cannot tell which.',
]

/**
 * The day a check-in was taken, where it was; with its year when that is not this one, and
 * marked as the chart marks it when it is this phone's for want of a zone it can read (KV-166).
 */
export function dayWords({ capturedAt, timeZone }: Taken, now: number): string {
  const zone = knownZone(timeZone)
  const at = new Date(capturedAt)
  const inZone = zone === undefined ? {} : { timeZone: zone }
  const year = (d: Date): string => d.toLocaleDateString('en-US', { ...inZone, year: 'numeric' })
  const day = at.toLocaleDateString(undefined, {
    ...inZone,
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    ...(year(at) === year(new Date(now)) ? {} : { year: 'numeric' }),
  })
  return zoneUnreadable(timeZone) ? `${day} (${IN_YOUR_ZONE})` : day
}

/** A day's check-ins, newest first: never none. */
export interface Day<T> {
  checkIns: [T, ...T[]]
}

/**
 * The days check-ins were taken on, newest first; `all` is oldest first. A day is a run of the
 * same date where each was taken, as the chart's is (KV-170): someone who has travelled can
 * be on one date twice. And as there, one whose day is not known is never put in another's
 * (review of #322).
 */
export function byDay<T extends Taken>(all: readonly T[]): Day<T>[] {
  const days: Day<T>[] = []
  for (const checkIn of [...all].reverse()) {
    const day = days.at(-1)
    const date = localDateOf(checkIn)
    if (day !== undefined && date !== null && localDateOf(day.checkIns[0]) === date) {
      day.checkIns.push(checkIn)
    } else days.push({ checkIns: [checkIn] })
  }
  return days
}

/**
 * That none is shown between a day and the one before it, or null when they adjoin or a date is
 * not known. A count and nothing more: some people check in twice a week. That a gap is longer
 * than usual is said while it lasts (`gapWords`), and not of one that is over.
 */
export function betweenWords<T extends Taken>(day: Day<T>, before: Day<T> | undefined): string | null {
  if (before === undefined) return null
  const [later, earlier] = [localDateOf(day.checkIns[0]), localDateOf(before.checkIns[0])]
  if (later === null || earlier === null) return null
  const n = Math.round((Date.parse(later) - Date.parse(earlier)) / 86_400_000) - 1
  if (n < 1) return null
  return n === 1
    ? 'No check-in is shown here for the day between.'
    : `No check-in is shown here for the ${String(n)} days between.`
}

/**
 * Where what is shown begins, which is about where sharing did (KV-32) and not where their
 * check-ins did. The earliest *shown*: one held aside may be earlier (review of #322).
 */
export const startWords = (first: Taken, now: number): string =>
  `The earliest check-in shown here is from ${dayWords(first, now)}. Their check-in computer may ` +
  'hold earlier ones.'

/**
 * One line for one person, where several are followed (KV-321). Every verdict of the day, in
 * the order they were given, since the latest alone would hide a morning that looked
 * different. None from an earlier day, which is not news of today, and never a verdict alone
 * when there may be a later one that has not come. That sharing is set to end is said after,
 * and even when the check-ins could not be read (KV-344).
 */
export function atAGlance(
  state: Pick<ShareState, 'held' | 'answer' | 'failed' | 'card'>,
  now: number,
): string {
  if (state.held?.ended === true) return state.held.left ? 'No longer followed here' : 'Sharing has ended'
  const { card } = state
  return `${dayAtAGlance(state, now)}${card === null ? '' : `. ${cardAtAGlance(card, state, now)}`}`
}

function dayAtAGlance(
  state: Pick<ShareState, 'held' | 'answer' | 'failed'>,
  now: number,
): string {
  const { held, failed } = state
  if (held === null || held.ended) return failed === null ? 'Being read' : 'Could not be read'
  const day = latestDay(held.checkIns)
  const latest = day[0]
  const maybe = mayBeNewer(state) ? '. There may be newer' : ''
  if (latest === undefined) {
    return `${held.deleted.count > 0 ? 'No check-in to show' : 'No check-in yet'}${maybe}`
  }
  if (notToday(latest, now) !== null) {
    const long = gapSince(state) === null ? '' : ', longer ago than usual. None since has reached this phone'
    return `Last check-in ${dayWords(latest, now)}${long}${maybe}`
  }
  return `${day.reverse().map(labelOf).join('; then ')}${maybe}`
}

/**
 * A card's own first words, and what it noted first (KV-43), which is the most of what it noted:
 * the scorer puts them in that order. Said under every verdict, since a day that looks normal can
 * have pain reported in it. How much it counted for is never said, here or there.
 *
 * One that cannot be composed says so here as it does below.
 */
function labelOf(record: SharedRecord): string {
  try {
    const shown = presentAsSent(asRecord(record))
    if (shown === null) return 'Not scored'
    const [first, ...others] = shown.firedRules
    if (first === undefined) return shown.label
    // Its first word is lowercased, unless it is an abbreviation: `HRV`, or `SpO2` (review of #350).
    const title = first.title.replace(/^[A-Z](?=[a-z]*( |$))/, (c) => c.toLowerCase())
    const more = others.length === 0 ? '' : `, and ${String(others.length)} more`
    return `${shown.label} (${title}${more})`
  } catch {
    return 'A check-in that could not be shown'
  }
}
