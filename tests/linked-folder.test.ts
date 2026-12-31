import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { build } from 'esbuild'
import { afterAll, beforeAll, expect, it } from 'vitest'

/**
 * What is run by its path does the same through a linked folder (KV-369), as in
 * `/opt/kinvue/current`. Each of these once did nothing there and exited 0, which a timer or CI
 * takes for success.
 */

const ROOT = resolve(__dirname, '..')
const folder = realpathSync(mkdtempSync(join(tmpdir(), 'kinvue-linked-')))
const real = join(folder, 'real')
const linked = join(folder, 'linked')

beforeAll(async () => {
  mkdirSync(real)
  // As `npm run build -w relay` does, but not into `dist`, which may be in use or out of date.
  await build({
    entryPoints: [join(ROOT, 'relay/main.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    outfile: join(real, 'main.js'),
    logLevel: 'silent',
  })
  // Copies, so that the link removed at the end never leads into the repository.
  copyFileSync(join(ROOT, 'app/scripts/bump-check.ts'), join(real, 'bump-check.ts'))
  copyFileSync(join(ROOT, 'caregiver/tests/merged.ts'), join(real, 'merged.ts'))
  // A junction on Windows, which needs no rights of its own. Elsewhere the type is ignored.
  symlinkSync(real, linked, 'junction')
}, 30_000)

afterAll(() => rmSync(folder, { recursive: true, force: true }))

/** Runs a file with this Node, and gives its exit code and its words. */
const run = (file: string, args: string[]) => {
  const { status, stdout, stderr } = spawnSync(process.execPath, [file, ...args], {
    encoding: 'utf8',
    // Node's own warnings name the process, so they are never the same twice.
    env: { ...process.env, NODE_NO_WARNINGS: '1', KINVUE_RELAY_DATA: join(folder, 'relay.json') },
  })
  return { status, said: stdout + stderr }
}

it.each([
  { file: 'main.js', args: ['status'], status: 1, says: /WRONG +No relay is running/ },
  { file: 'bump-check.ts', args: [], status: 2, says: /Usage: / },
  { file: 'merged.ts', args: [], status: 1, says: /execFileSync/ },
])('runs $file through a linked folder as it does directly', ({ file, args, status, says }) => {
  const directly = run(join(real, file), args)
  expect(directly.said).toMatch(says)
  expect(directly.status).toBe(status)
  expect(run(join(linked, file), args)).toEqual(directly)
}, 30_000)
