import { BrowserWindow, session, type Session } from 'electron'
import {
  cardAnswer,
  CARD_CLOSE_URL,
  type CardNote,
  cardPage,
  CARD_PRINT_URL,
  CARD_SCHEME,
  type CardShown,
  CARD_URL,
  CARD_WAITING,
  type CardPlace,
} from './card-page'

/**
 * The window a recovery card is shown in, once (KV-340): drawn by the main process over the
 * dashboard's, whose page never has the code (`card-page.ts`).
 *
 * - **Nothing in it can act.** Scripts are off, it is sandboxed, and it has no preload, so no
 *   call to the app; IPC is answered only for Kinvue's own page in any case (KV-29). Its two
 *   buttons are links, read here as they are pressed and gone to by nobody.
 * - **Nothing of it is written down** by the app. Its session is a partition kept in memory,
 *   and the page is answered from memory while the window is open. Printing hands it to the
 *   operating system, which may keep a copy until it is printed.
 * - **One at a time.** A card made since has made the one before void, so a window still
 *   showing that is hidden before the relay is asked, and then closed.
 */

/** No `persist:`, so Chromium keeps nothing of it on disk. */
const PARTITION = 'kinvue-card'

/** A window for a card, and the page it is answered with. */
interface Shown {
  window: BrowserWindow
  page: string
}
/** The one a card is shown in now, or is about to be. */
let shown: Shown | null = null

function cardSession(): Session {
  const own = session.fromPartition(PARTITION)
  if (!own.protocol.isProtocolHandled(CARD_SCHEME)) {
    own.protocol.handle(CARD_SCHEME, ({ url }) => cardAnswer(url, shown?.page ?? null))
    // A partition starts with no handlers, so it is refused everything here too (KV-29).
    own.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
    own.setPermissionCheckHandler(() => false)
  }
  return own
}

/**
 * Opens a window for a card over `parent`, not yet seen, before the card is made: whatever can
 * fail does so while the card before still works (review of #341). Null when it could not be.
 *
 * A window still showing the card before is hidden at once, since that card is about to be void
 * and must not be printed. It goes for good once the new one is shown, or may be: `drop` gives
 * it back only when told that card still works.
 */
export async function openCard(parent: BrowserWindow): Promise<CardPlace | null> {
  const before = shown
  const window = new BrowserWindow({
    parent,
    show: false,
    width: 760,
    height: 900,
    minWidth: 480,
    minimizable: false,
    autoHideMenuBar: true,
    title: 'Kinvue recovery card',
    backgroundColor: '#ffffff',
    webPreferences: {
      session: cardSession(),
      javascript: false,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      devTools: false,
      spellcheck: false,
    },
  })
  const mine: Shown = { window, page: CARD_WAITING }
  let card: CardShown | null = null
  shown = mine
  window.on('closed', () => {
    if (shown === mine) shown = null
  })
  const drop = (beforeWorks: boolean): void => {
    if (!window.isDestroyed()) window.destroy()
    if (before === null || before.window.isDestroyed()) return
    if (!beforeWorks) before.window.destroy()
    else {
      shown = before
      before.window.show()
    }
  }

  const say = (note: CardNote): void => {
    if (window.isDestroyed() || card === null) return
    mine.page = cardPage(card, note)
    // Another's window is opening over this one, and the address answers with that one's page.
    if (shown !== mine) return
    window.loadURL(CARD_URL).catch((err: unknown) => {
      console.error('The recovery card could not be drawn again.', err)
    })
  }
  let printing = false
  const print = (): void => {
    // Pressed again under the system's own dialog, it would be said not to have printed.
    if (printing) return
    printing = true
    window.webContents.print({ silent: false, printBackground: false }, (printed, why) => {
      printing = false
      // Said on the page either way: with no printer, nothing else would say so.
      if (!printed) console.error(`The recovery card was not printed: ${why}`)
      say(printed ? 'printed' : 'not-printed')
    })
  }
  // Refused here too, whatever main's guard on every window (`index.ts`) comes to refuse. Not at
  // `will-navigate`: that guard refuses the press at this earlier event, and a navigation
  // refused here never gets as far as that one. Seen in the built app.
  window.webContents.on('will-frame-navigate', (details) => {
    details.preventDefault()
    if (details.url === CARD_PRINT_URL) print()
    // Once this event is over: it is the window's own.
    else if (details.url === CARD_CLOSE_URL) setImmediate(() => window.close())
  })

  try {
    await window.loadURL(CARD_URL)
  } catch (err) {
    console.error("The recovery card's window could not be opened.", err)
    drop(true)
    return null
  }
  if (window.isDestroyed()) {
    drop(true)
    return null
  }
  if (before !== null && !before.window.isDestroyed()) before.window.hide()
  return {
    async show(made) {
      if (before !== null && !before.window.isDestroyed()) before.window.destroy()
      if (window.isDestroyed()) return false
      card = made
      mine.page = cardPage(made, null)
      try {
        await window.loadURL(CARD_URL)
      } catch (err) {
        console.error('The recovery card could not be shown.', err)
        if (!window.isDestroyed()) window.destroy()
      }
      if (window.isDestroyed()) return false
      window.show()
      return true
    },
    drop,
  }
}
