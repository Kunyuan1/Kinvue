import { shareSetStart } from '@kinvue/core/share'
import type { SessionRecord } from '@kinvue/core/session/types'
import { isObject, type Keys, REFUSED } from '@kinvue/core/sync/protocol'
import type { CardStanding } from '@kinvue/core/sync/card'
import type {
  AccessNow,
  NoteReaders,
  ApproveResult,
  CardNow,
  CardResult,
  FetchedNow,
  ForgetResult,
  KeptViewer,
  NoGoodCard,
  OfferShown,
  PairingResult,
  PairingShown,
  RemoveResult,
  SetUpResult,
  SharingStatus,
} from '../shared/sharing'
import { dayOf, momentOf, PAIRING_CLOSES } from '../shared/sharing'
import { type AccessShownStore, offersIn } from './access-shown'
import type { DeviceKeyStore, DeviceKeysStatus } from './device-keys'
import {
  createDevicePairing,
  type DevicePairing,
  type PairingState,
  viewersAtRelay,
} from './device-pairing'
import {
  APPROVAL_PROBLEM,
  type ApprovedViewer,
  type CardMade,
  type CardsKept,
  type ViewersStatus,
  type ViewerStore,
} from './device-viewers'
import type { DeviceSigner } from './envelope-seal'
import type { OpenedPlace } from './card-place'
import type { OutboxStore } from './outbox'
import { noteUse } from './card-agrees'
import { fetchedIn } from './fetched'
import { cardStandingOf, type MadeCard, makeCard, UNFINISHED_MS } from './recovery-card'
import { createCallQueue } from './call-queue'
import type { RelayAddressStatus, RelayAddressStore } from './relay-address'
import {
  addressProblem,
  type CancelledCard,
  endedByCard,
  enrolledBy,
  enrolWords,
  errorOf,
  type RelayAnswer,
  type RelayClient,
} from './relay-client'
import type { StartAgain } from './set-aside'
import { type Answer, type Confirm, type Confirmation, notConfirmed } from './confirmation'

/**
 * The check-in device's sharing, joined up in the main process (KV-290). Each part was
 * built and tested on its own: the keys (KV-280, KV-288), the relay client (KV-282), the
 * pairing (KV-283) and the list of viewers (KV-286). This makes them work as one, in the
 * order ARCHITECTURE.md decided, for the screen (#40) to drive over IPC.
 *
 * - **Not offered where it may not be.** Where the operating system holds no key, or its key
 *   is not on disk yet, nothing is made or sent (KV-231). Where more than one person takes
 *   readings, sharing waits for the screen's lock of each person's own (KV-18, T2). Each
 *   step asks again, so a second person added mid-setup stops it.
 * - **The keys are made at the start of setting up** (KV-280): when the relay's address is
 *   first kept, not in the moment before the relay hears of them.
 * - **The relay's address changes only while nobody has access**, nor anyone is being
 *   removed. A viewer kept here is a viewer at one relay; moving relays is starting again.
 *   Someone being removed at a relay gone for good can be taken off without it, once the
 *   person confirms (`forget`; review of #301), so the device is not held to that relay.
 * - **Keys that will never open are set aside, once the person confirms** (KV-357), with the
 *   list, the outbox and the address, in one folder: each belongs to the device those keys
 *   made it. It ends nobody's share, which nothing here can sign for any more, and every
 *   word it is offered with says so.
 * - **A viewer is kept before the confirmation is sent** (KV-286): kept pending, then the
 *   pairing confirmed, then marked confirmed once the relay took it, or dropped once it is
 *   known it did not. Whatever a pairing call comes to is settled on the list straight away.
 * - **Viewers pending or being removed are settled whenever the relay is asked where
 *   sharing stands**, against its viewers (KV-286, KV-300). Pending: listed is confirmed,
 *   not listed is dropped. Being removed: listed is asked to end again, so a status can send
 *   the relay a DELETE, and not listed is taken off. No answer leaves both to be asked
 *   again. The pairing still open is left alone: its confirmation may yet land.
 * - **Removing someone needs only the list** (KV-300; review of #301), not everything
 *   setting up does: see `relayToAsk`.
 * - **Whoever signs stays here.** The client and its signer are made in this module, and
 *   handed only to the outbox's sender in the main process (`relayToSend`, KV-304), never
 *   past IPC; what leaves for the page is `shared/sharing.ts`'s, words and states only.
 * - **The recovery card's code goes to the card's own window, never the page** (KV-340): the
 *   caller gives the `open` that makes it, and the page is told only how it went. Making,
 *   replacing and cancelling one are confirmed as the rest are, and gated as removing is, on the
 *   keys and an address alone: each is about ending shares, not adding one.
 * - **One call at a time**, so settling the list never runs beside a confirmation.
 * - **Keeping a relay and approving a viewer are confirmed first** (KV-296), in a dialog
 *   the page cannot answer, showing what will be kept from this module's own copy: the
 *   address as parsed; the person's name from the history, the viewer's name as the list
 *   keeps it, the pain note and the code. The caller gives the `confirm` that asks, so a
 *   call cannot keep either without one. The queue waits while it is asked, so nothing
 *   kept changes between the question and the answer; the question ends by itself, so the
 *   queue is not held for ever (review of #297). An approval answered with anything but
 *   yes closes its pairing.
 *
 * Takes the stores and a way to connect rather than building them, so it is tested in
 * plain node with stand-ins.
 */

export interface SharingOptions {
  keys: DeviceKeyStore
  viewers: ViewerStore
  relay: RelayAddressStore
  /** The outbox's file, moved out of the way with the rest when sharing starts again (KV-357). */
  outbox: Pick<OutboxStore, 'load' | 'setAside' | 'putBack'>
  /** Where those files go, and whether that is still being got over (KV-357). */
  again: StartAgain
  /** When each person was last shown who can see their check-ins (KV-313). */
  shown: AccessShownStore
  /** The people who take readings here, never the demo: the history's `people()`. */
  people(): Promise<ReadonlyArray<{ id: string; name: string | null }>>
  /**
   * A person's check-ins: the history's `list`. Read once, at approval, for the day a new
   * viewer's history would begin, which main's dialog states (review of #299).
   */
  sessions(personId: string): Promise<readonly SessionRecord[]>
  /**
   * A client for the relay at `address`, signing with `signer`, for what the page asks or
   * for the outbox: each is held to its own limit on how often it asks (KV-311).
   */
  connect(address: string, signer: DeviceSigner, asker: Asker): RelayClient
  /** A pairing over `client`; `createDevicePairing` unless a test stands one in. */
  pair?(client: RelayClient): DevicePairing
  /** This computer's clock, in milliseconds. */
  now?(): number
}

/**
 * What a request to the relay is for, each with a limit of its own (KV-311), so one cannot
 * use up another's (review of #312): a removal must not wait behind what else the page asks
 * (T1), nor a pairing, whose stall is timed (`REVEAL_WAIT_MS`), nor a check-in being sent.
 */
export type Asker = 'page' | 'pairing' | 'removal' | 'outbox'

/** Which shares a list is of, to tell whether it has changed. */
const sharesOf = (list: readonly ApprovedViewer[]): string => list.map((v) => v.shareId).join(' ')

/**
 * How long `status`'s read of the relay's viewers may stand in for `fetched`'s own: the time
 * from one answer reaching the screen to its next question, with room for settling a viewer.
 */
const STATUS_READ_FOR_MS = 10 * 1000

/**
 * How many of the page's calls may wait at once. The screen makes one or two at a time, and
 * shares `status` and `poll`; past this, a page is asking without end, and is refused.
 */
export const MOST_CALLS_WAITING = 8

