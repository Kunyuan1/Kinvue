import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import {
  cardAnswer,
  CARD_CLOSE_URL,
  cardPage,
  CARD_PRINT_URL,
  type CardShown,
  CARD_URL,
} from '../main/card-page'
import { resolveAppPage } from '../main/app-page'
import { isAppUrl } from '../main/security'

/**
 * The recovery card as main shows it (KV-340): what the paper says, that the page can do
 * nothing, and that its window is made so. What the window does when it is run is seen in the
 * built app; its settings are read from its source here, as the dashboard's are.
 */

const CARD: CardShown = {
  code: '7K3M-9QXA-2BCD-EFGH-JKMN-PQRS-TVWX',
  address: 'https://relay.example',
  madeOn: '29 December 2026',
}
const text = (html: string): string =>
  html
    .replace(/<style>[\s\S]*?<\/style>/, '')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')

describe('the card', () => {
  it('has the code, the relay, the day and what it does', () => {
    const said = text(cardPage(CARD, null))
    expect(said).toContain(CARD.code)
    expect(said).toContain('https://relay.example')
    expect(said).toContain('Made on 29 December 2026.')
    expect(said).toContain('72 hours later it ends for all of them')
    expect(said).toContain('It cannot let anyone new see them.')
    expect(said).toContain('Making a new card stops this one working.')
  })

  it('says what printing came to once it was tried, and nothing of it before', () => {
    expect(cardPage(CARD, null)).not.toContain('role="status"')
    expect(text(cardPage(CARD, 'printed'))).toContain('Sent to the printer.')
    expect(text(cardPage(CARD, 'not-printed'))).toContain('Nothing was printed.')
  })

  it('prints neither its buttons nor what they say', () => {
    const page = cardPage(CARD, 'printed')
    const screenOnly = page.slice(page.indexOf('<div class="screen">'), page.indexOf('<h1>'))
    for (const url of [CARD_PRINT_URL, CARD_CLOSE_URL]) expect(screenOnly).toContain(`href="${url}"`)
    expect(screenOnly).toContain('role="status"')
    expect(page.replace(screenOnly, '')).not.toMatch(/href=|role="status"/)
    expect(page).toMatch(/@media print \{ \.screen \{ display: none; \}/)
  })

  it('writes an address as text, whatever is in it', () => {
    const page = cardPage({ ...CARD, address: `https://a.example/<img src=x>&"'` }, null)
    expect(page).not.toContain('<img')
    expect(page).toContain('https://a.example/&#60;img src=x&#62;&#38;&#34;&#39;')
  })

  it('has no script, and nothing it loads', () => {
    expect(cardPage(CARD, 'printed')).not.toMatch(/<script|<img|<link|<iframe|<form|\son\w+=|url\(/i)
  })
})

describe('what the window is answered', () => {
  it('is the page at its own address, kept nowhere and allowed nothing but its style', async () => {
    const answer = cardAnswer(CARD_URL, 'the page')
    expect(answer.status).toBe(200)
    expect(await answer.text()).toBe('the page')
    expect(answer.headers.get('cache-control')).toBe('no-store')
    expect(answer.headers.get('content-security-policy')).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
    )
  })

  it('is nothing anywhere else, or once no card is shown', () => {
    expect(cardAnswer(CARD_PRINT_URL, 'the page').status).toBe(404)
    expect(cardAnswer(`${CARD_URL}other`, 'the page').status).toBe(404)
    expect(cardAnswer(CARD_URL, null).status).toBe(404)
  })
})

describe('the window, read from its source', () => {
  const path = join(__dirname, '../main/card-window.ts')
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

  it('keeps its session in memory: a partition named persist: is written to disk', () => {
    expect(settings.get('session')).toBe('cardSession()')
    expect(constants.get('own')).toBe('session.fromPartition(PARTITION)')
    expect(constants.get('PARTITION')).toBe("'kinvue-card'")
  })

  // At `will-navigate` its buttons did nothing: main's guard refuses the press before that.
  it('goes nowhere a link leads, and reads its buttons where main’s guard has not ended the press', () => {
    expect(source.text).not.toContain("on('will-navigate'")
    expect(source.text).toMatch(/on\('will-frame-navigate', \(details\) => \{\s*details\.preventDefault\(\)/)
  })
  // Review of #341: hidden before the relay is asked, and closed unless it still works.
  it('opens unseen, and hides the card before as it does', () => {
    expect(settings.get('show')).toBe('false')
    const opened = source.text.indexOf('before.window.hide()')
    expect(opened).toBeGreaterThan(source.text.indexOf('await window.loadURL(CARD_URL)'))
    expect(opened).toBeLessThan(source.text.indexOf('async show(made)'))
    expect(source.text).toContain('if (!beforeWorks) before.window.destroy()')
  })

  // Review of #341: the buttons stand on two listeners of one event, in two files.
  it('has its presses refused by main’s guard too, at the same event', () => {
    const index = readFileSync(join(__dirname, '../main/index.ts'), 'utf8')
    expect(index).toMatch(
      /contents\.on\("will-frame-navigate", \(details\) => \{\s*if \(!isAppUrl\(details\.url, page\)\) details\.preventDefault\(\);/,
    )
    for (const dev of ['', 'http://localhost:5173/']) {
      const { page } = resolveAppPage(dev, 'app://kinvue/index.html')
      for (const url of [CARD_URL, CARD_PRINT_URL, CARD_CLOSE_URL]) expect(isAppUrl(url, page)).toBe(false)
    }
  })
})
