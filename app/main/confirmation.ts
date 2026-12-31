/**
 * The steps that send somewhere new, confirmed where the page cannot answer (KV-296,
 * #36's T8).
 *
 * Since KV-290 the page can drive every step of sharing, and nothing tells its calls from
 * the person's own clicks. So each step that keeps something which sends check-ins, or
 * their times, somewhere is asked again in a dialog the main process draws: keeping a
 * relay, approving a viewer, keeping a SmartSpectra key. The page cannot press its
 * buttons. What it shows is main's own copy of what will be kept, never the page's request
 * repeated: the relay's address as parsed, the person's name from the history, the viewer's
 * name once it has passed `checkName`, the day their history would begin from main's own
 * reading of it, the code from main's own pairing, the key's ending from what main checked,
 * and the ending of the key it would replace.
 *
 * **Ending a share is asked too** (KV-300), though it sends nowhere new: a page that could
 * end one on its own could cut off the one viewer who might notice, #36's T2 harm done from
 * the page rather than at the device. Keeping sharing is its default, as refusing is.
 *
 * **The recovery card is asked too** (KV-340): a page that could replace one, or cancel one in
 * use, on its own could make the card in the person's hand void. **So is clearing the list** of
 * who had access once one has ended sharing (KV-342): it is the only record of whose phones may
 * still hold check-ins. **So is starting sharing again** (KV-357), which sets that record and
 * the keys aside. Using a card is confirmed in the window it is typed into instead, which
 * is main's own.
 *
 * **Refusing is the default.** The dialog can open while the person is typing on the page;
 * an Enter meant for the page then refuses rather than agrees, and the same for Escape.
 *
 * **Only a yes is a yes.** No, a dialog nobody answered in time, and one that could not be
 * shown all keep nothing, each said for what it was (review of #297). An approval answered
 * with anything but yes closes its pairing too, so the page cannot ask about the same
 * phone again until a yes comes by reflex.
 *
 * Only the words are built here, with no Electron import, so the plain suite tests them;
 * `index.ts` shows them with Electron's `dialog`, over the window that asked.
 */
import { METER_REPORTS, VIDEO_NOT_UPLOADED } from '../shared/licence-meter'

/** What is about to be kept, or ended, as main holds it. */
export type Confirmation =
  /** The relay's address, as it will be kept: the origin main parsed. */
  | { kind: 'relay'; address: string }
  /**
   * A viewer, before they are kept: whose check-ins, who, the pain note, the code. `person`
   * is null for someone kept from before names (KV-18), called "this person" as the
   * dashboard does. `from`, the day their history would begin, from main's own reading of
   * the history (`shareSetStart`), already named; null when nothing from before today would
   * be sent (review of #299). `expiresAt`, the pairing's end on the relay's clock: no answer
   * after it could land, so the question is not left open past it.
   */
  | {
      kind: 'viewer'
      person: string | null
      viewer: string
      painNote: boolean
      from: string | null
      code: string
      expiresAt: number
    }
  /**
   * A viewer whose share is about to end (KV-300): whose check-ins and who, from main's own
   * list. `person` is null for someone kept from before names, as for an approval.
   */
  | { kind: 'removal'; person: string | null; viewer: string }
  /**
   * Someone being removed, taken off the list without the relay having ended their share
   * (review of #301): the way out when it is gone for good. `relay`, its address as kept,
   * if it opens; `since`, the day the removal was confirmed, already named.
   */
  | { kind: 'forget'; viewer: string; relay: string | null; since: string }
  /**
   * Everyone on the list, about to be taken off it: the relay at `address` says a recovery card
   * ended every share (KV-342). `viewers`, their names, from main's own list.
   */
  | { kind: 'clear'; viewers: string[]; address: string }
  /**
   * Sharing about to start again where the device's keys will never open (KV-357). `viewers`
   * and `address`, who was on the list and the relay, where those still open.
   */
  | { kind: 'start-again'; viewers: string[]; address: string | null }
  /**
   * A recovery card about to be made (KV-340), for the relay at `address`. `replacing`: there is
   * one already, which stops working.
   */
  | { kind: 'card'; address: string; replacing: boolean }
  /** A recovery card that was used, about to be cancelled: when it was used, when sharing ends. */
  | { kind: 'card-cancel'; used: string; ends: string }
  /**
   * A SmartSpectra key, by its last four characters: the field it is typed in hides it.
   * `replacing`, the ending of the key in use now, if there is one (review of #297).
   */
  | { kind: 'key'; ending: string; replacing: string | null }