export interface Sharing {
  /** Where sharing stands. Asks the relay once one is set up, and settles pending viewers. */
  status(): Promise<SharingStatus>
  /**
   * Keeps the relay's address, making the device's keys first if there are none. A new
   * address is confirmed with `confirm` first (KV-296); the one kept, typed again, is not.
   */
  setRelay(typed: unknown, confirm: Confirm): Promise<SetUpResult>
  /** Enrols this computer with the household's one-time token. */
  enrol(token: unknown): Promise<SetUpResult>
  /**
   * Who has access: the confirmed viewers, or that this computer cannot tell. With when each
   * person was last shown it, and whether it is due to be shown them again (KV-313).
   */
  access(): Promise<AccessNow>
  /**
   * Who `personId`'s pain note goes to (KV-355), read from the list alone, so nothing else that
   * cannot be read makes it "cannot tell" (review of #356).
   */
  noteReaders(personId: string): Promise<NoteReaders>
  /**
   * That `personId` has been shown who can see their check-ins (KV-313), now. Kept only if
   * it was to be shown them now, by main's own reckoning and not the page's (`show`, review
   * of #314), and never for someone nobody is listed for. Throws when it could not be kept,
   * or who is listed or when they last checked in cannot be told: the list is then shown
   * again after their next check-in.
   */
  accessShown(personId: string): Promise<void>
  /**
   * When each viewer's phone fetched check-ins (KV-311), read from the relay and never
   * written here: it is the most revealing record there is (#36). Gated as removing is, on
   * the list, the keys and an address, since who to remove is what it is for (T1). The first
   * asked after a `status` is of the answer that read. Asked again while the relay is being
   * asked, of the same list, it is the same answer.
   */
  fetched(): Promise<FetchedNow>
  /** The pairing as it stands, asking nothing. */
  pairing(): PairingShown
  /** Opens a pairing, where sharing is ready here. */
  open(): Promise<PairingResult>
  /** Reads the relay and moves the pairing on: every few seconds while one is open. */
  poll(): Promise<PairingResult>
  /**
   * The person's yes to the codes matching, with who is shared, under what name. Confirmed
   * with `confirm` before the viewer is kept (KV-296); asked again for the same pairing,
   * once kept, it keeps nothing new and asks nothing.
   */
  approve(asked: unknown, confirm: Confirm): Promise<ApproveResult>
  /** The person closing the pairing: cancelled, the codes differ, or only the phone has one. */
  close(reason: unknown): Promise<PairingResult>
  /**
   * Ends a confirmed viewer's share (KV-300, #45), by their share id. Confirmed with
   * `confirm` first, then kept as being removed, so nothing more is sent to them, before
   * the relay is asked; taken off the list once the relay has ended the share or does not
   * hold them. With no answer they stay being removed, settled at the next status; asked
   * again for one already being removed, the relay is asked again and nothing is asked.
   */
  remove(asked: unknown, confirm: Confirm): Promise<RemoveResult>
  /**
   * Takes someone being removed off the list without the relay having ended their share
   * (review of #301), by their share id, once `confirm` says yes: the way out when the
   * relay is gone for good, so the device is not held to it. Only for someone being removed.
   */
  forget(asked: unknown, confirm: Confirm): Promise<ForgetResult>
  /**
   * Takes everyone off the list, once the relay says again that a recovery card ended every share
   * and `confirm` says yes (KV-342). The person's to do, not the relay's word's: a relay that lied
   * could otherwise have the list of who holds their check-ins gone.
   */
  clearEnded(confirm: Confirm): Promise<ForgetResult>
  /**
   * Starts sharing again from the beginning, where the device's keys will never open (KV-357),
   * once `confirm` says yes: every file of sharing's is set aside, never deleted, or none is.
   */
  startAgain(confirm: Confirm): Promise<SetUpResult>
  /**
   * Puts back what a start-again moved that stopped part way, as when the app was ended in the
   * middle of one: asked as the app starts. Never throws; one that fails is tried again before
   * the next start-again, and as the app next starts.
   */
  undoUnfinished(): Promise<void>
  /** Closes the note that the relay disagreed with this computer (KV-351). */
  closeDisagreed(): Promise<void>
  /**
   * Where the recovery card stands, asked of the relay (KV-340). Not queued, as `fetched` is
   * not; asked again while it is being asked, it is the same answer.
   */
  card(): Promise<CardNow>
  /**
   * Makes a recovery card, in the place of the one there is, once `confirm` says yes, and has
   * the place `open` gave show it: the only time anyone sees its code. The place is opened first,
   * so one that cannot be costs no card (review of #341). With no answer from the relay the same
   * card is kept in memory, and asked for again it is that one, with nothing more to confirm
   * (review of #333).
   */
  makeCard(confirm: Confirm, open: OpenCard): Promise<CardResult>
  /** Cancels the use of a card, once `confirm` says yes: every share goes on, and it is void. */
  cancelCard(confirm: Confirm): Promise<CardResult>
  /**
   * Runs `act` only while `personId` has no viewer kept here, confirmed or pending, and in
   * the same turn as asking (review of #291), so no approval for them lands between the
   * two. A person who has one is not removed until each share is ended (`remove`), being
   * removed counting as had until the relay has answered. `holds` is
   * true when they have one and null when the list cannot be told; `act` did not run.
   */
  whileNoViewers<T>(personId: string, act: () => Promise<T>): Promise<WhileNoViewers<T>>
  /**
   * The relay the outbox's entries are posted to (KV-304), or null when there is none to
   * ask now: for the sender in the main process only. Gated as removing is (`relayToAsk`),
   * on what posting needs — the keys and an address that is one — so a viewer already
   * approved goes on being sent to when a second person is added, or the history will not
   * open; the screen's gates are for approving someone new. Not queued: a post never waits
   * on the screen's calls, nor they on it. `later` while the address or the keys are kept
   * but cannot be read just now; null when either is not kept.
   */
  relayToSend(): Promise<RelayClient | 'later' | null>
}

/** Opens somewhere the page cannot read, to show a card in. */
export type OpenCard = () => Promise<OpenedPlace>

/** Whether the relay kept here can be asked now. */
type RelayNow =
  | { step: 'ready'; address: string; signer: DeviceSigner }
  /** No relay was ever kept, or no keys were made to ask one with. */
  | { step: 'none' }
  /** The files are there and will not open yet: locked, or a key store slow to start. */
  | { step: 'later' }
  /** Nor will they later, on their own: said in words. */
  | { step: 'cannot'; words: string }

export type WhileNoViewers<T> = { done: true; value: T } | { done: false; holds: true | null }

const NOT_OFFERED: Record<'no-key-store' | 'not-yet' | 'more-than-one', string> = {
  'no-key-store':
    'This computer keeps no key for the app, so it does not share. Check-ins stay on this ' +
    'computer.',
  'not-yet':
    "The operating system's key is not saved yet, so sharing cannot be set up. Try again in " +
    'a minute.',
  'more-than-one':
    'More than one person takes readings on this computer, so sharing is not offered here ' +
    'yet: each person would need a lock of their own on it first.',
}

/**
 * What could not be read just now, here and in the two below, is either the file, which the next
 * asking may read, or the key store, which answers once a run (KV-378): so each says to open
 * Kinvue again where asking has not helped (review of #384).
 */
function keysWords(status: DeviceKeysStatus): string {
  if (status === 'lost') return "This computer's sharing keys will not open any more."
  return status === 'locked'
    ? "This computer's sharing keys could not be read just now. They are kept. If this " +
        'goes on, close Kinvue and open it again.'
    : "This computer's sharing keys will not open here. They are kept as they are, and " +
        'sharing cannot be set up over them.'
}

/** The keys will never open (KV-357): what that stops, and how it comes about. */
const KEYS_LOST =
  "This computer's sharing keys will not open any more, so nothing is sent from here, and " +
  'nobody can be given access or have it ended from here. That can happen when a password is ' +
  "reset, when Kinvue's files are copied from another computer, or when a file is damaged."

const NOT_LOST =
  "This computer's sharing keys are not known to be lost, so nothing was set aside. Ask again " +
  'where sharing stands.'

/**
 * Lost when it was offered, and open by the time the person said yes (review of #358). Opened
 * again rather than gone on with: the list, the address or the outbox may have been read as
 * unreadable while the keys were, which is kept to until the app ends, and sending gave up when
 * there was nothing to seal with, until something next asks for it.
 */
const KEYS_BACK =
  "This computer's sharing keys open again, so nothing was set aside. Close Kinvue and open it " +
  'again to go on sharing as before.'

const NOT_READ_FOR_ASIDE =
  "Some of sharing's files could not be read just now, so nothing was set aside. Try again in a " +
  'moment.'

const NOT_ALL_ASIDE =
  'Not every file could be set aside, so sharing has not started again here, and the files are ' +
  'back where they were. Try again in a moment.'

/** Some of the files are in a folder of their own, and could not be put back from it. */
const NOT_PUT_BACK =
  'Starting sharing again stopped part way, and some of its files could not be put back. Nothing ' +
  'was deleted: they are kept on this computer. Close Kinvue and open it again, which tries again.'

function viewersWords(status: ViewersStatus): string {
  return status === 'locked'
    ? 'The list of who has access could not be read just now, so this computer cannot tell ' +
        'who has access. It is kept. If this goes on, close Kinvue and open it again.'
    : 'The list of who has access will not open here, so this computer cannot tell who has ' +
        'access. It is kept as it is.'
}

function addressWords(status: RelayAddressStatus): string {
  return status === 'locked'
    ? "The relay's address could not be read just now. It is kept. If this goes on, close " +
        'Kinvue and open it again.'
    : "The relay's address will not open here. It is kept as it is, and not replaced."
}

