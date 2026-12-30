import type { NameProblem } from '@kinvue/core/session/people'
import { DELIVERY_RETENTION_MS, MAX_DELIVERIES_KEPT_PER_VIEWER } from '@kinvue/core/sync/protocol'
import { knownZone } from '@kinvue/core/session/time'

/**
 * What the sharing screen is told (KV-290): where sharing stands, who has access, and how a
 * pairing is going. Words and states only. The device's keys, its signer and the viewers'
 * keys stay in the main process (KV-282), so nothing here carries one.
 */

/** Where sharing stands at this computer, in the order it is set up. */
export type SharingStatus =
  /** Not offered here: no key store, its key not on disk yet, or more than one person (T2). */
  | { step: 'not-offered'; why: 'no-key-store' | 'not-yet' | 'more-than-one'; words: string }
  /**
   * The device's keys, the list of who has access, or the relay's address will not open.
   * `startAgain`: the keys never will, so sharing can be started again here (KV-357).
   */
  | { step: 'will-not-open'; words: string; startAgain?: true }
  /**
   * No relay's address kept yet: the first step of setting up. `startedAgain`: keys from before
   * were set aside here (KV-357), so phones given access then may still hold check-ins.
   */
  | { step: 'no-relay'; startedAgain?: true }
  /** An address kept, and the relay did not answer when asked. */
  | { step: 'unreachable'; address: string; words: string }
  /**
   * An address kept, and the relay does not know this computer: the token is next.
   * `startedAgain`, as above: the relay may still have this computer as it was before.
   */
  | { step: 'not-enrolled'; address: string; startedAgain?: true }
  /**
   * The relay says a recovery card ended every share, and this computer's enrolment with them
   * (KV-342). Whoever is on the list had access. It is the relay's word, so the list is the
   * person's to clear, and is not taken from them.
   */
  | { step: 'ended'; address: string }
  /** Enrolled: a pairing can be opened. */
  | { step: 'ready'; address: string }

/** A viewer as the list of who has access shows them: who, for whom, what, since when. */
export interface ViewerShown {
  shareId: string
  personId: string
  name: string
  painNote: boolean
  approvedAt: string
  /**
   * Being removed (KV-300): the person removed them, nothing is sent to them any more, and
   * the relay has not yet answered that their share ended. Listed until it has.
   */
  ending: boolean
}

/**
 * How long after the list was last shown it is shown again. Two days inside the 30 the
 * relay keeps each fetch for (`DELIVERY_RETENTION_MS`), so with a check-in every day none
 * goes by unseen. The list is offered after a check-in, so one taken less often can leave
 * some that do.
 */
export const ACCESS_SHOWN_EVERY_MS = 28 * 24 * 60 * 60 * 1000

/**
 * Where showing one person who can see their check-ins stands (KV-313): it is shown after a
 * check-in of theirs once it is due, without anyone asking.
 */
export interface OfferShown {
  personId: string
  /** When it was last shown, or null for not yet, or not known. */
  last: string | null
  /** The check-in from which it is shown next. */
  next: string
  due: boolean
  /**
   * Due, and a check-in has been taken since it fell due: it is shown now, and closing it
   * counts. Main goes by the same when it is told of one (review of #314).
   */
  show: boolean
}

/**
 * Who has access: the viewers, or that this computer cannot tell. Never an empty list when
 * it cannot, which would say nobody has access when nobody can say who does (KV-286).
 * `offers` holds one for each person someone is listed for (KV-313). `over` is that the relay
 * last said a recovery card ended every share (KV-342): who had access, then, until the list is
 * cleared. `disagreed`, when it is there, is what the relay was last found to have forgotten, and
 * was told again (KV-351): the note `disagreedWords` gives, until it is closed. `noGoodCard` is
 * that sharing is over, and not by a use of a good card that this computer saw (KV-352).
 */
export type AccessNow =
  | {
      known: true
      over: boolean
      viewers: ViewerShown[]
      offers: OfferShown[]
      disagreed?: RelayNote
      noGoodCard?: NoGoodCard
    }
  | { known: false; words: string }

