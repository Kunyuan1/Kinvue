/**
 * The sizes of the phone's own controls and text (KV-318). Many who look after an older adult
 * are older themselves, and this is held in one hand: no control under 48px tall, each
 * outlined in `--color-control`, which clears 3:1. `styles.css` sets the page an eighth
 * larger than a browser's default, which is what lifts the shared card's small print.
 */
export const BUTTON =
  'min-h-12 rounded-lg border-2 border-(--color-control) px-5 py-2 disabled:opacity-50'

/** The step forward. Outlined in ink, so it is told from the others by more than its place. */
export const PRIMARY =
  'min-h-12 rounded-lg border-2 border-(--color-ink) px-5 py-2 font-medium disabled:opacity-50'

export const FIELD =
  'mt-1 block min-h-12 w-full rounded-lg border-2 border-(--color-control) bg-transparent px-3 py-2'

/** Something to know, beside the cards rather than about the person: a line, not a colour. */
export const NOTE = 'rounded-lg border border-(--color-line) p-4 text-(--color-muted)'

/**
 * Something with a day to it (KV-344): told from a note by its edge and its ink. Not amber, which
 * on this screen is a verdict about the person, whose card is right below.
 */
export const NOTICE = 'rounded-lg border-2 border-(--color-ink) p-4'
