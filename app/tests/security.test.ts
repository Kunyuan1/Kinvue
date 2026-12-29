import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { APP_PAGE_URL } from '../main/app-protocol'
import { resolveAppPage, resolverRules, RESOLVE_NOTHING } from '../main/app-page'
import { isAppUrl, isTrustedSender, keepToPage } from '../main/security'

/**
 * The window's trust boundary (KV-29): the one page the window may be at, and
 * the only frame the main process answers. Built both ways the app runs: the
 * dev server, and the built page at `app://kinvue/` (KV-19).
 */
const BUILT_URL = APP_PAGE_URL
const DEV = resolveAppPage('http://localhost:5173', BUILT_URL).page
const BUILT = resolveAppPage(undefined, BUILT_URL).page

describe('resolveAppPage', () => {
  it('is the dev server when electron-vite names one, and the app:// page otherwise', () => {
    expect(DEV).toEqual({ kind: 'dev', origin: 'http://localhost:5173', url: 'http://localhost:5173/' })
    expect(BUILT).toEqual({
      kind: 'app',
      protocol: 'app:',
      host: 'kinvue',
      pathname: '/index.html',
      url: 'app://kinvue/index.html',
    })
    // An empty variable is not a dev server.
    expect(resolveAppPage('', BUILT_URL)).toEqual({ page: BUILT, problem: null })
  })

  it('never matches by an opaque origin, which made every page without one ours (review of #169)', () => {
    // A file: dev URL is a file page, matched by its path.
    const fileDev = resolveAppPage('file:///C:/app/out/renderer/index.html', BUILT_URL)
    expect(fileDev).toEqual({
      page: { kind: 'file', pathname: '/C:/app/out/renderer/index.html', url: 'file:///C:/app/out/renderer/index.html' },
      problem: null,
    })
    for (const url of [
      'javascript:alert(1)',
      'data:text/html,x',
      'about:blank',
      'file:///C:/Windows/win.ini',
      // Our path on someone else's host (review of #169), kept for the file
      // page when the built page moved to app:// (review of #193).
      'file://attacker.example/C:/app/out/renderer/index.html',
      'file://198.51.100.5/C:/app/out/renderer/index.html',
    ]) {
      expect(isAppUrl(url, fileDev.page), url).toBe(false)
    }
    // `localhost` is how a file URL says "this machine"; it normalises to no host.
    expect(isAppUrl('file://localhost/C:/app/out/renderer/index.html', fileDev.page)).toBe(true)
    // Anything else falls back to the built page, and says why.
    for (const devUrl of ['data:text/html,x', 'about:blank', 'javascript:alert(1)', 'file://host/C:/x.html']) {
      const resolved = resolveAppPage(devUrl, BUILT_URL)
      expect(resolved.page, devUrl).toEqual(BUILT)
      expect(resolved.problem, devUrl).toMatch(/must be an http\(s\) or local file URL/)
    }
  })

  it('never matches the app:// page by origin, which Node gives as "null" (review of #192)', () => {
    // The trap, stated: app:, javascript: and data: share an origin in Node.
    expect(new URL(BUILT_URL).origin).toBe('null')
    expect(new URL('javascript:alert(1)').origin).toBe('null')
    for (const url of ['javascript:alert(1)', 'data:text/html,x', 'about:blank', 'blob:null/x']) {
      expect(isAppUrl(url, BUILT), url).toBe(false)
    }
  })

  it('reports an address that is not one, rather than throwing before there is a window (review of #169)', () => {
    // `localhost:5173` parses — as the scheme `localhost:` — so it is refused for
    // its scheme; a string that does not parse at all is refused for that.
    expect(resolveAppPage('localhost:5173', BUILT_URL).problem).toMatch(/must be an http\(s\) or local file URL/)
    expect(resolveAppPage('not a url', BUILT_URL)).toEqual({
      page: BUILT,
      problem: expect.stringMatching(/is not a URL/),
    })
  })

  it('loads exactly the URL it checks (review of #169)', () => {
    // The app compares every navigation and IPC call against this page; if the
    // URL it loads and the URL it checks disagree by one character, it refuses
    // its own page. `createWindow` loads `page.url`, so they are one string —
    // for the built page, and for a file: dev page whose path has a space and a
    // non-ASCII segment in it.
    const files = [
      pathToFileURL(String.raw`C:\Program Files\Kinvue\out\renderer\index.html`, { windows: true }).href,
      pathToFileURL(String.raw`C:\Users\Zoë Müller\AppData\Local\Kinvue\out\renderer\index.html`, { windows: true }).href,
      pathToFileURL('/Applications/Kinvue Café.app/Contents/Resources/out/renderer/index.html', { windows: false }).href,
    ]
    const pages = [BUILT, ...files.map((href) => resolveAppPage(href, BUILT_URL).page)]
    for (const page of pages) {
      expect(isAppUrl(page.url, page), page.url).toBe(true)
      // And the same URL as Chromium commits it, which normalises it again.
      expect(isAppUrl(new URL(page.url).href, page), page.url).toBe(true)
    }
  })
})

