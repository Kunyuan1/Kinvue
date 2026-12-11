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
 * name once it has passed `checkName`, the code from main's own pairing, the key's ending
 * from what main checked.
 *
 * **Refusing is the default.** The dialog can open while the person is typing on the page;
 * an Enter meant for the page then refuses rather than agrees, and the same for Escape.
 *
 * Only the words are built here, with no Electron import, so the plain suite tests them;
 * `index.ts` shows them with Electron's `dialog`, over the window that asked.
 */

/** What is about to be kept, as main holds it. */
export type Confirmation =
  /** The relay's address, as it will be kept: the origin main parsed. */
  | { kind: 'relay'; address: string }
  /**
   * A viewer, before they are kept: whose check-ins, who, the pain note, the code. `person`
   * is null for someone kept from before names (KV-18), called "this person" as the
   * dashboard does.
   */
  | { kind: 'viewer'; person: string | null; viewer: string; painNote: boolean; code: string }
  /** A SmartSpectra key, by its last four characters: the field it is typed in hides it. */
  | { kind: 'key'; ending: string }

/** Asks the person; true only for their yes. */
export type Confirm = (asked: Confirmation) => Promise<boolean>

/** What Electron's `dialog.showMessageBox` is given: refusing first, and the default. */
export interface ConfirmationDialog {
  type: 'question'
  title: string
  message: string
  detail: string
  /** `[refuse, agree]`: `defaultId` and `cancelId` are the refusal. */
  buttons: [string, string]
  defaultId: 0
  cancelId: 0
  /** Buttons as buttons on Windows, not command links that hide the refusal's look. */
  noLink: true
}

/** The index of the yes among `buttons`. */
export const AGREE = 1

/** How many characters of a key are shown: the end, as a card's number is. */
export const KEY_ENDING_LENGTH = 4

/** The last characters of a key, for the dialog. */
export const keyEnding = (key: string): string => key.slice(-KEY_ENDING_LENGTH)

const dialog = (message: string, detail: string, refuse: string, agree: string): ConfirmationDialog => ({
  type: 'question',
  title: 'Kinvue',
  message,
  detail,
  buttons: [refuse, agree],
  defaultId: 0,
  cancelId: 0,
  noLink: true,
})

/** The dialog for `asked`. */
export function confirmationDialog(asked: Confirmation): ConfirmationDialog {
  switch (asked.kind) {
    case 'relay':
      return dialog(
        'Keep this relay for sharing?',
        `Sharing from this computer will go through:\n\n${asked.address}\n\n` +
          "Keep it only if it is your household's own relay. Once someone is given access, " +
          'their check-ins are sent there, sealed so only they can open them.',
        "Don't keep it",
        'Keep this relay',
      )
    case 'viewer': {
      const whose = asked.person === null ? "this person's" : `${asked.person}'s`
      return dialog(
        `Let ${asked.viewer} see ${whose} check-ins?`,
        `Whose check-ins: ${asked.person ?? 'this person, not named on this computer yet'}\n` +
          `Who will see them: ${asked.viewer}\n` +
          `The pain note: ${asked.painNote ? 'shared with them' : 'not shared with them'}\n\n` +
          `The code on their phone should read:\n\n${asked.code}\n\n` +
          'Say yes only if the code on their phone is exactly this. If it is different, ' +
          'say no: someone else may be in the way.',
        "No, don't share",
        'Yes, share',
      )
    }
    case 'key':
      return dialog(
        'Keep this SmartSpectra key?',
        `The key ends in ${asked.ending}.\n\n` +
          'Readings run under the SmartSpectra account this key belongs to, and that account ' +
          "is told when each reading runs. Keep it only if it is your household's own key.",
        "Don't keep it",
        'Keep this key',
      )
  }
}

/** What a refusal says, back on the page. Nothing was kept. */
export const NOT_CONFIRMED: Record<Confirmation['kind'], string> = {
  relay: 'The relay was not kept: it was not confirmed. Nothing has changed.',
  viewer: 'Nobody was given access: it was not confirmed. The pairing is still open.',
  key: 'The key was not kept: it was not confirmed. Nothing has changed.',
}