/** That the relay had forgotten something, and what became of the recovery card (KV-352). */
export interface RelayNote {
  /** When it was last found, as an instant. */
  at: string
  /** The card on paper: it works, or whether it does is not known; null when there is no more to say. */
  card: 'works' | 'unsure' | null
  /** The relay had a card in use that was replaced or called off here, and it was called off again. */
  calledOff: boolean
  /** The relay forgot that the card was used, so sharing is no longer to end. */
  useLost: boolean
}

/**
 * That the relay had forgotten something, and what is left for whoever looks after sharing to do
 * (KV-351), of the recovery card too (KV-352). It names nobody: who was removed is not kept by name. Not said of
 * someone taken off the list without the relay, which is then only told late (review of #353).
 */
export const disagreedWords = ({ at, card, calledOff, useLost }: RelayNote): string[] => [
  `On ${dayOf({ capturedAt: at })} the relay had forgotten something about who has access, what ` +
    'a phone had collected, or the recovery card. This computer told it again, and the list ' +
    'here is the one that counts.',
  'That happens when a relay is restored from an older backup. It should always be the newest.',
  ...(calledOff
    ? [
        'It had gone back to a recovery card that is no longer good, and to ending sharing for ' +
          'everyone by it. This computer called that off again, so sharing goes on.',
      ]
    : []),
  ...(useLost
    ? [
        'Someone had used the recovery card, and the relay no longer knows that. Sharing will ' +
          'not end unless the card is used again.',
      ]
    : []),
  ...(card === 'works' ? ['The recovery card made last still works.'] : []),
  ...(card === 'unsure'
    ? [
        'If you have a recovery card, the relay may not know it either. Make a new one below to ' +
          'be sure, and throw the old one away.',
      ]
    : []),
]

/** The pointer to that note, at the top of the dashboard. */
export const DISAGREED_POINTER =
  'The relay had forgotten something about sharing, and this computer told it again. What that ' +
  'means is under Sharing check-ins, below.'

/**
 * What this computer knows of a card that ended sharing, when it saw no good one used (KV-352):
 * there was none, and the relay had `heard` so; or it may be `unheard` that one was called off
 * (review of #354); or one is good and this computer saw no use of it, with others void before it.
 */
export type NoGoodCard = 'heard' | 'unheard' | 'not-seen'

const PAIRED_AGAIN = 'To share again, everyone is paired again.'

/** Said of it once sharing is over. Each says only what this computer can tell. */
export const NO_GOOD_CARD: Record<NoGoodCard, string> = {
  heard:
    'As far as this computer knows, no recovery card was still good. The relay was most likely ' +
    'restored from an older backup, from before a card was called off, and ended sharing by that ' +
    `one. Whoever runs the relay can look into it. ${PAIRED_AGAIN}`,
  unheard:
    'A recovery card was cancelled here, but the relay did not confirm it. It most likely did not ' +
    `hear in time, and ended sharing by that card. ${PAIRED_AGAIN}`,
  'not-seen':
    'This computer did not see the recovery card made last being used. It may have been, while ' +
    'this computer was off or could not reach the relay. Or the relay was restored from an older ' +
    'backup, and ended sharing by a card that was no longer good: whoever runs it can look into ' +
    `that. ${PAIRED_AGAIN}`,
}

/** When one viewer's phone fetched check-ins, as the relay recorded it (KV-311). */
export interface FetchedShown {
  shareId: string
  /** Oldest first, inside the relay's window; null when the relay gave none to read. */
  times: number[] | null
  /** Whether the relay may have dropped older times: it keeps only its newest. */
  mayBeCut: boolean
}

/**
 * When each viewer's phone fetched check-ins, from the relay's record and never from what
 * a phone reports, or that it is not known. Never an empty list in place of not known,
 * which would say nobody fetched anything (#36's T1).
 */
export type FetchedNow =
  | { known: true; readAt: number; viewers: FetchedShown[] }
  | { known: false; words: string }

