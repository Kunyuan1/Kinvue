import { BrowserWindow, type Session, session } from 'electron'
import { CARD_CLOSE_URL, CARD_PRINT_URL, CARD_SCHEME, cardAnswer } from './card-page'
import { type CardFrame, createCardPlaces, type OpenedPlace } from './card-place'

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
 * - **One at a time.** Which window opens, hides, comes back or goes is `card-place.ts`'s.
 */

/** No `persist:`, so Chromium keeps nothing of it on disk. */
const PARTITION = 'kinvue-card'

const places = createCardPlaces()

function cardSession(): Session {
  const own = session.fromPartition(PARTITION)
  if (!own.protocol.isProtocolHandled(CARD_SCHEME)) {
    own.protocol.handle(CARD_SCHEME, ({ url }) => cardAnswer(places.pageAt(url)))
    // A partition starts with no handlers, so it is refused everything here too (KV-29).
    own.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
    own.setPermissionCheckHandler(() => false)
  }
  return own
}

/** Opens somewhere to show a card over `parent`, not yet seen. See `createCardPlaces`. */
export const openCard = (parent: BrowserWindow): Promise<OpenedPlace> =>
  places.open(({ url, onPrint, onClosed }): CardFrame => {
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
    window.on('closed', onClosed)
    // Refused here too, whatever main's guard on every window (`index.ts`) comes to refuse. Not
    // at `will-navigate`: that guard refuses the press at this earlier event, and a navigation
    // refused here never gets as far as that one. Seen in the built app.
    window.webContents.on('will-frame-navigate', (details) => {
      details.preventDefault()
      if (details.url === CARD_PRINT_URL) onPrint()
      // Once this event is over: it is the window's own.
      else if (details.url === CARD_CLOSE_URL) setImmediate(() => window.close())
    })
    return {
      load: () => window.loadURL(url),
      show: () => window.show(),
      hide: () => window.hide(),
      destroy: () => window.destroy(),
      isDestroyed: () => window.isDestroyed(),
      print: (done) => {
        window.webContents.print({ silent: false, printBackground: false }, done)
      },
    }
  })