/**
 * What the person's answer came to:
 * - `yes`: the one button that keeps.
 * - `no`: a refusal, by its button, Enter or Escape.
 * - `codes-differ`: for an approval, the codes did not match (KV-283's words close it).
 * - `timed-out`: nobody answered by `waitFor`'s time; taken as a no (review of #297).
 * - `not-shown`: there was no window to draw it over, so nobody was asked.
 */
export type Answer = 'yes' | 'no' | 'codes-differ' | 'timed-out' | 'not-shown'

/** Asks the person. */
export type Confirm = (asked: Confirmation) => Promise<Answer>

/** What Electron's `dialog.showMessageBox` is given: refusing first, and the default. */
export interface MessageBox {
  type: 'question'
  title: string
  message: string
  detail: string
  buttons: string[]
  defaultId: 0
  cancelId: 0
  /** Buttons as buttons on Windows, not command links that hide the refusal's look. */
  noLink: true
}

/** The box, and what each of its buttons means, in the same order. */
export interface ConfirmationDialog {
  box: MessageBox
  answers: readonly Answer[]
}

/** How long a question waits for an answer before it is taken as a no (review of #297). */
export const CONFIRM_FOR_MS = 3 * 60 * 1000

/**
 * How long to wait for `asked` from `now`: `CONFIRM_FOR_MS`, and for an approval no longer
 * than its pairing lasts. Zero or less: not asked at all, and taken as `timed-out`. The
 * queues sharing's calls take turns in wait while a question is open, so it must end.
 */
export function waitFor(asked: Confirmation, now: number): number {
  if (asked.kind !== 'viewer') return CONFIRM_FOR_MS
  return Math.min(CONFIRM_FOR_MS, asked.expiresAt - now)
}

/** What the box's answer came to: the button pressed, unless the wait ran out first. */
export function answerFor(shown: ConfirmationDialog, response: number, timedOut: boolean): Answer {
  if (timedOut) return 'timed-out'
  return shown.answers[response] ?? 'no'
}

/** How many characters of a key are shown: the end, as a card's number is. */
export const KEY_ENDING_LENGTH = 4

/** The last characters of a key, for the dialog. */
export const keyEnding = (key: string): string => key.slice(-KEY_ENDING_LENGTH)

const dialog = (
  message: string,
  detail: string,
  buttons: ReadonlyArray<readonly [string, Answer]>,
): ConfirmationDialog => ({
  box: {
    type: 'question',
    title: 'Kinvue',
    message,
    detail,
    buttons: buttons.map(([label]) => label),
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  },
  answers: buttons.map(([, answer]) => answer),
})

/** The most names a dialog spells out: a longer list could push its buttons off the screen. */
const NAMES_SAID = 8

/** Names in a sentence, the first few and then how many more. */
function namesIn(names: readonly string[]): string {
  const said = names.slice(0, NAMES_SAID)
  const more = names.length - said.length
  const all = more === 0 ? said : [...said, more === 1 ? '1 more person' : `${String(more)} more people`]
  if (all.length === 0) return 'nobody whose access was confirmed'
  return all.length === 1 ? (all[0] ?? '') : `${all.slice(0, -1).join(', ')} and ${all.at(-1) ?? ''}`
}