/** "Ana", "Ana and Ben", "Ana, Ben and Cy". */
const namesOf = (names: readonly string[]): string =>
  names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.slice(-1).join('')}`

/** Beside the pain note until who has access is known: never left as though nobody could. */
export const NOTE_ASKING = 'Checking who will be able to read this…'

/**
 * Who a person's pain note goes to, by the names they gave them (KV-355), or that this computer
 * cannot tell. `over` is that the relay last said a recovery card ended every share (KV-342).
 */
export type NoteReaders = { known: true; over: boolean; names: string[] } | { known: false }

/**
 * Who will be able to read a pain note, said to the person as they write it (KV-32; #36's T11).
 * Whoever sees the check-ins here always can, shared or not (review of #356): not "only" them,
 * which nobody can promise of a history that can be exported, or shared later. Once the relay
 * says sharing has ended the note is not sent, but that is its word alone: were it to stop
 * saying so, this note would go with the rest, so that is said too.
 */
export function noteLine(readers: NoteReaders): string {
  const here = 'Anyone who looks at the check-ins on this computer can read'
  if (!readers.known) {
    return (
      'This computer cannot tell whose phones this will be sent to. Anyone you share your pain ' +
      `note with may be able to read it. ${here} it too.`
    )
  }
  if (readers.names.length === 0) return `${here} what you write here.`
  const who = namesOf(readers.names)
  return readers.over
    ? `Sharing has ended, so this is not being sent to ${who} now. If sharing starts again, ` +
        `${who} will be able to read it. ${here} it too.`
    : `${who} will be able to read what you write here. ${here} it too.`
}

/**
 * When a person is shown the list, said to whoever reads the sharing section (KV-313):
 * after whose check-in, never to whom, since the app cannot tell who was at the computer
 * or who closed it. `whose` is "Pat's", or "this person's".
 */
export function offerLine(whose: string, { last, next, due }: OfferShown): string {
  const again = due
    ? `after ${whose} next check-in`
    : `after ${whose} first check-in from ${dayOf({ capturedAt: next })}`
  return last === null
    ? `This list is shown, without anyone asking, ${again}.`
    : `This list was last shown, and closed, after a check-in of ${whose} on ` +
        `${dayOf({ capturedAt: last })}. It is shown again ${again}.`
}

/** How many days of a phone's fetches the relay keeps. */
export const FETCHED_WINDOW_DAYS = DELIVERY_RETENTION_MS / (24 * 60 * 60 * 1000)

const dayAt = (at: number): string =>
  new Date(at).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' })
const timeAt = (at: number): string =>
  new Date(at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })

/**
 * The line under a viewer: when their phone last fetched something. "Fetched", which is
 * what the relay records (#224): not "looked", since it cannot see the app being opened,
 * nor "collected", which the dashboard uses for what the phone itself acknowledges.
 */
export function fetchedLine(name: string, { times }: Pick<FetchedShown, 'times'>): string {
  if (times === null) {
    return `The relay gave no usable record of ${name}'s phone, so when it last fetched check-ins is not known.`
  }
  const last = times.at(-1)
  return last === undefined
    ? `The relay has no record of ${name}'s phone fetching check-ins in the last ${String(FETCHED_WINDOW_DAYS)} days.`
    : `${name}'s phone last fetched check-ins on ${dayAt(last)} at ${timeAt(last)}.`
}

/** One listed since the relay was last asked: not known, and never left unsaid. */
export const fetchedNotAsked = (name: string): string =>
  `The relay has not said yet when ${name}'s phone last fetched check-ins, so it is not known.`

/** Every time, newest first, one line for each day here. */
export function fetchedDays(times: readonly number[]): string[] {
  const days: { day: string; at: string[] }[] = []
  for (const t of [...times].reverse()) {
    const day = dayAt(t)
    const same = days.at(-1)
    if (same?.day === day) same.at.push(timeAt(t))
    else days.push({ day, at: [timeAt(t)] })
  }
  return days.map(({ day, at }) => `${day}: ${at.join(', ')}`)
}

