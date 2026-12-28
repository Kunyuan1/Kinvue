import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig } from 'vite'

/**
 * The caregiver's screens in a browser on this computer: `npm run dev -w caregiver`, beside
 * `npm run relay`. Its own server passes the relay's routes on, since a browser may not ask
 * the relay itself (`stand-in.ts`). Bound to this machine alone.
 */
const RELAY = process.env.KINVUE_RELAY_URL ?? 'http://127.0.0.1:8787'

export default defineConfig({
  root: import.meta.dirname,
  plugins: [react(), tailwindcss()],
  server: { host: '127.0.0.1', port: 5180, strictPort: true, proxy: { '/v1': RELAY } },
})
