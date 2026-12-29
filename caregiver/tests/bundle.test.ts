import { resolve } from 'node:path'
import { build, type Metafile } from 'esbuild'
import { runInNewContext } from 'node:vm'
import { beforeAll, describe, expect, it } from 'vitest'

/**
 * The client as a webview would load it (KV-315). KV-34 rests on what the client reaches
 * being free of Node: `core/` as a whole is not, and lint sees one file at a time. So the
 * whole of it is bundled for a browser, where a Node module fails the build whoever
 * imported it, and the modules of `core/` it reaches are written down.
 */

const ROOT = resolve(__dirname, '..')
const bundle = (contents: string) =>
  build({
    stdin: { contents, resolveDir: ROOT, loader: 'ts' },
    absWorkingDir: resolve(ROOT, '..'),
    bundle: true,
    platform: 'browser',
    format: 'iife',
    globalName: 'kinvue',
    target: 'es2022',
    metafile: true,
    write: false,
    logLevel: 'silent',
  })

const REACHED = [
  'core/baseline/index.ts',
  'core/scoring/index.ts',
  'core/scoring/rules.ts',
  'core/session/answers.ts',
  'core/session/check.ts',
  'core/session/format.ts',
  'core/session/gap.ts',
  'core/session/people.ts',
  'core/session/time.ts',
  'core/session/usable.ts',
  'core/share/index.ts',
  'core/sync/card.ts',
  'core/sync/ending.ts',
  'core/sync/envelope.ts',
  'core/sync/message.ts',
  'core/sync/pairing.ts',
  'core/sync/protocol.ts',
  'core/trend/index.ts',
]

let inputs: Metafile['inputs']
let code: string
beforeAll(async () => {
  const built = await bundle(
    "export * from './phone'\nexport * from './crypto'\nexport { default } from './screens/App'",
  )
  inputs = built.metafile.inputs
  code = built.outputFiles[0]?.text ?? ''
}, 30_000)

describe('the client in a webview (KV-315)', () => {
  it('reaches no Node module, nothing of the other two ends, and not the stand-in shell', () => {
    // Left outside the bundle is a module nobody would find on the phone; `(disabled)` is
    // esbuild's word for one a package told browsers to leave empty.
    const outside = Object.values(inputs).flatMap((i) => i.imports.filter((m) => m.external === true))
    expect(outside.map((m) => m.path)).toEqual([])
    const files = Object.keys(inputs)
    expect(files.filter((f) => /^(app|relay|caregiver\/dev)\//.test(f) || f.includes('node:'))).toEqual([])
    const packages = files.flatMap((f) => /^node_modules\/([^/]+)/.exec(f)?.[1] ?? [])
    expect([...new Set(packages)].sort()).toEqual([
      'libsodium',
      'libsodium-wrappers',
      'react',
    ])
  })

  it('reaches these modules of core/, and never the test vectors', () => {
    // Growing this list is ordinary; it is here so it is seen, since each one is code a
    // change to the desktop app can break on a phone.
    const reached = Object.keys(inputs).filter((f) => f.startsWith('core/')).sort()
    expect(reached).toEqual(REACHED)
    expect(reached).not.toContain('core/sync/vectors.ts')
  })

  it('would fail on one: a client that reached the session store does', async () => {
    await expect(bundle("export * from '@kinvue/core/session/store'")).rejects.toThrow('node:')
  })

  it('makes keys and signs with none of Node’s globals to lean on', async () => {
    const client = runInNewContext(`${code}\nkinvue`, {
      crypto,
      TextEncoder,
      TextDecoder,
      WebAssembly,
      setTimeout,
      URL,
      fetch: () => Promise.reject(new Error('unused')),
      atob,
      btoa,
    }) as typeof import('../crypto')
    const keys = await client.publicKeys(await client.newSecrets())
    expect(keys.key).toMatch(/^[\w-]{43}$/)
    expect(await client.sha256Hex('')).toMatch(/^e3b0c442/)
  })
})