/** What the list of a viewer's times is called, and how many are in it. */
export const fetchedTitle = (name: string, times: readonly number[]): string =>
  `Each time ${name}'s phone fetched check-ins in the last ${String(FETCHED_WINDOW_DAYS)} days (${String(times.length)})`

export const FETCHED_CUT =
  `The relay keeps only the latest ${String(MAX_DELIVERIES_KEPT_PER_VIEWER)} times, so there ` +
  'may be earlier ones.'

/** What the times are and are not (#224, #36's T1), said once under the list. */
export const FETCHED_MEANS =
  "These times are the relay's own record, not something a phone reports. Each is when a " +
  'phone fetched something the relay had not given it before. They do not show how often ' +
  'anyone opened the app, one can be for check-ins the phone already had, and one can be ' +
  'a little off. If someone on this list runs the relay, they could change what it says.'

/**
 * The viewer kept for a pairing, as main keeps them: the name once it has passed
 * `checkName`, and the pain note. Kept once the person says yes, before the relay has
 * confirmed them, and never changed by a confirmation asked again (review of #299).
 */
export interface KeptViewer {
  name: string
  painNote: boolean
}

/** A pairing, as the screen shows it. */
export type PairingShown =
  | { step: 'none' }
  | { step: 'waiting'; pairing: string; expiresAt: number }
  | { step: 'joined'; pairing: string; expiresAt: number }
  /**
   * `kept`: the viewer already kept for this pairing, whose confirmation the relay has not
   * answered yet; null until the person says yes. Once kept, what is confirmed is them,
   * whatever the screen sends again, so the screen shows them, not its own fields.
   */
  | { step: 'code'; pairing: string; expiresAt: number; code: string; kept: KeptViewer | null }
  /** The relay took the viewer. They are on the list once it has been written. */
  | { step: 'confirmed' }
  | { step: 'closed'; words: string }

/** How the person can close a pairing (`device-pairing.ts`'s `PersonCloses`). */
export const PAIRING_CLOSES = ['cancelled', 'codes-differ', 'other-code'] as const
export type PairingCloses = (typeof PAIRING_CLOSES)[number]

/** What the person decided for the viewer whose code they compared. */
export interface ApprovalAsked {
  personId: string
  name: string
  painNote: boolean
}

/** Why a viewer was not kept, for the person to put right. */
export type ApprovalRefused = NameProblem | 'keys-held' | 'keys-removed'

/**
 * A pairing call's answer: the pairing as it now stands, or why the call was refused, in
 * words for the person. Every sharing call refuses this way (review of #291); only a call
 * the screen would never make, one malformed, throws.
 */
export type PairingResult = { ok: true; pairing: PairingShown } | { ok: false; words: string }

/**
 * As a pairing call, and `problem` says when the name or the keys are what to put right.
 * `kept`, once yes: the viewer as main kept them, for the screen to name.
 */
export type ApproveResult =
  | { ok: true; pairing: PairingShown; kept: KeptViewer }
  | { ok: false; problem: ApprovalRefused | null; words: string }

/**
 * A check-in's day, named in the zone it was taken in (KV-28): the day a new viewer's history
 * would begin. Here, so the page's approval screen and main's dialog name it alike.
 */
export function dayOf(at: { capturedAt: string; timeZone?: string }): string {
  const zone = knownZone(at.timeZone)
  return new Date(at.capturedAt).toLocaleDateString(undefined, {
    ...(zone === undefined ? {} : { timeZone: zone }),
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  })
}

/**
 * A removal's answer (KV-300): the share ended at the relay (`ended`), or kept as being
 * removed until the relay answers (`ended: false`); or why nobody was removed, in words.
 */
export type RemoveResult = { ok: true; ended: boolean } | { ok: false; words: string }

/**
 * Taking someone being removed off the list without the relay (review of #301): done, or
 * why not, in words.
 */
export type ForgetResult = { ok: true } | { ok: false; words: string }

