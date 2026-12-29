import { CARD_URL, CARD_WAITING, type CardNote, cardPage, type CardShown } from './card-page'

/**
 * Where a recovery card is shown, one at a time (KV-340): which window opens, hides, comes back
 * or goes, and when. `card-window.ts` makes the windows themselves.
 *
 * A card made since has made the one before void, whether or not the relay's answer came. So
 * what matters here is that no window is left offering to print a card that may be void
 * (reviews of #341).
 *
 * No Electron import, so the plain suite runs it.
 */

/** A window to show a card in, whatever draws it. */
export interface CardFrame {
  /** Loads the page at its address again. Rejects when it could not be. */
  load(): Promise<void>
  show(): void
  hide(): void
  /** Closed at once, with nothing asked. */
  destroy(): void
  isDestroyed(): boolean
  /** Through the system's own dialog; `done` once that is over, whatever it came to. */
  print(done: (printed: boolean, why: string) => void): void
}

/** What makes a frame, not yet seen: its page is at `url`, and it says what befalls it. */
export type FrameMaker = (its: {
  url: string
  /** The page's print button was pressed. */
  onPrint: () => void
  onClosed: () => void
}) => CardFrame

/** Somewhere to show a card, opened before the card is made (review of #341). */
export interface CardPlace {
  /** Shows it. Whether it could be: when not, nobody has its code. */
  show(card: CardShown): Promise<boolean>
  /** There is no card to show. `beforeWorks`: the one shown before still does, so it is back. */
  drop(beforeWorks: boolean): void
}

/**
 * A place for a card; `printing` when the card before is still in the system's print dialog,
 * which nothing here can take back; or null when no window could be opened.
 */
export type OpenedPlace = CardPlace | 'printing' | null

export interface CardPlaces {
  /** The page at `url`, or null: each window has an address of its own, and gets only its page. */
  pageAt(url: string): string | null
  open(make: FrameMaker): Promise<OpenedPlace>
}

interface Shown {
  frame: CardFrame
  printing: boolean
}

export function createCardPlaces(): CardPlaces {
  const pages = new Map<string, string>()
  /** The one a card is shown in now, or is about to be. */
  let current: Shown | null = null
  let opened = 0

  return {
    pageAt: (url) => pages.get(url) ?? null,

    async open(make) {
      const before = current
      // Finished once the new card is made, it would put a void card on paper beside the new one.
      if (before?.printing === true) return 'printing'
      const beforeThere = (): boolean => before !== null && !before.frame.isDestroyed()
      // Out of the way first, so nothing more can be pressed in it.
      if (beforeThere()) before?.frame.hide()

      opened += 1
      const url = `${CARD_URL}${String(opened)}`
      pages.set(url, CARD_WAITING)
      let mine: Shown | null = null
      let card: CardShown | null = null

      const drop = (beforeWorks: boolean): void => {
        if (mine !== null && !mine.frame.isDestroyed()) mine.frame.destroy()
        pages.delete(url)
        if (current === mine) current = null
        if (!beforeThere()) return
        if (beforeWorks) {
          current = before
          before?.frame.show()
        } else before?.frame.destroy()
      }

      const onPrint = (): void => {
        // Pressed again under the system's own dialog, it would be said not to have printed. And
        // a press still on its way as the window was hidden is for a card about to be void.
        if (mine === null || card === null || mine.printing || current !== mine) return
        const { frame } = mine
        const its = mine
        const of = card
        its.printing = true
        frame.print((printed, why) => {
          its.printing = false
          // Said on the page either way: with no printer, nothing else would say so.
          if (!printed) console.error(`The recovery card was not printed: ${why}`)
          if (frame.isDestroyed()) return
          const note: CardNote = printed ? 'printed' : 'not-printed'
          pages.set(url, cardPage(of, note))
          frame.load().catch((err: unknown) => {
            console.error('The recovery card could not be drawn again.', err)
          })
        })
      }

      try {
        const frame = make({
          url,
          onPrint,
          onClosed: () => {
            pages.delete(url)
            if (current === mine) current = null
          },
        })
        mine = { frame, printing: false }
        current = mine
        await frame.load()
      } catch (err) {
        console.error("The recovery card's window could not be opened.", err)
        drop(true)
        return null
      }
      const { frame } = mine
      if (frame.isDestroyed()) {
        drop(true)
        return null
      }
      return {
        async show(made) {
          if (beforeThere()) before?.frame.destroy()
          if (frame.isDestroyed()) return false
          card = made
          pages.set(url, cardPage(made, null))
          try {
            await frame.load()
          } catch (err) {
            console.error('The recovery card could not be shown.', err)
            if (!frame.isDestroyed()) frame.destroy()
          }
          if (frame.isDestroyed()) return false
          frame.show()
          return true
        },
        drop,
      }
    },
  }
}
