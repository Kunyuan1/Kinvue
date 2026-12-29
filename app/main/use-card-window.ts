import { BrowserWindow, type Session, session } from 'electron'
import { CARD_SCHEME } from './card-page'
import { createCardUse } from './use-card'
import { USE_CARD_URL, useCardAnswer } from './use-card-page'

/**
 * The window a recovery card is typed into and used from (KV-342), drawn by the main process
 * over the dashboard's, whose page never has the code. As the card's own window is
 * (`card-window.ts`): no script, no preload, a session kept in memory, and every press read here
 * and gone to by nobody. One at a time: asked for again, it is the one already open.
 */

/** No `persist:`, so Chromium keeps nothing of it on disk. */
const PARTITION = 'kinvue-use-card'

let open: { window: BrowserWindow; page: () => string } | null = null

function useSession(): Session {
  const own = session.fromPartition(PARTITION)
  if (!own.protocol.isProtocolHandled(CARD_SCHEME)) {
    own.protocol.handle(CARD_SCHEME, ({ url }) =>
      useCardAnswer(url === USE_CARD_URL ? (open?.page() ?? null) : null),
    )
    // A partition starts with no handlers, so it is refused everything here too (KV-29).
    own.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
    own.setPermissionCheckHandler(() => false)
  }
  return own
}

/** Opens the window over `parent`, or brings the one there is to the front. Rejects if it cannot. */
export async function openUseCard(parent: BrowserWindow): Promise<void> {
  if (open !== null) {
    open.window.focus()
    return
  }
  const window = new BrowserWindow({
    parent,
    show: false,
    width: 760,
    height: 820,
    minWidth: 480,
    minimizable: false,
    autoHideMenuBar: true,
    title: 'Use a recovery card',
    backgroundColor: '#ffffff',
    webPreferences: {
      session: useSession(),
      javascript: false,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      devTools: false,
      spellcheck: false,
    },
  })
  const use = createCardUse({
    draw: async () => {
      if (!window.isDestroyed()) await window.loadURL(USE_CARD_URL)
    },
  })
  const mine = { window, page: use.page }
  open = mine
  window.on('closed', () => {
    use.closed()
    if (open === mine) open = null
  })
  window.webContents.on('will-frame-navigate', (details) => {
    details.preventDefault()
    const { url } = details
    // Once this event is over: it is the window's own.
    setImmediate(() => {
      use.pressed(url).then(
        (then) => {
          if (then === 'close' && !window.isDestroyed()) window.close()
        },
        (err: unknown) => {
          // Never the address pressed, which has the code in it.
          console.error('The window for using a recovery card could not be drawn.', err)
        },
      )
    })
  })
  try {
    await window.loadURL(USE_CARD_URL)
    window.show()
  } catch (err) {
    if (!window.isDestroyed()) window.destroy()
    throw err
  }
}
