import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig } from 'vite'

/**
 * The page of the phone's app: `npm run build -w caregiver` (KV-327). Written straight into the
 * Android project, where Gradle packs it: nothing is copied or configured in between.
 */
export default defineConfig({
  root: import.meta.dirname,
  plugins: [react(), tailwindcss()],
  build: {
    outDir: resolve(import.meta.dirname, '../android/app/src/main/assets/public'),
    emptyOutDir: true,
    // `minWebViewVersion`, in the shell's capacitor.config.json; shell.test.ts holds them equal.
    target: 'chrome111',
  },
})