describe('isAppUrl', () => {
  it("accepts Kinvue's own page, with or without a query or fragment", () => {
    for (const url of ['http://localhost:5173', 'http://localhost:5173/', 'http://localhost:5173/?x=1#top']) {
      expect(isAppUrl(url, DEV), url).toBe(true)
    }
    for (const url of ['app://kinvue/index.html', 'app://kinvue/index.html#cards', 'app://kinvue/index.html?x=1']) {
      expect(isAppUrl(url, BUILT), url).toBe(true)
    }
  })

  it('refuses another origin, another file, another scheme, and anything not a URL', () => {
    for (const url of [
      'https://example.com',
      'http://localhost:5174',
      'https://localhost:5173',
      'http://127.0.0.1:5173',
      'app://kinvue/index.html',
      'javascript:alert(1)',
      'not a url',
      '',
    ]) {
      expect(isAppUrl(url, DEV), url).toBe(false)
    }
    for (const url of [
      // Another host, another port, another file, or our path under another scheme.
      'app://other/index.html',
      'app://kinvue.attacker.example/index.html',
      'app://kinvue:8080/index.html',
      'app://kinvue/other.html',
      'app://kinvue/assets/index.html',
      'file:///C:/Program%20Files/Kinvue/out/renderer/index.html',
      'https://kinvue/index.html',
      'http://localhost:5173',
      'not a url',
    ]) {
      expect(isAppUrl(url, BUILT), url).toBe(false)
    }
  })
})

describe('isTrustedSender', () => {
  it("answers only the main frame of Kinvue's own page", () => {
    expect(isTrustedSender({ url: 'http://localhost:5173/', isMainFrame: true }, DEV)).toBe(true)
    // Our page in a subframe, another page in the main frame, a frame already gone.
    expect(isTrustedSender({ url: 'http://localhost:5173/', isMainFrame: false }, DEV)).toBe(false)
    expect(isTrustedSender({ url: 'https://example.com/', isMainFrame: true }, DEV)).toBe(false)
    expect(isTrustedSender(null, DEV)).toBe(false)
  })
})

