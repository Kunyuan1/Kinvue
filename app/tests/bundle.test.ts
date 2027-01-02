import { resolve } from 'node:path'
import { resolveConfig } from 'electron-vite'
import { build, type Rollup } from 'vite'
import { beforeAll, describe, expect, it } from 'vitest'

/**
 * What the desktop app's own two programs are built into (KV-387), by the configuration that
 * builds them and with nothing written. Vite 8 came with a new bundler, and its output was no
 * longer in strict mode. Neither that nor a change in what is left to be loaded shows in a
 * typecheck, or in a test that runs the sources.
 */
type Output = Rollup.RollupOutput['output']
const files: Record<'main' | 'preload', Output | undefined> = { main: undefined, preload: undefined }

beforeAll(async () => {
  // electron-vite reads package.json from the working directory, as its config's comment says.
  const from = process.cwd()
  process.chdir(resolve(__dirname, '..'))
  try {
    const { config } = await resolveConfig({ logLevel: 'silent' }, 'build', 'production')
    for (const target of ['main', 'preload'] as const) {
      const of = config?.[target]
      const built = await build({ ...of, build: { ...of?.build, write: false } })
      files[target] = [built].flat().flatMap((b) => ('output' in b ? b.output : [])) as Output
    }
  } finally {
    process.chdir(from)
  }
}, 60_000)

const chunks = (target: 'main' | 'preload') => files[target]!.filter((o) => o.type === 'chunk')

/** Everything a program asks Node for when it runs, but its own other files. */
const loads = (target: 'main' | 'preload'): string[] => {
  const asked = chunks(target).flatMap((c) => [...c.code.matchAll(/\b(?:require|import)\(\s*["'`]([^"'`]+)["'`]\s*\)/g)])
  return [...new Set(asked.map(([, name]) => name!))].filter((name) => !name.startsWith('./')).sort()
}

describe('the desktop app as it is built', () => {
  it.each(['main', 'preload'] as const)('runs %s in strict mode, as its sources and tests do', (target) => {
    expect(chunks(target).length).toBeGreaterThan(0)
    for (const { code, fileName } of chunks(target)) expect(code, fileName).toMatch(/^["']use strict["'];/)
  })

  it('leaves main the SDK to load at run time, and bundles nobody else’s code', () => {
    // Bundled, the SDK could not find its native runtime; core left out, the app would not start.
    expect(loads('main').filter((name) => !name.startsWith('node:'))).toEqual([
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
    expect(boot?.imports).not.toContain('index.js')
  })

  it('leaves the preload nothing to load but Electron, which is all a sandbox allows', () => {
    expect(chunks('preload').map((c) => c.fileName)).toEqual(['index.js'])
    expect(loads('preload')).toEqual(['electron'])
  })
})
