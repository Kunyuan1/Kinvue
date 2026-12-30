import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
import { describe, expect, it, vi } from 'vitest'
import { resolveAppPage } from '../main/app-page'
import { keepToPage } from '../main/security'
import {
  USE_CARD_URL,
  USE_CLOSE_URL,
  USE_END_URL,
  USE_FIND_URL,
  type UseCardShown,
  useCardAnswer,
  useCardPage,
} from '../main/use-card-page'
import { momentOf } from '../shared/sharing'

/**
 * The pages a recovery card is used on (KV-342): what each says, that none can do anything of
 * itself, and that their window is made so, read from its source. What each press does is
 * `use-card.test.ts`'s.
 */

const RELAY = 'https://relay.example'
const AT = Date.UTC(2026, 11, 29, 15)
const ENDS = AT + 72 * 60 * 60 * 1000
const viewer = (fetchedAt: number | null) => ({ viewer: 'KEYOFAPHONE', enrolledAt: AT, fetchedAt })
const FORM: UseCardShown = { step: 'form', typed: { code: '', address: '' }, problem: null }
const FOUND: UseCardShown = { step: 'found', address: RELAY, viewers: [viewer(AT), viewer(null)], problem: null }
const USED: UseCardShown = { step: 'used', address: RELAY, at: AT, endsAt: ENDS, over: false }
const ALL: UseCardShown[] = [
  FORM,
  { ...FORM, problem: { field: null, words: 'No.' } },
  { step: 'asking', using: false },
  { step: 'asking', using: true },
  FOUND,
  { ...FOUND, viewers: [], problem: 'No.' },
  { step: 'unsure', address: RELAY },
  USED,
  { ...USED, over: true },
]
const text = (html: string): string =>
  html
    .replace(/<style>[\s\S]*?<\/style>/, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')

describe('the pages', () => {
  it('say who the relay knows of, and what using the card does, before it is used', () => {
    const said = text(useCardPage(FOUND))
    expect(said).toContain('2 phones can see the check-ins')
    expect(said).toContain(`Last fetched check-ins: ${momentOf(AT)}`)
    expect(said).toContain('no record of it fetching check-ins in the last 30 days')
    expect(said).toContain('The relay knows no names')
    expect(said).toContain('ends 72 hours from now, for everyone')
    expect(said).toContain('only the computer that takes the check-ins can cancel it')
    expect(said).toContain(RELAY)
    expect(said).not.toContain('KEYOFAPHONE')
  })

  // CLAUDE.md, review of #343: another computer, and perhaps a relative's hands on it.
  it.each(ALL)('never call the check-ins those of whoever is typing: %o', (shown) => {
    expect(text(useCardPage(shown))).not.toMatch(/\byours?\b/i)
  })

  it('draw the last time the protocol takes', () => {
    const last = 8.64e15 - 72 * 60 * 60 * 1000
    expect(text(useCardPage({ ...FOUND, viewers: [{ viewer: 'v', enrolledAt: last, fetchedAt: last }] }))).toContain('275760')
    expect(text(useCardPage({ ...USED, at: last, endsAt: 8.64e15 }))).toContain('sharing ends')
  })

  it('say one phone as one, and none as nobody, still offering the card', () => {
    expect(text(useCardPage({ ...FOUND, viewers: [viewer(null)] }))).toMatch(/1 phone can see.*whose it is/)
    const none = useCardPage({ ...FOUND, viewers: [] })
    expect(text(none)).toContain('Nobody can see the check-ins now')
    expect(text(none)).not.toContain('Everyone is told')
    expect(none).toContain(USE_END_URL)
  })

  it('say when sharing ends, and once it has, that it did', () => {
    const used = text(useCardPage(USED))
    expect(used).toContain(`On ${momentOf(ENDS)} sharing ends for everyone.`)
    expect(used).toContain('it can cancel this until then')
    const over = text(useCardPage({ ...USED, over: true }))
    expect(over).toContain(`on ${momentOf(ENDS)} sharing ended for everyone`)
    expect(over).toContain('One that never connects again keeps them')
  })

  it.each(ALL)('have no script, load nothing, and lead only to their own three buttons: %o', (shown) => {
    const page = useCardPage(shown)
    expect(page).not.toMatch(/<script|<img|<link|<iframe|<a\b|\son\w+=|url\(|method=|formaction/i)
    for (const [, to] of page.matchAll(/action="([^"]*)"/g)) {
      expect([USE_FIND_URL, USE_END_URL, USE_CLOSE_URL]).toContain(to)
    }
    // One place to start reading, with no script to put the focus there.
    expect(page.match(/ autofocus/g)).toHaveLength(1)
  })

  it('write what was typed as text, whatever is in it', () => {
    const bad = `"><img src=x>&'`
    const page = useCardPage({
      step: 'form',
      typed: { code: bad, address: bad },
      problem: { field: 'address', words: bad },
    })
    expect(page).not.toContain('<img')
    expect(page.match(/&#34;&#62;&#60;img src=x&#62;&#38;&#39;/g)).toHaveLength(3)
    expect(useCardPage({ ...FOUND, address: bad, problem: bad })).not.toContain('<img')
  })

  it('draw their fields as tall as the app’s, with an edge that shows (KV-20; review of #356)', () => {
    const page = useCardPage(FORM)
    const field = /\ninput \{([^}]*)\}/.exec(page)?.[1]
    expect(field).toMatch(/box-sizing: border-box;.* min-height: 3rem;.* border: 2px solid #595959;/)
    // One with a problem stands out from the rest by more than its colour.
    expect(page).toMatch(/\ninput\[aria-invalid\] \{ border: 3px /)
  })

  it('tie a problem to its field', () => {
    const page = useCardPage({ ...FORM, problem: { field: 'address', words: 'No.' } })
    expect(page).toMatch(/<input id="address"[^>]*aria-describedby="problem address-hint" aria-invalid="true" autofocus>/)
    expect(page).toMatch(/<input id="code"[^>]*aria-describedby="code-hint">/)
  })

  it('are answered with their style and their forms allowed, and nothing else', async () => {
    const answer = useCardAnswer('the page')
    expect(await answer.text()).toBe('the page')
    expect(answer.headers.get('cache-control')).toBe('no-store')
    expect(answer.headers.get('content-security-policy')).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action kinvue-card:",
    )
    expect(useCardAnswer(null).status).toBe(404)
  })
})

describe('the window, read from its source', () => {
  const path = join(__dirname, '../main/use-card-window.ts')
  const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true)
  const settings = new Map<string, string>()
  const constants = new Map<string, string>()
  const visit = (n: ts.Node): void => {
    if (ts.isPropertyAssignment(n)) settings.set(n.name.getText(source), n.initializer.getText(source))
    if (ts.isVariableDeclaration(n) && n.initializer !== undefined) {
      constants.set(n.name.getText(source), n.initializer.getText(source))
    }
    ts.forEachChild(n, visit)
  }
  visit(source)

  it('runs no script, is sandboxed, and has no bridge to the app', () => {
    expect(settings.get('javascript')).toBe('false')
    expect(settings.get('sandbox')).toBe('true')
    expect(settings.get('contextIsolation')).toBe('true')
    expect(settings.get('nodeIntegration')).toBe('false')
    expect(settings.get('devTools')).toBe('false')
    expect(settings.has('preload')).toBe(false)
  })

  it('keeps its session in memory, and apart from the printed card’s', () => {
    expect(settings.get('session')).toBe('useSession()')
    expect(constants.get('own')).toBe('session.fromPartition(PARTITION)')
    expect(constants.get('PARTITION')).toBe("'kinvue-use-card'")
  })

  it('goes nowhere a button leads, answers only for its own page, and logs no address pressed', () => {
    expect(source.text).toMatch(/on\('will-frame-navigate', \(details\) => \{\s*details\.preventDefault\(\)/)
    expect(source.text).toContain('url === USE_CARD_URL ? ')
    for (const [, logged] of source.text.matchAll(/console\.\w+\(([^\n]*)\)/g)) expect(logged).not.toMatch(/url|details/)
  })

  it('has its presses refused by main’s guard too, at the same event', () => {
    for (const dev of ['', 'http://localhost:5173/']) {
      const { page } = resolveAppPage(dev, 'app://kinvue/index.html')
      const listeners = new Map<string, (details: { url: string; preventDefault: () => void }) => void>()
      keepToPage({ on: (event: string, listener) => listeners.set(event, listener) }, page)
      for (const url of [USE_CARD_URL, `${USE_FIND_URL}?code=x&address=y`, USE_END_URL, USE_CLOSE_URL]) {
        const preventDefault = vi.fn()
        listeners.get('will-frame-navigate')?.({ url, preventDefault })
        expect(preventDefault).toHaveBeenCalledTimes(1)
      }
    }
  })
})