/** The dialog for `asked`. The refusal is first, so it is the default. */
export function confirmationDialog(asked: Confirmation): ConfirmationDialog {
  switch (asked.kind) {
    case 'relay':
      return dialog(
        'Keep this relay for sharing?',
        `Sharing from this computer will go through:\n\n${asked.address}\n\n` +
          "Keep it only if it is your household's own relay. Once someone is given access, " +
          'their check-ins are sent there, sealed so only they can open them.',
        [
          ["Don't keep it", 'no'],
          ['Keep this relay', 'yes'],
        ],
      )
    case 'viewer': {
      const whose = asked.person === null ? "this person's" : `${asked.person}'s`
      return dialog(
        `Let ${asked.viewer} see ${whose} check-ins?`,
        `Whose check-ins: ${asked.person ?? 'this person, not named on this computer yet'}\n` +
          `Who will see them: ${asked.viewer}\n` +
          // Ones already written go with the history they are given (KV-355).
          `The pain note: ${
            !asked.painNote
              ? 'not shared with them'
              : asked.from === null
                ? 'shared with them'
                : 'shared with them, any already written in their history included'
          }\n` +
          `Their history: ${
            asked.from === null
              ? 'from now on, nothing from before today'
              : `from ${asked.from}, nothing before it`
          }\n\n` +
          `The code on their phone should read:\n\n${asked.code}\n\n` +
          'Say yes only if the code on their phone is exactly this. If it is different, ' +
          'say the codes differ: someone else may be in the way. Anything but yes closes ' +
          'this pairing, and nobody is added.',
        [
          ["No, don't share", 'no'],
          ['The codes differ', 'codes-differ'],
          ['Yes, share', 'yes'],
        ],
      )
    }
    case 'removal': {
      const whose = asked.person === null ? "this person's" : `${asked.person}'s`
      return dialog(
        `Stop sharing ${whose} check-ins with ${asked.viewer}?`,
        `${asked.viewer} will get nothing new from now on, and the relay deletes what is ` +
          `waiting for them. What ${asked.viewer}'s phone already holds is deleted the next ` +
          'time it connects; a phone that never connects again keeps it.\n\n' +
          `${asked.viewer} is told only that sharing has ended. To share with them again, ` +
          'pair their phone again.',
        [
          ['No, keep sharing', 'no'],
          ['Stop sharing', 'yes'],
        ],
      )
    }
    case 'forget': {
      const at = asked.relay === null ? '' : ` at ${asked.relay}`
      return dialog(
        `Take ${asked.viewer} off this list without the relay?`,
        `The relay${at} has not ended ${asked.viewer}'s share since you removed them on ` +
          `${asked.since}. Nothing is sent to ${asked.viewer} either way.\n\n` +
          `If that relay still runs, ${asked.viewer}'s phone can still collect what was ` +
          'waiting for them there, and is not told that sharing has ended. Should it answer ' +
          'again while it is the relay kept here, this computer has it end their share then, ' +
          'but this list no longer shows whether it has.\n\n' +
          'Do this only if the relay is gone for good, or to move to a new one.',
        [
          ['No, keep asking the relay', 'no'],
          ['Take them off', 'yes'],
        ],
      )
    }
    case 'clear':
      return dialog(
        'Clear the list of who had access?',
        `The relay at ${asked.address} says a recovery card ended sharing with everyone. On this ` +
          `computer's list: ${namesIn(asked.viewers)}.\n\n` +
          'Clearing it deletes their names here, and what was still waiting to be sent to them. ' +
          'It changes nothing on their phones, and the check-ins on this computer stay.\n\n' +
          'To share with anyone again, this computer is enrolled again and their phone paired ' +
          'again.',
        [
          ['No, keep the list', 'no'],
          ['Clear the list', 'yes'],
        ],
      )
    case 'start-again': {
      const at = asked.address === null ? '' : ` at ${asked.address}`
      return dialog(
        'Start sharing again from the beginning?',
        "This computer's sharing keys will not open. They, the list of who has access, the " +
          "relay's address and what was waiting to be sent are set aside on this computer, not " +
          'deleted, and Kinvue does not read them again.\n\n' +
          (asked.viewers.length === 0 ? '' : `On the list now: ${namesIn(asked.viewers)}.\n\n`) +
          'This does not end sharing with anyone. The phones that have access keep the ' +
          'check-ins on them, and can still collect any waiting at the relay, until a recovery ' +
          'card ends that.\n\n' +
          `To share again, each phone is paired again. The relay${at} takes this computer only ` +
          'after a recovery card has ended the sharing from before, or once whoever runs it ' +
          'starts it afresh. The check-ins on this computer are not changed.',
        [
          ['No, leave it as it is', 'no'],
          ['Start again', 'yes'],
        ],
      )
    }
    case 'card':
      return dialog(
        asked.replacing ? 'Make a new recovery card, in place of the one there is?' : 'Make a recovery card?',
        'If this computer is lost, stolen or broken, the card can still stop everyone seeing ' +
          `the check-ins shared from it, through the relay at:\n\n${asked.address}\n\n` +
          'It is for the person whose check-ins these are to make, and to keep.\n\n' +
          'It is shown once, in a window of its own, to print or copy onto paper. This computer ' +
          'keeps no copy.' +
          (asked.replacing
            ? '\n\nThe card there is now stops working as soon as the new one is made.'
            : ''),
        [
          [asked.replacing ? 'No, keep the one there is' : "Don't make one", 'no'],
          ['Make the card', 'yes'],
        ],
      )
    case 'card-cancel':
      return dialog(
        'Cancel this, and go on sharing?',
        `A recovery card was used on ${asked.used}. Sharing ends for everyone on ${asked.ends}, ` +
          'unless it is cancelled.\n\n' +
          'Cancelling lets everyone who has access keep it, and tells them so. The card that was ' +
          'used stops working for good, so a new one has to be made.\n\n' +
          'It is for the person whose check-ins these are to cancel, if they want to go on sharing.',
        [
          ['No, let sharing end', 'no'],
          ['Cancel it, go on sharing', 'yes'],
        ],
      )
    case 'key':
      return dialog(
        'Keep this SmartSpectra key?',
        `The key ends in ${asked.ending}.` +
          (asked.replacing === null ? '' : ` It replaces the key ending in ${asked.replacing}.`) +
          '\n\nCheck that this matches the end of the key on your SmartSpectra page. Keep it ' +
          "only if it is your household's own key.\n\n" +
          // After what is to be checked, so it does not come between that and the answer.
          'Readings run under the SmartSpectra account this key belongs to: for each one, ' +
          `Presage, the company behind SmartSpectra, is told ${METER_REPORTS}. ${VIDEO_NOT_UPLOADED}`,
        [
          ["Don't keep it", 'no'],
          ['Keep this key', 'yes'],
        ],
      )
  }
}

/** Why nothing was kept, for each answer but yes and codes-differ, which closes in KV-283's words. */
const WHY: Record<Exclude<Answer, 'yes' | 'codes-differ'>, string> = {
  no: 'it was not confirmed',
  'timed-out': 'nobody answered the question in time, which counts as no',
  'not-shown': 'the question confirming it could not be shown',
}

const WHAT: Record<Confirmation['kind'], string> = {
  relay: 'The relay was not kept',
  viewer: 'Nobody was given access',
  removal: 'Nobody was removed',
  forget: 'Nobody was taken off the list',
  clear: 'The list was not cleared',
  'start-again': 'Nothing was set aside',
  card: 'No card was made',
  'card-cancel': 'Nothing was cancelled, so sharing still ends',
  key: 'The key was not kept',
}

/** What a refusal says, back on the page. Nothing was kept. */
export function notConfirmed(kind: Confirmation['kind'], answer: Exclude<Answer, 'yes' | 'codes-differ'>): string {
  return `${WHAT[kind]}: ${WHY[answer]}.`
}
