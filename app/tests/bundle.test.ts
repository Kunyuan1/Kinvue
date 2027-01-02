import { resolve } from 'node:path'
import { resolveConfig } from 'electron-vite'
import { build, parseAst, type Rollup } from 'vite'
import { beforeAll, describe, expect, it, vi } from 'vitest'

/**
 * What the desktop app's own two programs are built into (KV-387), by the configuration that
 * builds them and with nothing written. Vite 8 came with a new bundler, and its output was no
 * longer in strict mode. Neither that nor a change in what is left to be loaded shows in a
 * typecheck, or in a test that runs the sources.
 */
type Output = Rollup.RollupOutput['output']
const files: Record<'main' | 'preload', Output | undefined> = { main: undefined, preload: undefined }
const production: boolean[] = []

beforeAll(async () => {
  // electron-vite reads package.json from the working directory, as its config's comment says.
  // Said rather than moved to, which a worker thread may not do (review of #388).
  const here = vi.spyOn(process, 'cwd').mockReturnValue(resolve(__dirname, '..'))
  try {
    const { config } = await resolveConfig({ logLevel: 'silent' }, 'build', 'production')
    for (const target of ['main', 'preload'] as const) {
      const of = config?.[target]
      const mode = { name: 'mode', configResolved: (c: { isProduction: boolean }) => void production.push(c.isProduction) }
      const built = await build({ ...of, plugins: [of?.plugins, mode], build: { ...of?.build, write: false } })
      files[target] = [built].flat().flatMap((b) => ('output' in b ? b.output : [])) as Output
    }
  } finally {
    here.mockRestore()
  }
}, 60_000)

const chunks = (target: 'main' | 'preload') => files[target]!.filter((o) => o.type === 'chunk')

type Node = { type?: string; name?: string; value?: unknown; callee?: Node; arguments?: Node[]; source?: Node }

/**
 * Everything these files ask Node for when they run, but each other. Read from the parsed code,
 * since a comment may quote a `require` (review of #388). What is asked for by a name worked out
 * as it runs, or by another way in, is listed as that.
 */
const loads = (of: readonly { code: string }[]): string[] => {
  const names = new Set<string>()
  const ask = (by: string, name?: Node) => names.add(typeof name?.value === 'string' ? name.value : `${by} of something else`)
  const read = (node: Node): void => {
    if (node.type === 'CallExpression' && node.callee?.name === 'require') ask('require', node.arguments?.[0])
    if (node.type === 'ImportExpression') ask('import', node.source)
    if (node.type === 'Identifier' && /^(createRequire|dlopen)$/.test(node.name!)) names.add(node.name!)
    for (const inside of Object.values(node).flat()) if (inside !== null && typeof inside === 'object') read(inside as Node)
  }
  for (const { code } of of) read(parseAst(code) as unknown as Node)
  return [...names].filter((name) => !name.startsWith('./')).sort()
}

describe('the desktop app as it is built', () => {
  it('is built here as it is for shipping, and not as for a test', () => {
    expect(production).toEqual([true, true])
  })

  it.each(['main', 'preload'] as const)('runs %s in strict mode, as its sources and tests do', (target) => {
    expect(chunks(target).length).toBeGreaterThan(0)
    for (const { code, fileName } of chunks(target)) expect(code, fileName).toMatch(/^["']use strict["'];/)
  })

  it('leaves main the SDK to load at run time, and bundles nobody else’s code', () => {
    // Bundled, the SDK could not find its native runtime; core left out, the app would not start.
    expect(loads(chunks('main')).filter((name) => !name.startsWith('node:'))).toEqual([
      '@smartspectra/node-sdk',
      '@smartspectra/node-sdk/messages',
      'electron',
      'libsodium-wrappers',
    ])
    const inside = chunks('main').flatMap((c) => Object.keys(c.modules)).map((m) => m.replaceAll('\\', '/'))
    expect(inside.some((m) => m.endsWith('/core/scoring/index.ts'))).toBe(true)
    expect(inside.filter((m) => m.includes('/node_modules/'))).toEqual([])
  })

  it('starts main at boot, which loads the rest by itself and after it has run', () => {
    const boot = chunks('main').find((c) => c.fileName === 'boot.js')
    expect(boot?.isEntry).toBe(true)
    expect(boot?.dynamicImports).toEqual(['index.js'])
    // Nor the SDK, in a file `boot` shares with the rest: loaded before `boot` has said where its
    // runtime is, a packaged app would not find it (KV-19, review of #388).
    const first = new Set(['boot.js'])
    for (const name of first) {
      for (const next of chunks('main').find((c) => c.fileName === name)?.imports ?? []) {
        if (chunks('main').some((c) => c.fileName === next)) first.add(next)
      }
    }
    expect(first).not.toContain('index.js')
    const asked = loads(chunks('main').filter((c) => first.has(c.fileName)))
    expect(asked.filter((name) => !name.startsWith('node:'))).toEqual(['electron'])
  })

  it('leaves the preload nothing to load but Electron, which is all a sandbox allows', () => {
    expect(chunks('preload').map((c) => c.fileName)).toEqual(['index.js'])
    expect(loads(chunks('preload'))).toEqual(['electron'])
  })
})