/** Where the household's recovery card stands (KV-340), as the relay says. */
export type CardNow =
  /** No relay to ask, or one that does not know this computer: there is nothing to say of it. */
  | { step: 'not-set-up' }
  /** Not known, and said as that: never as there being no card. */
  | { step: 'unknown'; words: string }
  /** Nor will it be by asking again: this computer's own files will not open (review of #341). */
  | { step: 'cannot-ask'; words: string }
  /**
   * None, or one made. `unfinished`: the relay did not answer while one was being made here,
   * so it may have it, and nobody has its code until it is finished. It can be until the time
   * given; null when there is none to finish.
   */
  | { step: 'none' | 'made'; unfinished: number | null }
  /** One was used: every share ends at `endsAt`, unless it is cancelled here. */
  | { step: 'used'; at: number; endsAt: number }
  /** One ended every share, and this computer's place at the relay with them. */
  | { step: 'ended' }

/** What making a card, or cancelling one, came to, in words. Never the card's code. */
export interface CardResult {
  ok: boolean
  words: string
}

/** A moment, as the card's screens and main's dialog both say it. */
export const momentOf = (at: number): string => `${dayAt(at)} at ${timeAt(at)}`

/** That a card was used and when sharing ends, for the caregiver. */
export function cardUsedLine(
  { at, endsAt }: { at: number; endsAt: number },
  now: number = Date.now(),
): string {
  const used = `A recovery card was used on ${momentOf(at)}.`
  return now < endsAt
    ? `${used} Sharing ends for everyone on ${momentOf(endsAt)}, unless it is cancelled here.`
    : // Still shown as used only while the relay has not said more.
      `${used} Sharing was due to end for everyone on ${momentOf(endsAt)}. The relay has not ` +
        'said yet that it has.'
}

/** A step of setting up that may be refused in words. */
export type SetUpResult = { ok: true; status: SharingStatus } | { ok: false; words: string }

/**
 * Where one check-in stands with a viewer it is sent to (KV-304, #41):
 * - `collected`: their phone has it (the relay says they acknowledged it);
 * - `sent`: the relay holds it for them, and their phone has not collected it yet;
 * - `waiting`: not with the relay yet — not tried, or the relay not reached;
 * - `not-sendable`: too long to seal and send, so left out of what they are sent.
 */
export type DeliveryState = 'collected' | 'sent' | 'waiting' | 'not-sendable' | 'stuck'

/**
 * Why the relay is not posted to for one viewer (review of #305): it does not hold them
 * (422, or missing from its deliveries), their mailbox is full (507), it says they hold less
 * than before (a relay restored from an older backup, T21) or more than this device gave,
 * a recovery card ended every share (KV-342), or it refused the post for another reason.
 */
export type StuckWhy = 'not-held' | 'full' | 'behind' | 'ahead' | 'ended' | 'refused'

/**
 * Whether a check-in reached each viewer it is sent to, as the dashboard shows it under the
 * check-in: their names and states, never their keys. No viewers when it is sent to nobody.
 */
export interface CheckInDelivery {
  /** One for each viewer, by their share id (never their keys), which tells two of one name apart. */
  viewers: { shareId: string; name: string; state: DeliveryState; why?: StuckWhy }[]
  /** Since when the relay has gone unanswered, of the tries since it last answered; null while it answers. */
  unreachableSince: number | null
}

/** When `at` was, said with its day when that is not `now`'s (review of #305). */
function whenSaid(at: number, now: number): string {
  const then = new Date(at)
  const time = then.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
  if (then.toDateString() === new Date(now).toDateString()) return time
  const day = then.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })
  return `${time} on ${day}`
}

/** Why one viewer is not sent to, in the caregiver's words. */
function stuckWords(name: string, why: StuckWhy | undefined): string {
  switch (why) {
    case 'not-held':
      return `Not sent to ${name}: the relay does not know their phone, and did not take it back. If the relay was restored from a backup, it needs its newest one. If that does not help, remove ${name} and pair their phone again.`
    case 'behind':
      return `Not sent to ${name}: the relay says their phone has less than it said before, as a relay restored from an older backup would. It needs its newest one.`
    case 'ahead':
      return `Not sent to ${name}: the relay says their phone has more than this computer ever sent it, so nothing more is sent there.`
    case 'full':
      return `Not sent to ${name}: their mailbox at the relay is full. It empties as their phone collects, and this computer tries again on its own.`
    case 'ended':
      return `Not sent to ${name}: the relay says a recovery card ended sharing with everyone.`
    case 'refused':
    case undefined:
      return `Not sent to ${name}: the relay refused it. This computer tries again on its own.`
  }
}

