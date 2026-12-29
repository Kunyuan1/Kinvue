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
 *   showing that is closed.
 */

/** No `persist:`, so Chromium keeps nothing of it on disk. */
const PARTITION = 'kinvue-card'

/** The card's window now, and its page. */
let shown: { window: BrowserWindow; page: string } | null = null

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

/** Shows `card` over `parent`. Whether it could be: when not, nobody has its code. */
export async function showCard(parent: BrowserWindow, card: CardShown): Promise<boolean> {
  shown?.window.destroy()
  const window = new BrowserWindow({
    parent,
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
  const mine = { window, page: cardPage(card, null) }
  shown = mine
  window.on('closed', () => {
    if (shown === mine) shown = null
  })

  const say = (note: CardNote): void => {
    if (window.isDestroyed()) return
    mine.page = cardPage(card, note)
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
  // Not `will-navigate`: main's guard on every window refuses the press at this earlier event,
  // and a navigation refused here never gets as far as that one. Seen in the built app.
  window.webContents.on('will-frame-navigate', (details) => {
    details.preventDefault()
    if (details.url === CARD_PRINT_URL) print()
    // Once this event is over: it is the window's own.
    else if (details.url === CARD_CLOSE_URL) setImmediate(() => window.close())
  })

  try {
    await window.loadURL(CARD_URL)
    return !window.isDestroyed()
  } catch (err) {
    console.error('The recovery card could not be shown.', err)
    if (!window.isDestroyed()) window.destroy()
    return false
  }
}
