import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * That each app draws the shared components in their colours and classes (KV-318). Tailwind
 * makes only the classes it finds below the page's own folder, so an app that did not name
 * `ui/` would draw a card with whatever classes it happened to use elsewhere, and every test
 * that reads the DOM would pass. The colours' contrast is `app/tests/accessibility.test.tsx`'s.
 */
const UI = resolve(__dirname, '..')

describe('each app that draws ui/', () => {
  it.each(['../../app/renderer/styles.css', '../../caregiver/screens/styles.css'])(
    'has Tailwind read its classes, and takes its theme: %s',
    (path) => {
      const file = resolve(__dirname, path)
      const css = readFileSync(file, 'utf8')
      const sources = [...css.matchAll(/^@source '([^']+)';$/gm)].map((m) =>
        resolve(dirname(file), m[1] ?? ''),
      )
      expect(sources).toContain(UI)
      const tailwind = css.indexOf("@import 'tailwindcss';")
      expect(tailwind).toBeGreaterThanOrEqual(0)
      expect(css.indexOf("@import '@kinvue/ui/theme.css';")).toBeGreaterThan(tailwind)
    },
  )
})
