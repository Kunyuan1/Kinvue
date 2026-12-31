import { execSync, spawnSync } from 'node:child_process'
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import relay from '../relay/package.json'

/**
 * What is run by its path does the same through a linked folder (KV-369), as in
 * `/opt/kinvue/current`. Each of these once did nothing there and exited 0, which a timer or CI
 * takes for success.
 */

const ROOT = resolve(__dirname, '..')
let folder = ''
let real = ''
let linked = ''

beforeAll(() => {
  folder = realpathSync(mkdtempSync(join(tmpdir(), 'kinvue-linked-')))
  real = join(folder, 'real')
  linked = join(folder, 'linked')
  mkdirSync(real)
  // The relay's own build, so what runs here is what ships. Not into `dist`, which may be in use.
  const into = '--outfile=dist/main.js'
  expect(relay.scripts.build).toMatch(new RegExp(`^esbuild .* ${into}$`))
  const flags = relay.scripts.build.slice('esbuild '.length).replace(into, `--outfile="${join(real, 'main.js')}"`)
  execSync(`"${join(ROOT, 'node_modules/.bin/esbuild')}" ${flags}`, { cwd: join(ROOT, 'relay'), stdio: 'pipe' })
  // Copies, so that the link removed at the end never leads into the repository.
  copyFileSync(join(ROOT, 'app/scripts/bump-check.ts'), join(real, 'bump-check.ts'))
  copyFileSync(join(ROOT, 'caregiver/tests/merged.ts'), join(real, 'merged.ts'))
  // A junction on Windows, which needs no rights of its own. Elsewhere the type is ignored.
  symlinkSync(real, linked, 'junction')
}, 30_000)

afterAll(() => {
  if (folder !== '') rmSync(folder, { recursive: true, force: true })
})

// Whoever runs this may have a relay of their own set up, whose settings are not this one's.
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^KINVUE_RELAY_/i.test(name)))

/** Runs a file with this Node, and gives its exit code and its words. */
const run = (file: string, args: string[], flags: string[] = []) => {
  const { status, stdout, stderr } = spawnSync(process.execPath, [...flags, file, ...args], {
    encoding: 'utf8',
    // Node's own warnings name the process, so they are never the same twice.
    env: { ...env, NODE_NO_WARNINGS: '1', KINVUE_RELAY_DATA: join(folder, 'relay.json') },
  })
  return { status, said: stdout + stderr }
}

it.each([
  { file: 'main.js', args: ['status'], status: 1, says: /WRONG +No relay is running/ },
  { file: 'bump-check.ts', args: [], status: 2, says: /Usage: / },
  { file: 'merged.ts', args: [], status: 2, says: /Usage: / },
])('runs $file through a linked folder as it does directly', ({ file, args, status, says }) => {
  const directly = run(join(real, file), args)
  expect(directly.said).toMatch(says)
  expect(directly.status).toBe(status)
  expect(run(join(linked, file), args)).toEqual(directly)
}, 30_000)

it.each([
  { how: 'with no .js', file: 'main', flags: [] },
  { how: 'with the link kept', file: 'main.js', flags: ['--preserve-symlinks-main'] },
])('runs the relay $how, as Node finds it', ({ file, flags }) => {
  expect(run(join(linked, file), ['status'], flags)).toEqual(run(join(real, 'main.js'), ['status']))
}, 30_000)

it('runs the relay on a Node too old to say which file is the program', () => {
  // `import.meta.main` came with 22.18, and is undefined before it. It must not do nothing there.
  const built = readFileSync(join(real, 'main.js'), 'utf8')
  expect(built.split('import.meta.main')).toHaveLength(2)
  writeFileSync(join(real, 'old.js'), built.replace('import.meta.main', 'import.meta.notYet'))
  expect(run(join(linked, 'old.js'), ['status'])).toEqual(run(join(real, 'main.js'), ['status']))
}, 30_000)
