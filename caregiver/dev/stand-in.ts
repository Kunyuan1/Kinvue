import type { Keeping, Phone } from '../keeping'

/**
 * The shell, stood in for by a browser on this computer (KV-318), so the screens can be
 * tried before there is one (#179). **Never a phone's**: `secrets` belongs in the Keychain or
 * Keystore, and here it is `localStorage`, which any script on the page can read. Lint keeps
 * everything outside this folder from importing it.
 */
const place = (prefix: string): Keeping => ({
  read: async (name) => localStorage.getItem(`${prefix}/${name}`),
  write: async (name, text) => localStorage.setItem(`${prefix}/${name}`, text),
  remove: async (name) => localStorage.removeItem(`${prefix}/${name}`),
})

export const standIn: Phone = { secrets: place('secrets'), files: place('files') }

/**
 * A browser is held to its cross-origin rules, and the relay grants no origin anything. So
 * the request goes to this page's own server, which passes `/v1` on to the relay
 * (`vite.config.ts`), whichever address was typed.
 */
export const throughHere: typeof fetch = (input, init) =>
  fetch(new URL(new URL(String(input)).pathname, location.origin), init)