/** What the dashboard says of `delivery`, one line for each viewer, for the caregiver. */
export function deliveryLines(delivery: CheckInDelivery, now: number = Date.now()): string[] {
  const since =
    delivery.unreachableSince === null
      ? ''
      : ` The relay has not been reached since ${whenSaid(delivery.unreachableSince, now)}; it is tried again on its own.`
  return delivery.viewers.map(({ name, state, why }) => {
    switch (state) {
      case 'collected':
        return `${name}'s phone has this check-in.`
      case 'sent':
        return `Sent for ${name}. Their phone has not collected it yet.`
      case 'waiting':
        return `Not sent to ${name} yet.${since}`
      case 'not-sendable':
        return `This check-in is too long to send, so ${name} is not sent it.`
      case 'stuck':
        return stuckWords(name, why)
    }
  })
}

/** Whose phones may have the check-ins about to be deleted here (KV-325). */
export interface OnPhones {
  /** False while this computer cannot read who has access, or what those who have were sent. */
  known: boolean
  names: string[]
}

/**
 * Which viewers' phones have deleted the check-ins deleted here (KV-325). One for each viewer
 * still sent to, whether or not anything was deleted.
 */
export interface DeletedThere {
  /** False while this computer cannot read who has access, or what those who have were sent. */
  known: boolean
  /** How many check-ins of theirs were deleted here. */
  deletions: number
  viewers: {
    shareId: string
    name: string
    /** Deleted here, and their phone has said it took the deletion. */
    done: number
    /** Deleted here, and may still be on their phone. */
    waiting: number
    /** Why the relay is not posted to for them, or null. */
    stuck: StuckWhy | null
  }[]
}

const checkIns = (n: number): string => (n === 1 ? '1 check-in' : `${String(n)} check-ins`)

/** One line the history section says, and the share it is about; null when it is about all. */
export interface DeletedLine {
  shareId: string | null
  line: string
}

/**
 * What the history section says of `deleted`, a line for each viewer with something to say.
 * "Says", since only the phone can: nothing here sees what is on it.
 */
export function deletedLines({ known, deletions, viewers }: DeletedThere): DeletedLine[] {
  if (deletions === 0) return []
  if (!known) {
    return [
      {
        shareId: null,
        line: 'This computer cannot tell just now whose phones still have the check-ins deleted here.',
      },
    ]
  }
  return viewers.flatMap(({ shareId, name, done, waiting, stuck }) => {
    if (waiting > 0) {
      const them = waiting === 1 ? 'it' : 'them'
      const then =
        stuck === null
          ? `The phone deletes ${them} when it next collects from the relay.`
          : stuckWords(name, stuck)
      return [{ shareId, line: `${checkIns(waiting)} deleted here may still be on ${name}'s phone. ${then}` }]
    }
    if (done === 0) return []
    const those = done === 1 ? 'check-in' : checkIns(done)
    return [{ shareId, line: `${name}'s phone says it has deleted the ${those} deleted here that it was sent.` }]
  })
}

/**
 * What a deletion does to the phones that may have these check-ins, said before it is made;
 * null when none does.
 */
export function deletedThereToo(names: readonly string[]): string | null {
  if (names.length === 0) return null
  const one = names.length === 1
  const phones = one ? `${namesOf(names)}'s phone` : `the phones of ${namesOf(names)}`
  return (
    `What was sent to ${phones} is deleted there too, when ${one ? 'it' : 'each'} ` +
    'next collects from the relay. Until then it is still there, and what has been seen ' +
    'cannot be unseen.'
  )
}