describe('the main process turns the sandbox on', () => {
  // What may not be done is `tests/lint-main.test.ts`'s: no IPC past the sender
  // check, and no security option as anything but a literal, across app/main.
  // A lint rule cannot say what must be *there*, so this does — read from the
  // syntax tree, not the text, so a comment saying `sandbox: true` does not
  // count (review of #169). `index.ts` imports Electron and cannot be loaded here.
  const source = ts.createSourceFile(
    'index.ts',
    readFileSync(join(__dirname, '../main/index.ts'), 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  )
  const nodes: ts.Node[] = []
  const walk = (node: ts.Node): void => {
    nodes.push(node)
    ts.forEachChild(node, walk)
  }
  walk(source)

  it('calls app.enableSandbox() in boot, at the top level, before index is loaded (review of #193)', () => {
    // `index.ts` is reached by a dynamic import, so a call there runs before
    // `ready` only by an accident of the bundle's module format. `boot.ts` runs
    // first; the sandbox and the `app://` scheme are registered there, above
    // the import, and nowhere else.
    const boot = ts.createSourceFile(
      'boot.ts',
      readFileSync(join(__dirname, '../main/boot.ts'), 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    )
    const topLevel = (file: ts.SourceFile, callee: string): number =>
      file.statements.findIndex(
        (s) =>
          ts.isExpressionStatement(s) &&
          ts.isCallExpression(s.expression) &&
          s.expression.expression.getText(file) === callee,
      )
    const sandbox = topLevel(boot, 'app.enableSandbox')
    const scheme = topLevel(boot, 'protocol.registerSchemesAsPrivileged')
    const loadsIndex = boot.statements.findIndex((s) => s.getText(boot).includes("import('./index')"))
    expect(sandbox).toBeGreaterThanOrEqual(0)
    expect(scheme).toBeGreaterThanOrEqual(0)
    expect(loadsIndex).toBeGreaterThan(Math.max(sandbox, scheme))
    // And not in index.ts as well, where a second copy would read as the one that counts.
    expect(topLevel(source, 'app.enableSandbox')).toBe(-1)
    expect(topLevel(source, 'protocol.registerSchemesAsPrivileged')).toBe(-1)
  })

  it('creates the window with sandbox: true', () => {
    const sandbox = nodes.filter(
      (n): n is ts.PropertyAssignment =>
        ts.isPropertyAssignment(n) && n.name.getText(source) === 'sandbox',
    )
    expect(sandbox.map((p) => p.initializer.kind)).toEqual([ts.SyntaxKind.TrueKeyword])
  })
})

/**
 * A recovery card typed in reaches main as a navigation, code and all (KV-342), so one line
 * logging a navigation's URL would write the code down (review of #343).
 */
describe('no navigation’s URL is logged', () => {
  const dir = join(__dirname, '../main')
  const calls = readdirSync(dir)
    .filter((name) => name.endsWith('.ts'))
    .flatMap((name) => {
      const file = ts.createSourceFile(name, readFileSync(join(dir, name), 'utf8'), ts.ScriptTarget.Latest, true)
      const found: { name: string; callee: string; args: string[] }[] = []
      const walk = (node: ts.Node): void => {
        if (ts.isCallExpression(node)) {
          found.push({ name, callee: node.expression.getText(file), args: node.arguments.map((a) => a.getText(file)) })
        }
        ts.forEachChild(node, walk)
      }
      walk(file)
      return found
    })

  it('is listened for only where it is read on purpose or refused: a new listener is looked at here', () => {
    const heard = calls
      .filter((c) => /\.(on|once|addListener)$/.test(c.callee))
      .map((c) => `${c.name} ${(c.args[0] ?? '').replace(/["']/g, '')}`)
      .filter((said) => / (did|will)-(?!quit|resize|move)|navigat|console-message|certificate|web-contents|login/.test(said))
    expect(heard.sort()).toEqual([
      'card-window.ts will-frame-navigate',
      'index.ts did-fail-load',
      'index.ts did-finish-load',
      'index.ts web-contents-created',
      'index.ts will-attach-webview',
      // Only that the page moved on, never where to.
      'protected-restore.ts did-navigate',
      'protected-restore.ts did-navigate',
      'security.ts will-frame-navigate',
      'security.ts will-navigate',
      'security.ts will-redirect',
      'use-card-window.ts will-frame-navigate',
    ])
  })

  it('is in nothing main logs', () => {
    const logged = calls.filter((c) => c.callee.startsWith('console.'))
    expect(logged.length).toBeGreaterThan(20)
    expect(logged.filter((c) => /url|details|\bevent\b|\btyped\b|pressed\(/i.test(c.args.join(' ')))).toEqual([])
    // Nothing collects them on its own, either.
    expect(calls.filter((c) => /crashReporter|webRequest|netLog/.test(c.callee))).toEqual([])
  })
})

describe('the page has no way onto the network past its CSP (KV-294)', () => {
  // Measured from the built app's page: WebRTC (STUN over UDP, TURN over TCP) and
  // `<link rel="dns-prefetch">` reached the network, which the CSP does not govern.
  // What closes them is set in the main process, so it is held here as it is set.
  const read = (name: string): ts.SourceFile =>
    ts.createSourceFile(name, readFileSync(join(__dirname, `../main/${name}`), 'utf8'), ts.ScriptTarget.Latest, true)
  const boot = read('boot.ts')
  const index = read('index.ts')
  const nodesOf = (file: ts.SourceFile): ts.Node[] => {
    const nodes: ts.Node[] = []
    const walk = (node: ts.Node): void => {
      nodes.push(node)
      ts.forEachChild(node, walk)
    }
    walk(file)
    return nodes
  }

  describe('resolverRules', () => {
    it('resolves nothing for the built page', () => {
      expect(RESOLVE_NOTHING).toBe('MAP * ~NOTFOUND')
      expect(resolverRules(BUILT)).toBe(RESOLVE_NOTHING)
    })

    it('excepts the dev server, and only it, while it is the page', () => {
      expect(resolverRules(DEV)).toBe('MAP * ~NOTFOUND, EXCLUDE localhost')
      expect(resolverRules(resolveAppPage('http://127.0.0.1:5173/', BUILT_URL).page)).toBe(
        'MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
      )
    })

    it('names an IPv6 dev host without the brackets its URL puts round it (review of #295)', () => {
      // Measured: `EXCLUDE [::1]` matched nothing, and the dev page did not load.
      expect(resolverRules(resolveAppPage('http://[::1]:5173/', BUILT_URL).page)).toBe(
        'MAP * ~NOTFOUND, EXCLUDE ::1',
      )
    })

    it('excepts nothing for a file page, or a dev address that fell back to the built page', () => {
      expect(resolverRules(resolveAppPage(pathToFileURL('/tmp/index.html').href, BUILT_URL).page)).toBe(
        RESOLVE_NOTHING,
      )
      expect(resolverRules(resolveAppPage('localhost:5173', BUILT_URL).page)).toBe(RESOLVE_NOTHING)
      expect(resolverRules(resolveAppPage('ftp://example.com/', BUILT_URL).page)).toBe(RESOLVE_NOTHING)
    })
  })

  /** The module a file imports `name` from, by a static import; undefined when it does not. */
  const importedFrom = (file: ts.SourceFile, name: string): string | undefined =>
    file.statements
      .filter(ts.isImportDeclaration)
      .find((d) => {
        const bindings = d.importClause?.namedBindings
        return (
          bindings !== undefined && ts.isNamedImports(bindings) && bindings.elements.some((e) => e.name.text === name)
        )
      })
      ?.moduleSpecifier.getText(file)
      .slice(1, -1)

  it('sets the resolver rules in boot, at the top level, for the page index loads, before index is loaded', () => {
    const at = boot.statements.findIndex((s) => {
      if (!ts.isExpressionStatement(s) || !ts.isCallExpression(s.expression)) return false
      const call = s.expression
      const [name, value] = call.arguments
      return (
        call.expression.getText(boot) === 'app.commandLine.appendSwitch' &&
        call.arguments.length === 2 &&
        name !== undefined &&
        ts.isStringLiteral(name) &&
        name.text === 'host-resolver-rules' &&
        value !== undefined &&
        ts.isCallExpression(value) &&
        value.expression.getText(boot) === 'resolverRules' &&
        // Given the one page, not a page of its own (review of #295).
        value.arguments.map((a) => a.getText(boot)).join() === 'resolvedPage.page'
      )
    })
    const loadsIndex = boot.statements.findIndex((s) => s.getText(boot).includes("import('./index')"))
    expect(at).toBeGreaterThanOrEqual(0)
    expect(loadsIndex).toBeGreaterThan(at)
    // Once: a second switch would be the one Chromium keeps.
    const switches = nodesOf(boot).filter((n) => ts.isStringLiteral(n) && n.text === 'host-resolver-rules')
    expect(switches).toHaveLength(1)
    expect(importedFrom(boot, 'resolvedPage')).toBe('./app-page')
    expect(importedFrom(boot, 'resolverRules')).toBe('./app-page')
  })

  it('works the page out once, for boot and index alike (review of #295)', () => {
    // index loads and checks the page `resolvedPage` holds, and nothing in main
    // works out a page of its own beside it.
    expect(importedFrom(index, 'resolvedPage')).toBe('./app-page')
    const taken = nodesOf(index).filter(
      (n) =>
        ts.isVariableDeclaration(n) &&
        ts.isObjectBindingPattern(n.name) &&
        n.initializer?.getText(index) === 'resolvedPage',
    )
    expect(taken).toHaveLength(1)
    for (const file of [boot, index, read('security.ts')]) {
      const calls = nodesOf(file).filter(
        (n) => ts.isCallExpression(n) && n.expression.getText(file) === 'resolveAppPage',
      )
      expect(calls, file.fileName).toEqual([])
    }
  })

  it('keeps every web contents to its own page, under no condition', () => {
    const calls = nodesOf(index).filter(
      (n): n is ts.CallExpression => ts.isCallExpression(n) && n.expression.getText(index) === 'keepToPage',
    )
    expect(calls.map((c) => c.arguments.map((a) => a.getText(index)))).toEqual([['contents', 'page']])
    const listener = calls[0]?.parent.parent.parent
    expect(calls[0]?.parent.kind).toBe(ts.SyntaxKind.ExpressionStatement)
    expect(listener?.parent.getText(index)).toMatch(/^app\.on\("web-contents-created", \(_event, contents\) =>/)
  })

  it('sends WebRTC UDP only through a proxy, for every web contents', () => {
    const created = nodesOf(index).find(
      (n): n is ts.CallExpression =>
        ts.isCallExpression(n) &&
        n.expression.getText(index) === 'app.on' &&
        n.arguments[0] !== undefined &&
        ts.isStringLiteral(n.arguments[0]) &&
        n.arguments[0].text === 'web-contents-created',
    )
    expect(created).toBeDefined()
    const listener = created?.arguments[1]
    expect(listener !== undefined && (ts.isArrowFunction(listener) || ts.isFunctionExpression(listener))).toBe(true)
    const fn = listener as ts.ArrowFunction | ts.FunctionExpression
    // The web contents the listener is handed: its second parameter.
    const contents = fn.parameters[1]?.name.getText(index)
    expect(contents).toBeDefined()
    expect(fn.body !== undefined && ts.isBlock(fn.body)).toBe(true)
    const policies = nodesOf(index).filter(
      (n): n is ts.CallExpression =>
        ts.isCallExpression(n) && n.expression.getText(index).endsWith('.setWebRTCIPHandlingPolicy'),
    )
    expect(policies).toHaveLength(1)
    const [policy] = policies
    // On that web contents, not on one window's (review of #295)…
    expect(policy?.expression.getText(index)).toBe(`${contents}.setWebRTCIPHandlingPolicy`)
    expect(policy?.arguments.map((a) => (ts.isStringLiteral(a) ? a.text : a.getText(index)))).toEqual([
      'disable_non_proxied_udp',
    ])
    // …and a statement of the listener's own body, so under no condition.
    const statement = policy?.parent
    expect(statement !== undefined && ts.isExpressionStatement(statement)).toBe(true)
    expect((fn.body as ts.Block).statements).toContain(statement)
  })
})

describe('keepToPage', () => {
  it('refuses each way of leaving the page, and no way of staying on it', () => {
    const listeners = new Map<string, (details: { url: string; preventDefault: () => void }) => void>()
    keepToPage({ on: (event: string, listener) => listeners.set(event, listener) }, BUILT)
    expect([...listeners.keys()].sort()).toEqual(['will-frame-navigate', 'will-navigate', 'will-redirect'])
    for (const listener of listeners.values()) {
      const refusals = (url: string): number => {
        let n = 0
        listener({ url, preventDefault: () => (n += 1) })
        return n
      }
      expect(refusals('https://example.com/')).toBe(1)
      expect(refusals('app://kinvue/index.html')).toBe(0)
    }
  })
})
