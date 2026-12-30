export { useFocusWhenShown } from '@kinvue/ui/focus'

/**
 * The cared-for person's path: Take a reading, the capture, the card that says
 * what it measured, and the four questions (KV-20); and *Sharing check-ins*,
 * where they decide who sees their check-ins (KV-355). All of that section is,
 * though whoever looks after the computer may be the one to type the relay's
 * address: a step in smaller text would stand between the person and their own
 * decision, and larger text costs the other reader nothing (review of #356).
 *
 * So is the way to use a recovery card, on the first screen too, where all else
 * is the caregiver's: it is there for someone whose own computer is gone.
 *
 * Everywhere else is the caregiver's, at a desk. These are read by an older
 * adult who may not have a steady hand or sharp eyes, so they are sized for
 * that, not for a developer's laptop: no text under 18px, no control under
 * 48px tall, and each control outlined in `--color-control`, which clears 3:1
 * where `--color-line` did not — a button drawn in the card's edge colour read
 * as text. Written once so the path cannot drift apart screen by screen.
 */

/**
 * Any control on the path. 48px tall, 18px text. Disabled while a removal is
 * being asked about (review of #314), faded as `PERSON_PRIMARY` is and checked
 * with it, and with no hover then to say it could be pressed.
 */
export const PERSON_BUTTON =
  'min-h-12 rounded-lg border-2 border-(--color-control) px-5 py-2 text-lg ' +
  'enabled:hover:border-(--color-ink) disabled:cursor-not-allowed disabled:opacity-50'

/**
 * The step forward: Take a reading, Finish. Outlined in ink, not grey, so its
 * hover cannot brighten the edge as `PERSON_BUTTON`'s does; it fills instead,
 * as both buttons did before KV-20 (review of #196). Disabled while Finish is
 * saving: ink at half opacity still clears 4.5:1, which
 * app/tests/accessibility.test.tsx computes rather than assumes.
 */
export const PERSON_PRIMARY =
  'min-h-12 rounded-lg border-2 border-(--color-ink) px-6 py-2 text-lg font-medium ' +
  'hover:bg-(--color-raised) disabled:cursor-not-allowed disabled:opacity-50'

/**
 * One of several things to pick, a full-width row: an answer to a question, a
 * name at *Who is taking the reading?* (KV-18). 64px tall, 20px text, bigger
 * than `PERSON_BUTTON` because it is what the whole screen is for. Its border
 * colour is the caller's, which knows whether it is chosen.
 */
export const PERSON_CHOICE =
  'flex min-h-16 w-full items-center rounded-xl border-2 bg-(--color-raised) px-5 py-3 ' +
  'text-left text-xl'

/** A field to type in: as tall as a button, and edged as one. */
export const PERSON_FIELD =
  'min-h-12 min-w-64 rounded-lg border-2 border-(--color-control) bg-(--color-raised) px-3 py-2 text-lg'

/** A line the person reads beside the main one: still 18px, only quieter. */
export const PERSON_NOTE = 'text-lg text-(--color-muted)'
