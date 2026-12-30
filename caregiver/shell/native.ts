import type { Keeping, Phone } from '../keeping'
import type { DailyReminder, Reminding } from '../reminder'

/**
 * The phone's half of the client, as the app's own native code answers it (KV-327):
 * `PhonePlugin.java`. Nothing else in caregiver/ knows there is a shell.
 */
export interface Native {
  /** Waits until the phone has been unlocked for this app. */
  read(what: { place: Place; name: string }): Promise<{ kept: boolean; text?: string }>
  write(what: { place: Place; name: string; text: string }): Promise<unknown>
  remove(what: { place: Place; name: string }): Promise<unknown>
  request(what: {
    id: string
    url: string
    method: string
    headers: Record<string, string>
    body: string | null
  }): Promise<{ status: number; body: string }>
  stop(what: { id: string }): Promise<unknown>
  reminder(): Promise<ReminderTold>
  /** Asks to show notifications first, where the phone has that asked. */
  remindAt(what: { at: string }): Promise<ReminderTold>
  remindNoMore(): Promise<ReminderTold>
}

/** With no `at` when it is off. */
interface ReminderTold {
  at?: string
  allowed: boolean
}

type Place = 'secrets' | 'files'

const placeOf = (native: Native, place: Place): Keeping => ({
  read: async (name) => {
    const { kept, text } = await native.read({ place, name })
    if (!kept) return null
    // Never as nothing kept: whoever asked would write over it.
    if (typeof text !== 'string') throw new Error(`${name} is kept, and was not handed over`)
    return text
  },
  write: async (name, text) => {
    await native.write({ place, name, text })
  },
  remove: async (name) => {
    await native.remove({ place, name })
  },
})

export const phoneOf = (native: Native): Phone => ({
  secrets: placeOf(native, 'secrets'),
  files: placeOf(native, 'files'),
})

export function reminderOf(native: Native): DailyReminder {
  const told = ({ at, allowed }: ReminderTold): Reminding => ({ at: at ?? null, allowed })
  return {
    read: async () => told(await native.reminder()),
    set: async (at) => told(await native.remindAt({ at })),
    off: async () => told(await native.remindNoMore()),
  }
}

/** Answers a `Response` may carry no body with, however empty. */
const BODILESS = [204, 205, 304]

/**
 * `fetch` made by the phone and not the page, for `relay-client.ts` alone: the relay grants no
 * web origin anything. What the page's own would have been told by `redirect`, `credentials` and
 * the rest, `RelayRequest.java` does always; an option it would not keep to is refused here.
 */
export function fetchThrough(native: Native): typeof fetch {
  return async (input, init = {}) => {
    const { method = 'GET', headers, body = null, redirect, credentials, signal } = init
    if (redirect !== 'error' || credentials !== 'omit') {
      throw new TypeError('the phone follows no redirect and keeps no cookie')
    }
    // Its method, headers and body would be left behind.
    if (input instanceof Request) throw new TypeError('the phone takes an address, and the rest beside it')
    if (body !== null && typeof body !== 'string') throw new TypeError('the phone sends text alone')
    signal?.throwIfAborted()
    // Not a count: that starts again when the page does, and the phone's side does not.
    const id = crypto.randomUUID()
    const given = new AbortController()
    try {
      const { status, body: text } = await Promise.race([
        native.request({
          id,
          url: String(input),
          method,
          headers: Object.fromEntries(new Headers(headers)),
          body,
        }),
        new Promise<never>((_, fail) => {
          signal?.addEventListener(
            'abort',
            () => {
              native.stop({ id }).catch(() => undefined)
              fail(signal.reason as Error)
            },
            { signal: given.signal },
          )
        }),
      ])
      return new Response(BODILESS.includes(status) ? null : text, { status })
    } finally {
      given.abort()
    }
  }
}