const HISTORY_WORDS =
  'The history will not open here, so this computer cannot tell who takes readings on it, ' +
  'and sharing cannot be set up.'

/** An approval whose history could not be read: the day it would begin cannot be stated. */
const HISTORY_UNREAD_FOR_APPROVAL =
  'Where their history would begin could not be worked out just now, so nobody was added.'

const RELAY_HELD =
  'The relay cannot be changed while anyone has access from this computer, or is being ' +
  'removed: they are viewers at the relay it has now. Remove them first, under Who has access.'

const NOT_ENDED =
  'The relay does not say now that a recovery card ended sharing, so the list was not cleared. ' +
  'Remove people one at a time, under Who has access.'

/**
 * Its silence is not that (review of #343). Gone for good, it can never say sharing ended, and
 * removing each person, then taking them off the list without it, is the way to an empty list.
 */
const NOT_ANSWERED =
  'The relay did not answer, so the list was not cleared. Try again. If the relay is gone for ' +
  'good, remove people one at a time, under Who has access.'

const LIST_HELD =
  'Clear the list of who had access first. A new enrolment starts with nobody, and everyone on ' +
  'the list would still be shown as having access.'

/** The relay not asked, not answering, or not saying it: never told as nobody fetching. */
const FETCHED_UNKNOWN =
  "The relay could not say just now when each phone last fetched check-ins, so it is not " +
  'known here.'

const NO_CODE = 'There is no code to compare yet. Wait for the phone to show one.'

const NOT_ENDING =
  'Only someone being removed can be taken off this list without the relay. Remove them first.'

const PAIRING_OPEN =
  'A pairing is open. Close it before changing the relay, so the phone is not left waiting ' +
  'at the old one.'

const NOT_READY = 'Sharing is not set up on this computer yet, so a pairing cannot be opened.'

/** A removal asked for someone not on the list now: removed already, or never there. */
const NOT_LISTED = 'That is not someone on the list of who has access now, so nobody was removed.'

/** For a relay kept here that this computer cannot ask: its keys or address will not open yet. */
const CARD_NOT_ASKED =
  'This computer cannot ask the relay about the recovery card just now, so whether there is one ' +
  'is not known here.'

const CARD_CANNOT_ASK = 'So whether there is a recovery card is not known here.'

const CARD_ENDED = 'A recovery card has ended sharing with everyone, so there is nothing to do here.'

const CARD_UNKNOWN =
  'The relay could not say just now whether there is a recovery card, so it is not known here.'

const CARD_NO_RELAY = 'There is no relay to ask just now, so nothing was changed.'

const CARD_NO_WINDOW =
  'The window for the card could not be opened, so none was made. One made before still works.'

const CARD_PRINTING =
  'The card made before is still being printed, so no new one was made, and that one still ' +
  'works. Finish or cancel printing it, or close its window, and then make the new one.'

const CARD_NOT_FINISHED =
  'The window for the card could not be opened, so nobody has its code yet. Finish making it ' +
  'soon, and before closing Kinvue: until then, count on no card.'

const CARD_USED =
  'A recovery card has been used, and sharing is due to end for everyone. Cancel that before ' +
  'making another.'

/** What making a card came to, once the relay was asked; a card made is said by `makeCard`. */
const CARD_NOT_MADE: Record<Exclude<MadeCard['outcome'], 'made'>, string> = {
  'in-use': CARD_USED,
  changed: 'Another recovery card was made in the meantime, and it still works. This one was not made.',
  unreachable:
    'The relay did not answer, so it may or may not have the new card. Finish making it soon, ' +
    'and before closing Kinvue: until then, count on no card.',
  refused: 'The relay refused the card, so none was made.',
}

const CARD_NOT_KEPT =
  'This computer could not write down that a card is being made, so the relay was not asked for ' +
  'one. Try again.'

const CARD_NOT_WRITTEN =
  'The card was made, but this computer could not write that down, so its code is not shown and ' +
  'nobody has it. Make another in its place.'

/** How long a cancel waits for this computer to write it down before the relay is asked. */
export const WRITE_FIRST_MS = 2_000

/** Thrown to stop a card being made when that could not be written here first. */
class CardNotKept extends Error {}

const CARD_CANCEL: Record<CancelledCard['outcome'], string> = {
  cancelled:
    'Cancelled. Sharing goes on, and the card that was used no longer works. Make a new one to ' +
    'have one.',
  'not-used': 'No recovery card is in use now, so there was nothing to cancel.',
  changed: 'Another recovery card is in use than the one asked about. Nothing was cancelled.',
  unproven:
    'The relay says a recovery card was used, and could not show that it was, so nothing was ' +
    'cancelled. Whoever runs the relay can look into it.',
  unreachable:
    'The relay did not answer, so this may not be cancelled yet, and sharing may still end. Try ' +
    'again.',
  refused: 'The relay refused, so this is not cancelled yet, and sharing still ends. Try again.',
}

/** What can be said, with sharing over, of a card that was not good; null when one was seen used. */
function noGoodCardOf(cards: CardsKept, address: string | null): NoGoodCard | null {
  // Of the relay that says so: another's cards did nothing there (second review of #354).
  const gone = cards.void.filter((v) => v.address === address)
  const current = cards.current?.address === address ? cards.current : null
  if (gone.length === 0 || cards.making?.address === address) return null
  if (current !== null) return current.usedAt === null ? 'not-seen' : null
  return gone.some((v) => !v.told) ? 'unheard' : 'heard'
}

/** The relay's answer about the card, as the page is told it: never the card's key. */
function cardNowOf(answer: RelayAnswer | null, unfinished: number | null): CardNow {
  const standing = cardStandingOf(answer)
  if (standing !== null) {
    const { card, use } = standing
    if (use !== null) return { step: 'used', at: use.at, endsAt: use.endsAt }
    return { step: card === null ? 'none' : 'made', unfinished }
  }
  if (endedByCard(answer)) return { step: 'ended' }
  if (answer?.status === 401 && errorOf(answer.body) === REFUSED.notEnrolled) return { step: 'not-set-up' }
  return { step: 'unknown', words: CARD_UNKNOWN }
}

/** For a relay or a key, the codes differing is not an answer the box offers: a no. */
const refused = (
  kind: Exclude<Confirmation['kind'], 'key'>,
  answer: Exclude<Answer, 'yes'>,
): string =>
  notConfirmed(kind, answer === 'codes-differ' ? 'no' : answer)

/** A pairing's state as the screen is shown it: never the viewer's keys. */
/**
 * Built field by field (review of #291), so a field added to a pairing's state, such as a
 * key, reaches the page only when it is added here on purpose.
 */
function shown(state: PairingState, kept: KeptViewer | null): PairingShown {
  switch (state.step) {
    case 'none':
      return { step: 'none' }
    case 'waiting':
    case 'joined':
      return { step: state.step, pairing: state.pairing, expiresAt: state.expiresAt }
    case 'code':
      return { step: 'code', pairing: state.pairing, expiresAt: state.expiresAt, code: state.code, kept }
    case 'confirmed':
      return { step: 'confirmed' }
    case 'closed':
      return { step: 'closed', words: state.words }
  }
}

/**
 * What a call comes to, or its refusal in words (review of #291). What the pairing, the
 * stores and `ready` throw is written for the person, so it is said, not passed on as
 * Electron's "Error invoking remote method".
 */
async function inWords<R>(run: () => Promise<R>): Promise<R | { ok: false; words: string }> {
  try {
    return await run()
  } catch (err) {
    return { ok: false, words: err instanceof Error ? err.message : String(err) }
  }
}

/** Where sharing stands before the relay is asked, or what it would be asked with. */
type Local =
  /** `settable`: what stands in the way is the address kept, which a new one replaces. */
  | { ready: false; status: SharingStatus; settable?: true }
  | { ready: true; address: string; signer: DeviceSigner }

export function createSharing(options: SharingOptions): Sharing {
  const { keys, viewers, relay, outbox, again, people, sessions, connect, shown: dates } = options
  const now = options.now ?? Date.now
  const pair = options.pair ?? ((client: RelayClient) => createDevicePairing({ client }))
  const queue = createCallQueue(MOST_CALLS_WAITING)
  /**
   * The last call queued, when it is one a caller may share. Asked again before anything
   * else is queued, `status` and `poll` answer with the one waiting or running rather than
   * queue another (review of #291): #40 polls every few seconds, and against a slow relay
   * those would otherwise pile up and then run one after another.
   */
  let shareable: { kind: 'status' | 'poll'; answer: Promise<unknown> } | null = null

  /** When this person's latest check-in was taken, or null for none. Throws if it cannot be read. */
  const latestCheckIn = async (personId: string): Promise<string | null> =>
    (await sessions(personId)).reduce<string | null>(
      (latest, { capturedAt: at }) =>
        latest === null || Date.parse(at) > Date.parse(latest) ? at : latest,
      null,
    )

  /**
   * Where showing each person on `list` stands. The history is read only for someone the
   * list is due for. One that cannot be read leaves them due and not yet shown, and who has
   * access is still answered: removing someone needs only the list (KV-300).
   */
  const offers = async (list: readonly ApprovedViewer[]): Promise<OfferShown[]> => {
    const last = await dates.read()
    const at = now()
    const latest = new Map<string, string | null>()
    for (const { personId, due } of offersIn(list, last, () => null, at)) {
      if (!due) continue
      try {
        latest.set(personId, await latestCheckIn(personId))
      } catch (err) {
        console.error('The history could not be read, so the list of who has access waits.', err)
      }
    }
    return offersIn(list, last, (id) => latest.get(id) ?? null, at)
  }

  /** One call at a time: settling the list never runs beside a confirmation. */
  const exclusive = <T>(work: () => Promise<T>): Promise<T> => {
    shareable = null
    return queue.add(work)
  }

  /**
   * As `exclusive`, but run next, whatever else waits: ending someone's access, which the
   * page must not be able to hold up with a backlog of its own (T1, T8; review of #312).
   */
  const next = <T>(work: () => Promise<T>): Promise<T> => {
    shareable = null
    return queue.next(work)
  }

  /**
   * Removals waiting or running, by what is asked and of whom. Asked again meanwhile, one is
   * the same call: finishing a removal asks the person nothing, so without this a page could
   * queue it without end, ahead of the next person removed (review of #312).
   */
  const ending = new Map<string, Promise<unknown>>()
  const endingOnce = <T>(what: string, work: () => Promise<T>): Promise<T> => {
    const already = ending.get(what)
    if (already !== undefined) return already as Promise<T>
    const answer = next(work).finally(() => ending.delete(what))
    ending.set(what, answer)
    return answer
  }

  /** As `exclusive`, answered by the same call already queued when nothing came after it. */
  const sharedOrQueued = <T>(kind: 'status' | 'poll', work: () => Promise<T>): Promise<T> => {
    if (shareable?.kind === kind) return shareable.answer as Promise<T>
    const answer: Promise<T> = queue.add(work).finally(() => {
      if (shareable?.answer === answer) shareable = null
    })
    shareable = { kind, answer }
    return answer
  }

  /**
   * The clients for the address kept, made once for it: what the page asks, and removals,
   * each on its own limit. The pairing has a third, and lives here with them.
   */
  let current: {
    address: string
    client: RelayClient
    removal: RelayClient
    pairing: DevicePairing
  } | null = null
  /** The outbox's client, apart from the page's so that each has its own limit (KV-311). */
  let sending: { address: string; client: RelayClient } | null = null
  /** The relay being asked who fetched, and of which shares, for anyone who asks meanwhile. */
  let fetching: { of: string; answer: Promise<FetchedNow> } | null = null
  /** What `status` last read of the relay's viewers, until `fetched` uses it. In memory only. */
  let statusRead: { address: string; of: string; answer: RelayAnswer | null; at: number } | null = null
  /** The recovery card's standing being asked, for anyone who asks meanwhile (KV-340). */
  let askingCard: Promise<CardNow> | null = null
  /**
   * A card known to have been used, by the relay's last word on it (review of #341): said again
   * while the relay is silent or cannot be asked, since the 72 hours run either way. In memory
   * only, so an app opened while the relay is silent does not know of it.
   */
  let cardUsed: Extract<CardNow, { step: 'used' }> | null = null
  /** Counted up as a card is made or cancelled: what was asked before then is out of date. */
  let cardTurns = 0
  /**
   * A card the relay did not answer for, and how to ask with that same one. In memory only, as
   * its code is, so it goes with the app, and for `UNFINISHED_MS` at most: nobody may come back
   * to it, and it is a code that ends every share (review of #341).
   */
  let unfinished: {
    address: string
    again: () => Promise<MadeCard>
    /** When it is let go of. */
    until: number
    timer: ReturnType<typeof setTimeout>
  } | null = null
  /** Lets go of an unfinished card, and with it the last copy here of its code. */
  const letGo = (): void => {
    if (unfinished !== null) clearTimeout(unfinished.timer)
    unfinished = null
  }
  /** The unfinished card for the relay at `address`, while it is kept. */
  const toFinish = (address: string): typeof unfinished => {
    // By the clock too: a timer stands still while the computer sleeps.
    if (unfinished !== null && now() >= unfinished.until) letGo()
    return unfinished?.address === address ? unfinished : null
  }
  /** A card was made or cancelled, or may have been: nobody is given an answer from before. */
  const cardTurned = (): void => {
    cardTurns += 1
    askingCard = null
  }
  /** The viewer kept for the pairing open now, until it is confirmed or dropped. */
  let shareId: string | null = null
  /** Who that is, as kept: shown on the code step, so the screen cannot show other fields. */
  let keptAs: KeptViewer | null = null

  /** Where sharing stands here, from the stores and the people alone. Never throws. */
  const local = async (): Promise<Local> => {
    const k = await keys.load()
    if (k === 'no-key-store' || k === 'not-yet') {
      return { ready: false, status: { step: 'not-offered', why: k, words: NOT_OFFERED[k] } }
    }
    if (k === 'lost') {
      return { ready: false, status: { step: 'will-not-open', words: KEYS_LOST, startAgain: true } }
    }
    if (k === 'locked' || k === 'unreadable' || k === 'unread') {
      return { ready: false, status: { step: 'will-not-open', words: keysWords(k) } }
    }
    let others: number
    try {
      others = (await people()).length
    } catch {
      return { ready: false, status: { step: 'will-not-open', words: HISTORY_WORDS } }
    }
    if (others > 1) {
      const why = 'more-than-one'
      return { ready: false, status: { step: 'not-offered', why, words: NOT_OFFERED[why] } }
    }
    const v = await viewers.load()
    if (v !== 'ready') {
      return { ready: false, status: { step: 'will-not-open', words: viewersWords(v) } }
    }
    const r = await relay.load()
    if (r !== 'none' && r !== 'ready') {
      return { ready: false, status: { step: 'will-not-open', words: addressWords(r) } }
    }
    const address = relay.address()
    const signer = keys.signer()
    if (address === null || signer === null) {
      const startedAgain = await again.underWay()
      return { ready: false, status: { step: 'no-relay', ...(startedAgain && { startedAgain }) } }
    }
    // Kept by a build whose rule for an address was not this one's: said, not thrown. A new
    // one replaces it only while nobody has access (review of #291), so it says which.
    const problem = addressProblem(address)
    if (problem !== null) {
      if (anyoneKept()) {
        const words = `${problem} ${RELAY_HELD}`
        return { ready: false, status: { step: 'will-not-open', words } }
      }
      const words = `${problem} Set the relay's address again.`
      return { ready: false, status: { step: 'will-not-open', words }, settable: true }
    }
    return { ready: true, address, signer }
  }

  /**
   * Puts back every file a start-again moved and did not finish (second review of #358), so that
   * all four are here or none is. Half of them gone would have to be read rightly by all that
   * reads any: the outbox begun again from the list, keys that open after all with no relay.
   * The list before the outbox, so that no fill for nobody meets the outbox back. Whether all
   * were; never throws.
   */
  const undo = async (): Promise<boolean> => {
    try {
      for (const folder of await again.unfinished()) {
        await keys.putBack(folder)
        await viewers.putBack(folder)
        await relay.putBack(folder)
        await outbox.putBack(folder)
        await again.undone(folder)
      }
      return true
    } catch (err) {
      console.error('Files set aside to start sharing again could not all be put back.', err)
      return false
    }
  }

  /** Whether anyone is kept here, confirmed or pending: a viewer at the relay kept now. */
  const anyoneKept = (): boolean =>
    (viewers.list()?.length ?? 0) + (viewers.pending()?.length ?? 0) > 0

  /** Whether the relay last said, to a `status`, that a recovery card ended every share (KV-342). */
  let sharingOver = false

  /** Whether a pairing is open at the relay: waiting, joined, or showing a code. */
  const pairingOpen = (): boolean => {
    const step = current?.pairing.state().step
    return step === 'waiting' || step === 'joined' || step === 'code'
  }

  /** The client for `address`, made once; a new address starts a new one. */
  const clientFor = (address: string, signer: DeviceSigner): RelayClient => {
    if (current === null || current.address !== address) {
      current = {
        address,
        client: connect(address, signer, 'page'),
        removal: connect(address, signer, 'removal'),
        pairing: pair(connect(address, signer, 'pairing')),
      }
      shareId = null
      keptAs = null
    }
    return current.client
  }

  /**
   * Viewers being removed, then pending ones, settled against the relay's list (KV-286,
   * KV-300). Being removed: still listed is asked to end again, which sends the relay a
   * DELETE from a status; not listed is sent the ending once more and taken off. Pending:
   * listed is confirmed, not listed is dropped. A list that cannot be read leaves both to be
   * asked again. The share of a pairing still open is left to that pairing.
   */
  const settle = async (answer: RelayAnswer | null, client: RelayClient): Promise<void> => {
    const listed = viewersAtRelay(answer)
    if (listed === null) return
    // Being removed (KV-300): one it still holds is asked about again, so a removal it did not
    // answer is finished here. One it no longer holds goes from the list, once it has been
    // given the signature that they were removed: it may have ended them without (KV-317), and
    // nothing here would send it later. Any answer will do, since its list shows them gone.
    for (const e of viewers.list()?.filter((v) => v.ending !== null) ?? []) {
      try {
        if (listed.includes(e.viewer.key)) await endAtRelay(client, e)
        else if ((await client.endViewer(e.viewer.key)) !== null) await viewers.forget(e.shareId, true)
      } catch (err) {
        console.error('A viewer being removed could not be settled yet.', err)
      }
    }
    const pending = viewers.pending()
    if (pending === null || pending.length === 0) return
    for (const p of pending) {
      if (p.shareId === shareId) continue
      try {
        if (listed.includes(p.viewer.key)) await viewers.confirm(p.shareId)
        else await viewers.drop(p.shareId)
      } catch (err) {
        // Left pending, and settled again next time.
        console.error('A pending viewer could not be settled yet.', err)
      }
    }
  }

  /**
   * Asks the relay to end `v`'s share, and takes them off the list once it has, or once its
   * own list of viewers shows it holds no such viewer. Whether that is done: with no
   * answer, or another, they stay being removed.
   *
   * **A 404 alone is not the relay saying it holds nobody** (review of #301). The relay
   * sends one for a route it does not have too, and so can a proxy in front of it; read as
   * not held, it would take off a viewer the relay still delivers to, and nothing here would
   * ask again. So it is checked against the relay's viewers, read whole or not at all
   * (`viewersAtRelay`), as a pending viewer is settled. So is a 422: the share ended, and
   * this device's signature that it did was not taken (KV-317).
   */
  const endAtRelay = async (client: RelayClient, v: ApprovedViewer): Promise<boolean> => {
    const answer = await client.endViewer(v.viewer.key)
    if (answer === null) return false
    if (answer.status === 404 || answer.status === 422) {
      const listed = viewersAtRelay(await client.deliveries())
      if (listed === null || listed.includes(v.viewer.key)) return false
      // Sent again, it would be the same one: they have no access, so they do not stay listed.
      if (answer.status === 422) {
        console.error('The relay ended a share and did not take the signature that it did.')
      }
    } else if (answer.status !== 204) {
      return false
    }
    await viewers.forget(v.shareId, true)
    return true
  }

  /** The confirmed viewer `asked` names, or why there is none to take off. */
  const listedAs = async (asked: string): Promise<ApprovedViewer> => {
    const state = await viewers.load()
    const list = viewers.list()
    if (list === null) throw new Error(viewersWords(state))
    const v = list.find((x) => x.shareId === asked)
    if (v === undefined) throw new Error(NOT_LISTED)
    return v
  }

  /** A person's name for a dialog, or null when the history cannot say: never a refusal. */
  const nameOf = async (personId: string): Promise<string | null> => {
    try {
      return (await people()).find((p) => p.id === personId)?.name ?? null
    } catch {
      return null
    }
  }

  /** The relay kept here and the keys to sign to it with, read once for all who ask (#341). */
  const relayNow = async (): Promise<RelayNow> => {
    const k = await keys.load()
    const r = await relay.load()
    if (r === 'locked' || r === 'unread') return { step: 'later' }
    if (r === 'none') return { step: 'none' }
    if (r === 'unreadable') return { step: 'cannot', words: addressWords(r) }
    const address = relay.address()
    const problem = address === null ? null : addressProblem(address)
    if (problem !== null) return { step: 'cannot', words: problem }
    const signer = keys.signer()
    if (address !== null && signer !== null) return { step: 'ready', address, signer }
    if (k === 'none') return { step: 'none' }
    if (k === 'no-key-store') return { step: 'cannot', words: NOT_OFFERED[k] }
    return k === 'unreadable' || k === 'lost' ? { step: 'cannot', words: keysWords(k) } : { step: 'later' }
  }

  /**
   * The relay to ask to end a share, or null when there is none it can be asked of now.
   *
   * **Removing is gated on what it needs, not on everything setting up does** (review of
   * #301). Marking someone as being removed needs only the list, and asking the relay only
   * the keys and a usable address: not a history that opens, nor one person here. Revoking
   * is the direction that fails safe, and #31 makes it immediate with nobody's sign-off:
   * a viewer who is the danger (T1) must not stay because a second person was added here,
   * or the history will not open. What T2 fears, someone at this computer cutting off the
   * viewer who might notice, the strict gate would not stop either, since presence is
   * enough wherever sharing is offered; KV-296's dialog stops the page doing it alone.
   */
  const relayToAsk = async (asker: 'page' | 'removal'): Promise<RelayClient | null> => {
    const at = await relayNow()
    if (at.step !== 'ready') return null
    const client = clientFor(at.address, at.signer)
    return asker === 'removal' ? (current?.removal ?? client) : client
  }

  /** A pairing's state, with the viewer kept for it confirmed or dropped to match. */
  const kept = async (state: PairingState): Promise<PairingShown> => {
    const id = shareId
    if (id !== null && (state.step === 'confirmed' || state.step === 'closed')) {
      shareId = null
      keptAs = null
      try {
        if (state.step === 'confirmed') await viewers.confirm(id)
        else await viewers.drop(id)
      } catch (err) {
        // Left pending: settled against the relay's viewers next time it is asked.
        console.error('The viewer kept for this pairing could not be settled yet.', err)
      }
    }
    return shown(state, keptAs)
  }

  /**
   * The card's standing, read before it is replaced or cancelled, or why not in words. It is the
   * relay's last word on whether one was used, as an ask of the page's is (review of #341).
   */
  const cardStanding = async (client: RelayClient): Promise<CardStanding | string> => {
    const said = await client.card()
    const standing = cardStandingOf(said)
    if (standing === null && !endedByCard(said)) return CARD_UNKNOWN
    cardTurned()
    if (standing !== null) noted(noteUse(viewers, standing))
    const use = standing?.use ?? null
    cardUsed = use === null ? null : { step: 'used', at: use.at, endsAt: use.endsAt }
    return standing ?? CARD_ENDED
  }

  /**
   * What came of a card asked about, for a relay restored from a backup (KV-352). Not waited for:
   * what was about to be asked is written already, and the outbox's pass settles it.
   */
  const noted = (keeping: Promise<void>): void => {
    keeping.catch((err: unknown) => {
      console.error('What is kept of the recovery card could not be written.', err)
    })
  }

  /**
   * Written before the relay is asked for a card (second review of #354), and no card made without
   * it: a restored relay would be given back the one before. With a list that will not open here,
   * nothing is ever given back, and a card is all that is left to end sharing with, so one is made.
   */
  const aboutToMake = async (card: CardMade): Promise<void> => {
    try {
      await viewers.cards.making(card)
    } catch (err) {
      console.error('That a recovery card is being made could not be written.', err)
      if (viewers.status() !== 'unreadable') throw new CardNotKept()
    }
  }

  /** Writes that the relay took a card: whether its code may be shown, by the same exception. */
  const nowMade = async (card: CardMade): Promise<boolean> => {
    try {
      await viewers.cards.made(card)
      return true
    } catch (err) {
      console.error('That a recovery card was made could not be written.', err)
      return viewers.status() === 'unreadable'
    }
  }

  /** Where the card stands, asked now. Not known whenever it could not be asked. */
  const askCard = async (): Promise<CardNow> => {
    try {
      const at = await relayNow()
      if (at.step === 'none') return { step: 'not-set-up' }
      if (at.step === 'later') return { step: 'unknown', words: CARD_NOT_ASKED }
      if (at.step === 'cannot') return { step: 'cannot-ask', words: `${at.words} ${CARD_CANNOT_ASK}` }
      const answer = await clientFor(at.address, at.signer).card()
      const standing = cardStandingOf(answer)
      if (standing !== null) noted(noteUse(viewers, standing))
      return cardNowOf(answer, toFinish(at.address)?.until ?? null)
    } catch (err) {
      console.error('Could not ask the relay about the recovery card.', err)
      return { step: 'unknown', words: CARD_UNKNOWN }
    }
  }

  /** The pairing, where sharing is set up here; throws, in words `inWords` says, where not. */
  const ready = async (): Promise<DevicePairing> => {
    const here = await local()
    if (!here.ready) {
      throw new Error('words' in here.status ? here.status.words : NOT_READY)
    }
    clientFor(here.address, here.signer)
    return (current as NonNullable<typeof current>).pairing
  }

  const status = async (): Promise<SharingStatus> => {
    const here = await local()
    if (!here.ready) return here.status
    const client = clientFor(here.address, here.signer)
    // One read of the relay's viewers says both whether it knows this device and whom it
    // holds (review of #291): two reads would double the wait, and could disagree.
    const answer = await client.deliveries()
    const enrolled = enrolledBy(answer)
    if (enrolled !== null) sharingOver = endedByCard(answer)
    if (enrolled === null) {
      const words = enrolWords('unreachable', client.address, null)
      return { step: 'unreachable', address: here.address, words }
    }
    if (sharingOver) return { step: 'ended', address: here.address }
    if (!enrolled) {
      const startedAgain = await again.underWay()
      return { step: 'not-enrolled', address: here.address, ...(startedAgain && { startedAgain }) }
    }
    // Here too, for an enrolment whose answer was lost.
    await again.enrolled()
    const at = now()
    await settle(answer, client)
    statusRead = { address: client.address, of: sharesOf(viewers.list() ?? []), answer, at }
    return { step: 'ready', address: here.address }
  }

  /**
   * The relay's answer for `readFetched`: the one `status` has just read, if it has, or a
   * new one. The screen asks where sharing stands and then, once it has the list, who
   * fetched; two reads would tell the relay twice (T4) and could disagree (review of #312).
   * Used once, so asking again always asks the relay, and only of the list it settled: read
   * before someone was approved, it would say the relay has no record of them.
   */
  const deliveriesRead = async (of: string): Promise<{ answer: RelayAnswer | null; at: number } | null> => {
    const client = await relayToAsk('page')
    if (client === null) return null
    const read = statusRead
    statusRead = null
    const stands = read?.address === client.address && read.of === of
    if (read !== null && stands && now() - read.at < STATUS_READ_FOR_MS) {
      return read
    }
    const answer = await client.deliveries()
    return { answer, at: now() }
  }

  const readFetched = async (list: readonly ApprovedViewer[]): Promise<FetchedNow> => {
    let read: Awaited<ReturnType<typeof deliveriesRead>> = null
    try {
      read = await deliveriesRead(sharesOf(list))
    } catch (err) {
      console.error('The relay could not be asked when each viewer fetched.', err)
    }
    const fetched = read === null ? null : fetchedIn(read.answer, read.at)
    if (read === null || fetched === null) return { known: false, words: FETCHED_UNKNOWN }
    return {
      known: true,
      readAt: read.at,
      viewers: list.map(({ shareId: id, viewer }) => {
        const theirs = fetched.get(viewer.key) ?? null
        return { shareId: id, times: theirs?.times ?? null, mayBeCut: theirs?.mayBeCut ?? false }
      }),
    }
  }

  return {
    status: () => sharedOrQueued('status', status),

    // Not queued, as `access` is not: it changes nothing, and a slow relay must not hold up
    // a removal behind it. One ask answers everyone who asks meanwhile of the same list;
    // of a list changed since, it would leave out whoever is new, so that asks afresh
    // (review of #312).
    fetched: async () => {
      const v = await viewers.load()
      const list = viewers.list()
      if (list === null) return { known: false, words: viewersWords(v) }
      // Nobody to say it of: the relay is not asked.
      if (list.length === 0) return { known: true, readAt: now(), viewers: [] }
      const of = sharesOf(list)
      if (fetching?.of !== of) {
        const asking = { of, answer: readFetched(list) }
        fetching = asking
        void asking.answer.finally(() => {
          if (fetching === asking) fetching = null
        })
      }
      return fetching.answer
    },

    setRelay: (typed, confirm) =>
      exclusive(async (): Promise<SetUpResult> => {
        if (typeof typed !== 'string') throw new Error('sharing:setRelay needs an address.')
        // The first step that makes files of its own: never while older ones are to be put back.
        if (!(await undo())) return { ok: false, words: NOT_PUT_BACK }
        const here = await local()
        if (!here.ready && here.status.step !== 'no-relay' && here.settable !== true) {
          return { ok: false, words: 'words' in here.status ? here.status.words : NOT_READY }
        }
        // Checked before anything is made: a mistyped address makes no keys.
        const problem = addressProblem(typed)
        if (problem !== null) return { ok: false, words: problem }
        // Asked of the origin it would keep, against the one kept, so the same relay typed
        // again is no change (review of #291).
        const origin = new URL(typed.trim()).origin
        const same = origin === relay.address()
        if (!same) {
          // Moving would leave the phone waiting at the old relay (review of #291).
          if (pairingOpen()) return { ok: false, words: PAIRING_OPEN }
          if (anyoneKept()) return { ok: false, words: RELAY_HELD }
          // KV-296. Asked last, once nothing else refuses it, of the origin kept: never the
          // text typed, which may carry a path or spaces the dialog would repeat.
          const answer = await confirm({ kind: 'relay', address: origin })
          if (answer !== 'yes') return { ok: false, words: refused('relay', answer) }
        }
        try {
          // The keys first, at the start of setting up (KV-280): nothing is kept without them.
          if (keys.status() === 'none') await keys.create()
          await relay.set(typed)
          // What the relay before this one said of a card is not this one's, nor is one unfinished.
          if (!same) {
            cardTurned()
            cardUsed = null
            sharingOver = false
            letGo()
          }
        } catch (err) {
          return { ok: false, words: err instanceof Error ? err.message : String(err) }
        }
        return { ok: true, status: await status() }
      }),

    enrol: (token) =>
      exclusive(async (): Promise<SetUpResult> => {
        if (typeof token !== 'string') throw new Error('sharing:enrol needs a token.')
        const here = await local()
        if (!here.ready) {
          return { ok: false, words: 'words' in here.status ? here.status.words : NOT_READY }
        }
        const client = clientFor(here.address, here.signer)
        // Only those listed: one never confirmed is dropped once the relay is asked again. Asked
        // now, not remembered (review of #343): whatever the screen shows, nobody from before a
        // card ended sharing is listed under a new enrolment.
        const listed = (viewers.list()?.length ?? 0) > 0
        // With a card kept too: one that ended sharing is used up, and not given to the relay
        // again under the new enrolment (KV-352).
        if (listed || viewers.cards.now()?.current != null) {
          const said = await client.deliveries()
          if (enrolledBy(said) === null) {
            return { ok: false, words: enrolWords('unreachable', client.address, null) }
          }
          sharingOver = endedByCard(said)
          if (sharingOver && listed) return { ok: false, words: LIST_HELD }
          if (sharingOver) await viewers.clear()
        }
        const enrolment = await client.enrol(token)
        if (enrolment.outcome !== 'enrolled') return { ok: false, words: enrolment.words }
        await again.enrolled()
        return { ok: true, status: await status() }
      }),

    // Only read, so not queued behind a call to the relay (review of #291): the list's own
    // queue keeps a read from meeting its write half-done.
    access: () =>
      (async (): Promise<AccessNow> => {
        const v = await viewers.load()
        const list = viewers.list()
        if (list === null) return { known: false, words: viewersWords(v) }
        const disagreed = viewers.disagreed.now()
        const cards = viewers.cards.now()
        // Of someone still listed: the list cleared, the card that ended them is void here too.
        const noGoodCard = sharingOver && list.length > 0 && cards !== null ? noGoodCardOf(cards, relay.address()) : null
        return {
          known: true,
          over: sharingOver,
          ...(disagreed === null ? {} : { disagreed }),
          ...(noGoodCard === null ? {} : { noGoodCard }),
          viewers: list.map(({ shareId: id, personId, name, painNote, approvedAt, ending }) => ({
            shareId: id,
            personId,
            name,
            painNote,
            approvedAt,
            ending: ending !== null,
          })),
          // Nobody listed, nothing to show anyone: the file is not read. Shown still while the
          // relay says a card ended sharing (review of #343): its word alone stops nothing here.
          offers: list.length === 0 ? [] : await offers(list),
        }
      })(),

    noteReaders: async (personId) => {
      await viewers.load()
      const list = viewers.list()
      const pending = viewers.pending()
      if (list === null || pending === null) return { known: false }
      // One the relay has not confirmed yet too: the person said yes to them, and what is
      // written now is sent once it has. One being removed is sent nothing more.
      const theirs = [...list, ...pending].filter(
        (v) => v.personId === personId && v.painNote && v.ending === null,
      )
      return { known: true, over: sharingOver, names: theirs.map((v) => v.name) }
    },

    accessShown: async (personId) => {
      const v = await viewers.load()
      const list = viewers.list()
      if (list === null) throw new Error(viewersWords(v))
      if (!list.some((x) => x.personId === personId)) return
      await dates.mark(personId, new Date(now()), list, await latestCheckIn(personId))
    },

    pairing: () => (current === null ? { step: 'none' } : shown(current.pairing.state(), keptAs)),

    open: () =>
      exclusive(() =>
        inWords(async (): Promise<PairingResult> => {
          const pairing = await ready()
          return { ok: true, pairing: await kept(await pairing.open()) }
        }),
      ),

    // Moves on the pairing `open` asked the gates for, without asking them again: each
    // poll would otherwise read the whole history to count its people (review of #291).
    // `approve` asks them again before anything is kept or confirmed.
    poll: () =>
      sharedOrQueued('poll', () =>
        inWords(async (): Promise<PairingResult> => {
          const held = current
          if (held === null) return { ok: true, pairing: { step: 'none' } }
          return { ok: true, pairing: await kept(await held.pairing.poll()) }
        }),
      ),

    approve: (asked, confirm) =>
      exclusive(async (): Promise<ApproveResult> => {
        if (
          !isObject(asked) ||
          typeof asked.personId !== 'string' ||
          typeof asked.name !== 'string' ||
          typeof asked.painNote !== 'boolean'
        ) {
          throw new Error('sharing:approve received a malformed approval.')
        }
        const { personId, name, painNote } = asked
        const done = await inWords(async (): Promise<ApproveResult> => {
          const pairing = await ready()
          const viewer: Keys | null = pairing.viewer()
          if (viewer === null) throw new Error(NO_CODE)
          // Kept once for this pairing: a confirmation asked again after no answer sends the
          // same viewer, whatever was typed the second time.
          if (shareId === null) {
            const state = pairing.state()
            if (state.step !== 'code') throw new Error(NO_CODE)
            // KV-296. Confirmed once every check has passed and before anything is kept, with
            // main's own copy: the person's name from the history, the viewer's as the list
            // will keep it, and the code from this pairing, never the screen's.
            // Set by the question below, which TypeScript cannot see from here.
            let answer = 'yes' as Answer
            const added = await viewers.add({ personId, viewer, name, painNote }, async (keeping) => {
              const person = (await people()).find((p) => p.id === keeping.personId)
              // An assertion, not a refusal the person meets (review of #297): `add` has just
              // asked `isPerson` of this same list, and removing a person waits on this
              // queue (`whileNoViewers`), so nobody can go between the two.
              if (person === undefined) throw new Error('sharing:approve lost the person it had just checked.')
              // The day their history would begin, as main reads it: the most consequential
              // part of the consent, so stated where the page cannot change it (review of #299).
              let records: readonly SessionRecord[]
              try {
                records = await sessions(keeping.personId)
              } catch (err) {
                // Said in words: `inWords` passes on only the message, so the reason is logged.
                console.error('The history could not be read for an approval.', err)
                throw new Error(HISTORY_UNREAD_FOR_APPROVAL, { cause: err })
              }
              const start = shareSetStart(records, keeping.personId)
              answer = await confirm({
                kind: 'viewer',
                person: person.name,
                viewer: keeping.name,
                painNote: keeping.painNote,
                from: start === null ? null : dayOf(start),
                code: state.code,
                expiresAt: state.expiresAt,
              })
              // The start the person was just shown, kept with the viewer (review of #303):
              // what is sent later begins here, whatever the history does meanwhile.
              return answer === 'yes' ? { from: start?.capturedAt ?? null } : false
            })
            if ('declined' in added) {
              // Anything but yes ends this pairing (review of #297), so the page cannot put the
              // same phone to the person again until a yes comes by reflex. The codes differing
              // closes as KV-283 does, in its words; any other answer as a cancel.
              const ends = answer === 'codes-differ' ? 'codes-differ' : 'cancelled'
              const closed = await kept(await pairing.close(ends))
              const said = closed.step === 'closed' ? closed.words : ''
              const words =
                answer === 'timed-out' || answer === 'not-shown'
                  ? `${notConfirmed('viewer', answer)} ${said}`.trim()
                  : said
              return { ok: false, problem: null, words }
            }
            if (!added.ok) {
              return { ok: false, problem: added.problem, words: APPROVAL_PROBLEM[added.problem] }
            }
            shareId = added.viewer.shareId
            keptAs = { name: added.viewer.name, painNote: added.viewer.painNote }
          }
          // Read before confirming, which clears it once the relay has answered.
          const as = keptAs
          if (as === null) throw new Error('sharing:approve kept a viewer it cannot name.')
          return { ok: true, pairing: await kept(await pairing.confirm()), kept: as }
        })
        return 'problem' in done || done.ok ? done : { ...done, problem: null }
      }),

    close: (reason) =>
      exclusive(async () => {
        const closes = PAIRING_CLOSES.find((r) => r === reason)
        if (closes === undefined) throw new Error('sharing:closePairing received a malformed reason.')
        // Closing needs nothing set up: a pairing held is always closed when asked.
        const held = current
        if (held === null) return { ok: true, pairing: { step: 'none' } } as const
        return await inWords(async (): Promise<PairingResult> => ({
          ok: true,
          pairing: await kept(await held.pairing.close(closes)),
        }))
      }),

    remove: (asked, confirm) =>
      endingOnce(`remove ${String(asked)}`, async (): Promise<RemoveResult> => {
        if (typeof asked !== 'string') throw new Error('sharing:remove needs a share id.')
        return await inWords(async (): Promise<RemoveResult> => {
          // Gated on the list alone, not on everything setting up needs (review of #301):
          // see `relayToAsk`.
          const v = await listedAs(asked)
          // Asked once (KV-296's dialog): one already being removed was confirmed then, so a
          // removal the relay did not answer is asked of it again without a second question.
          if (v.ending === null) {
            const answer = await confirm({ kind: 'removal', person: await nameOf(v.personId), viewer: v.name })
            if (answer !== 'yes') return { ok: false, words: refused('removal', answer) }
            // Kept as being removed before the relay is asked: from here, nothing is sent to
            // them, whatever the relay answers.
            await viewers.end(v.shareId)
          }
          // Marked from here on: whatever goes wrong next, they are being removed, and it is
          // said as that, never as nobody removed (review of #301).
          try {
            const client = await relayToAsk('removal')
            return { ok: true, ended: client !== null && (await endAtRelay(client, v)) }
          } catch (err) {
            console.error('The relay could not be asked to end a share yet.', err)
            return { ok: true, ended: false }
          }
        })
      }),

    forget: (asked, confirm) =>
      endingOnce(`forget ${String(asked)}`, async (): Promise<ForgetResult> => {
        if (typeof asked !== 'string') throw new Error('sharing:forget needs a share id.')
        return await inWords(async (): Promise<ForgetResult> => {
          const v = await listedAs(asked)
          if (v.ending === null) throw new Error(NOT_ENDING)
          await relay.load()
          const since = dayOf({ capturedAt: v.ending })
          const answer = await confirm({ kind: 'forget', viewer: v.name, relay: relay.address(), since })
          if (answer !== 'yes') return { ok: false, words: refused('forget', answer) }
          // Not known to be ended there: should the relay answer again, it is no restore.
          await viewers.forget(v.shareId, false)
          return { ok: true }
        })
      }),

    clearEnded: (confirm) =>
      exclusive(() =>
        inWords(async (): Promise<ForgetResult> => {
          const client = await relayToAsk('page')
          if (client === null) return { ok: false, words: CARD_NO_RELAY }
          // Asked now, not remembered: this computer may have been enrolled again since.
          const said = await client.deliveries()
          if (enrolledBy(said) === null) return { ok: false, words: NOT_ANSWERED }
          if (!endedByCard(said)) return { ok: false, words: NOT_ENDED }
          const v = await viewers.load()
          const list = viewers.list()
          if (list === null) throw new Error(viewersWords(v))
          const answer = await confirm({
            kind: 'clear',
            viewers: list.map(({ name }) => name),
            address: client.address,
          })
          if (answer !== 'yes') return { ok: false, words: refused('clear', answer) }
          await viewers.clear()
          return { ok: true }
        }),
      ),

    startAgain: (confirm) =>
      exclusive(() =>
        inWords(async (): Promise<SetUpResult> => {
          // First what an earlier one left, if it could not be put back then: what is asked and
          // said below is of all four files.
          if (!(await undo())) return { ok: false, words: NOT_PUT_BACK }
          if ((await keys.load()) !== 'lost') return { ok: false, words: NOT_LOST }
          // One out of reach now may be read, and stand, after the keys it goes with have gone.
          const kept = [await viewers.load(), await outbox.load(), await relay.load()]
          if (kept.includes('locked')) return { ok: false, words: NOT_READ_FOR_ASIDE }
          // Said where they open, as when only the keys' own file is damaged: once the list has
          // gone, this computer cannot say whose phones those are.
          const answer = await confirm({
            kind: 'start-again',
            viewers: [...(viewers.list() ?? []), ...(viewers.pending() ?? [])].map(({ name }) => name),
            address: relay.address(),
          })
          if (answer !== 'yes') return { ok: false, words: refused('start-again', answer) }
          // Read again now, before anything moves (review of #358): keys that open after all can
          // still end each share at the relay, and would be left with no list of whose.
          const still = await keys.recheck()
          if (still !== 'lost') return { ok: false, words: still === 'ready' ? KEYS_BACK : NOT_LOST }
          try {
            const folder = await again.folder(new Date(now()))
            // The outbox before the list (review of #358): the list gone has the outbox filled
            // for nobody, which would empty one still here. The keys last: until they go, this
            // computer is one whose keys are lost, and starting again is offered.
            await outbox.setAside(folder)
            await relay.setAside(folder)
            await viewers.setAside(folder)
            await keys.setAside(folder)
            await again.finished(folder)
          } catch (err) {
            console.error('Not every file of sharing could be set aside.', err)
            return { ok: false, words: (await undo()) ? NOT_ALL_ASIDE : NOT_PUT_BACK }
          }
          await again.begin()
          // Nothing held in memory is of the keys that went: lost, they never signed since the
          // app started, so no relay was asked of a card or who is there.
          return { ok: true, status: await status() }
        }),
      ),

    undoUnfinished: () =>
      exclusive(async () => {
        await undo()
      }),

    // Not queued behind a slow relay: it changes only the note.
    closeDisagreed: () => viewers.disagreed.clear(),

    card: () => {
      if (askingCard !== null) return askingCard
      const turn = cardTurns
      const asking = (async (): Promise<CardNow> => {
        const next = await askCard()
        // Asked before a card was made or cancelled: the page asks again after either.
        if (turn !== cardTurns) return next
        if (next.step === 'unknown' || next.step === 'cannot-ask') return cardUsed ?? next
        cardUsed = next.step === 'used' ? next : null
        return next
      })().finally(() => {
        if (askingCard === asking) askingCard = null
      })
      askingCard = asking
      return asking
    },

    makeCard: (confirm, open) =>
      exclusive(() =>
        inWords(async (): Promise<CardResult> => {
          const client = await relayToAsk('page')
          if (client === null) return { ok: false, words: CARD_NO_RELAY }
          const { address } = client
          let make = toFinish(address)?.again ?? null
          const finishing = make !== null
          if (make === null) {
            const standing = await cardStanding(client)
            if (typeof standing === 'string') return { ok: false, words: standing }
            if (standing.use !== null) return { ok: false, words: CARD_USED }
            const replacing = standing.card !== null
            const answer = await confirm({ kind: 'card', address, replacing })
            if (answer !== 'yes') return { ok: false, words: refused('card', answer) }
            // In the place of the one the dialog spoke of, whatever was made meanwhile.
            const replaces = standing.card
            make = () => makeCard(client, replaces, (key) => aboutToMake({ key, address, replaces }))
          }
          const place = await open()
          if (place === 'printing') return { ok: false, words: CARD_PRINTING }
          if (place === null) {
            return { ok: false, words: finishing ? CARD_NOT_FINISHED : CARD_NO_WINDOW }
          }
          let made: MadeCard
          try {
            made = await make()
          } catch (err) {
            const notKept = err instanceof CardNotKept
            // Nothing was asked: the one before still works, unless one unfinished took its place.
            place.drop(notKept && !finishing)
            if (notKept) return { ok: false, words: CARD_NOT_KEPT }
            throw err
          }
          cardTurned()
          letGo()
          // Another is there, or it was refused outright (third review of #354). Refused only when
          // asked again, the relay may have taken it at the ask whose answer was lost.
          if (
            made.outcome === 'in-use' ||
            made.outcome === 'changed' ||
            (made.outcome === 'refused' && !finishing)
          ) {
            noted(viewers.cards.settled(made.key, 'not-made'))
          }
          if (made.outcome === 'unreachable') {
            // Counted from each ask: someone trying again is still there to finish it.
            const timer = setTimeout(letGo, UNFINISHED_MS)
            timer.unref()
            unfinished = { address, again: made.again, until: now() + UNFINISHED_MS, timer }
          }
          if (made.outcome !== 'made') {
            const ended = made.outcome === 'refused' && made.status === 410
            // With no answer, or another there, the one shown before may be void by now; and once
            // sharing has ended no card does anything.
            place.drop(made.outcome === 'refused' && !ended)
            return { ok: false, words: ended ? CARD_ENDED : CARD_NOT_MADE[made.outcome] }
          }
          // Before its code is shown (third review of #354): not written, a relay restored before the
          // next pass could have it taken for never made, with the code on paper by then.
          if (!(await nowMade({ key: made.key, address, replaces: made.replaces }))) {
            place.drop(false)
            return { ok: false, words: CARD_NOT_WRITTEN }
          }
          const madeOn = dayOf({ capturedAt: new Date(now()).toISOString() })
          if (!(await place.show({ code: made.code, address, madeOn }))) {
            const words =
              'The card was made and could not be shown, so nobody has its code. Make another in ' +
              'its place.'
            return { ok: false, words }
          }
          const words =
            'The card is in a window of its own, to print or to copy onto paper. If that window is ' +
            'closed before it is on paper, make another.'
          return { ok: true, words }
        }),
      ),

    cancelCard: (confirm) =>
      exclusive(() =>
        inWords(async (): Promise<CardResult> => {
          const client = await relayToAsk('page')
          if (client === null) return { ok: false, words: CARD_NO_RELAY }
          const standing = await cardStanding(client)
          if (typeof standing === 'string') return { ok: false, words: standing }
          const { use } = standing
          if (use === null) return { ok: false, words: CARD_CANCEL['not-used'] }
          const answer = await confirm({
            kind: 'card-cancel',
            used: momentOf(use.at),
            ends: momentOf(use.endsAt),
          })
          if (answer !== 'yes') return { ok: false, words: refused('card-cancel', answer) }
          const { address } = client
          const { card } = standing
          // Void here from before the relay is asked, whatever it answers, since the person said so
          // and the card's own signature showed that it was used: until it is known to have heard,
          // the outbox's pass asks again (`card-agrees.ts`). Not written, or not soon, it is still
          // cancelled: a write that is slow is not what sharing ends by (third review of #354).
          const came = await client.cancelCard(standing, async () => {
            if (card === null) return
            const writing = viewers.cards.voided(card, address, false).catch((err: unknown) => {
              console.error('That the recovery card is void could not be written here.', err)
            })
            let timer: NodeJS.Timeout | undefined
            await Promise.race([
              writing,
              new Promise<void>((resolve) => (timer = setTimeout(resolve, WRITE_FIRST_MS))),
            ])
            clearTimeout(timer)
          })
          cardTurned()
          // In use no longer, it is void there too (review of #354).
          if (card !== null && (came.outcome === 'cancelled' || came.outcome === 'not-used')) {
            noted(viewers.cards.voided(card, address, true))
          }
          const ended = came.outcome === 'refused' && came.status === 410
          // `not-used` is the relay's word too: cancelled by an ask whose answer was lost.
          if (ended || came.outcome === 'cancelled' || came.outcome === 'not-used') cardUsed = null
          return {
            ok: came.outcome === 'cancelled',
            words: ended ? CARD_ENDED : CARD_CANCEL[came.outcome],
          }
        }),
      ),

    relayToSend: async () => {
      // Told apart from no relay, so the sender tries again soon after a slow start (review of
      // #305).
      const at = await relayNow()
      if (at.step === 'later') return 'later'
      if (at.step !== 'ready') return null
      if (sending?.address !== at.address) {
        sending = { address: at.address, client: connect(at.address, at.signer, 'outbox') }
      }
      return sending.client
    },

    // Next too: it asks the relay nothing, and is not refused for a backlog.
    whileNoViewers: <T>(personId: string, act: () => Promise<T>) =>
      next(async (): Promise<WhileNoViewers<T>> => {
        await viewers.load()
        const list = viewers.list()
        const pending = viewers.pending()
        if (list === null || pending === null) return { done: false, holds: null }
        if ([...list, ...pending].some((v) => v.personId === personId)) {
          return { done: false, holds: true }
        }
        return { done: true, value: await act() }
      }),
  }
}
