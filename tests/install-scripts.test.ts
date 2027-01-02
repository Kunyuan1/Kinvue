import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import semver from 'semver'
import { describe, expect, it } from 'vitest'
import pkg from '../package.json'
import lock from '../package-lock.json'

/**
 * No package runs a script of its own when it is installed (KV-147): `.npmrc` turns them all off,
 * under every npm that a supported Node brings. Without it npm 10 runs each one and says nothing,
 * and npm 11 runs each one nobody has decided on, and warns.
 *
 * So a package that needs its script is installed broken, and nothing says so at the time. That is
 * what this is for: a package that has a script and is not below fails, and so does one below that
 * runs its script by another command, until someone has read it and written why it is not needed.
 *
 * The command says little of what is in the script, and a bump can change that alone. For koffi,
 * without which the app does not start, the script itself is held too (review of #371). For the
 * others, `why` says what would show it.
 */
const DECIDED: Record<string, { runs: Record<string, string>; script?: string; why: string }> = {
  koffi: {
    runs: { install: 'node src/cnoke/cnoke.js -P . -D src/koffi --prebuild' },
    script: '5acb3243a5de4d22fb1b9eacf72eade614bbee0ea3ea7437aa209921a9c2c8c5',
    why: 'Loads its prebuilt binary, and compiles one if it cannot. The SDK loads its runtime through it, so the tests below ask for the binary, and load it.',
  },
  protobufjs: {
    runs: { postinstall: 'node scripts/postinstall' },
    why: 'Changes nothing: warns when the folder it is installed in asks for it by a loose range. Plain JavaScript, which the app’s tests decode the SDK’s messages with.',
  },
  esbuild: {
    runs: { postinstall: 'node install.js' },
    why: 'Checks its binary, fetches one if npm left it out, and off Windows puts it in the place of `bin/esbuild`, which only starts faster. The build fails without one.',
  },
  'electron-winstaller': {
    runs: { install: 'node ./script/select-7z-arch.js' },
    why: 'Copies the 7-Zip for this processor. For Squirrel installers, and ours is NSIS (KV-19): nothing here would show it, or need it.',
  },
  fsevents: {
    runs: { install: 'node-gyp rebuild' },
    why: 'Compiles for macOS, where it comes with a binary. Only tells vite that a file has changed, and only a Mac would show it.',
  },
}

const ROOT = resolve(import.meta.dirname, '..')
const packages = lock.packages as Record<string, { name?: string; hasInstallScript?: boolean; dependencies?: Record<string, string> }>
const nameOf = (path: string): string => packages[path]!.name ?? path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length)
const having = Object.keys(packages).filter((path) => packages[path]!.hasInstallScript === true)

type Manifest = { version?: string; scripts?: Record<string, string>; cnoke?: unknown }
const manifestIn = (folder: string): Manifest => JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8')) as Manifest

// As the app reaches them, wherever npm put them: the SDK from the app, and koffi from the SDK.
const sdk = createRequire(join(ROOT, 'app/package.json')).resolve('@smartspectra/node-sdk')
const koffi = dirname(createRequire(sdk).resolve('koffi'))

/** What koffi runs when it is installed: the program, and what its manifest tells it. */
function koffiScript(): string {
  const hash = createHash('sha256').update(JSON.stringify(manifestIn(koffi).cnoke))
  const program = join(koffi, 'src/cnoke')
  for (const file of ['cnoke.js', ...readdirSync(join(program, 'src')).sort().map((name) => `src/${name}`)]) {
    hash.update(`\n${file}\n`).update(readFileSync(join(program, file)))
  }
  return hash.digest('hex')
}

describe('scripts that packages run when they are installed', () => {
  it('are off for everyone who installs from here', () => {
    const settings = readFileSync(join(ROOT, '.npmrc'), 'utf8').split(/\r?\n/)
    const said = settings.map((line) => /^\s*ignore-scripts\s*(?:=\s*(.*?)\s*)?$/.exec(line)).filter((m) => m !== null)
    // Every line that says so, since npm goes by the last.
    expect(said.map(([, value]) => value)).toEqual(['true'])
  })

  it('are off for npm on this computer, whatever else it is told', () => {
    // A setting in the shell goes before the file, and would turn them on without a word.
    const { stdout, stderr } = spawnSync('npm config get ignore-scripts', { cwd: ROOT, shell: true, encoding: 'utf8' })
    expect(stdout.trim(), stderr).toBe('true')
  }, 30_000)

  it('are each read and decided on, and none is that is not here', () => {
    // Read its script, then say above why it works without. If it does not, see ARCHITECTURE.md.
    expect([...new Set(having.map(nameOf))].sort()).toEqual(Object.keys(DECIDED).sort())
  })

  it('are run by the commands that were read', () => {
    // npm leaves one out where it does not run: fsevents, anywhere but on a Mac.
    const here = having.filter((path) => existsSync(join(ROOT, path)))
    expect(here.map(nameOf)).toContain('koffi')
    for (const path of here) {
      const runs = Object.entries(manifestIn(join(ROOT, path)).scripts ?? {}).filter(([name]) => /^(?:pre|post)?install$/.test(name))
      expect(Object.fromEntries(runs), path).toEqual(DECIDED[nameOf(path)]?.runs)
    }
  })

  it.runIf(process.env.CI === 'true')('did not run in what CI has just installed', () => {
    // On Linux, as CI is, esbuild's puts its binary here, over a script for Node. Not asked at
    // home, where an older install may have done so, which does no harm.
    const starts = readFileSync(join(ROOT, 'node_modules/esbuild/bin/esbuild')).subarray(0, 2).toString('latin1')
    expect(starts, 'esbuild’s install script has run').toBe('#!')
  })

  it('are none of our own, which the same setting would leave out and not say', () => {
    // What npm runs by itself, and what it runs beside a command that has a meaning without a script.
    const itself = ['install', 'prepare', 'prepublish', 'prepublishOnly', 'publish', 'version', 'dependencies']
    const beside = ['install', 'prepare', 'pack', 'publish', 'version', 'start', 'stop', 'restart', 'test']
    for (const folder of ['.', ...pkg.workspaces]) {
      const names = Object.keys(manifestIn(join(ROOT, folder)).scripts ?? {})
      const hooks = names.filter((name) => {
        const of = /^(?:pre|post)(.+)$/.exec(name)?.[1]
        return itself.includes(name) || (of !== undefined && [...beside, ...names].includes(of))
      })
      expect(hooks, folder).toEqual([])
    }
  })
})

describe('koffi, which compiles its binary when it brings none', () => {
  it('has the script that was read', () => {
    // Read `src/cnoke` in the new one: does it still only load what is there? Then put its hash above.
    expect(koffiScript()).toBe(DECIDED.koffi!.script)
  })

  it('brings one for every platform the SDK runs on', () => {
    const runtime = '@smartspectra/node-sdk-'
    const path = Object.keys(packages).find((one) => one.endsWith('node_modules/@smartspectra/node-sdk'))!
    const platforms = Object.keys(packages[path]!.dependencies ?? {}).filter((name) => name.startsWith(runtime))
    expect(platforms).toContain(`${runtime}win32-x64`)
    // koffi's plain `linux_` is for glibc, as the SDK's runtimes are. A platform named in some new
    // way finds no folder, and is named here.
    const missing = platforms.filter((name) => !existsSync(join(koffi, 'build/koffi', name.slice(runtime.length).replaceAll('-', '_'), 'koffi.node')))
    expect(missing).toEqual([])
  })

  it('loads the one for this computer', () => {
    // What its script does before it compiles one, and in a process of its own as there.
    const { status, stderr } = spawnSync(process.execPath, ['-e', 'require("koffi")'], { cwd: dirname(sdk), encoding: 'utf8', timeout: 30_000 })
    expect(status, stderr).toBe(0)
  }, 40_000)

  /**
   * Up to 2.16.3, koffi flushed stderr as the process exited, holding its lock. Windows cannot
   * flush the null device, and saying so took the same lock, so Kinvue ended with 0xC0000409 when
   * it was started by something that wants no output (KV-389).
   *
   * Only Windows shows it, so this cannot fail in CI, which is Linux: the pre-commit hook on a
   * Windows computer is what runs it (review of #390). Nor does it prove Electron, whose way out
   * is its own. Plain Node was enough to show this one, and the built app was closed by hand.
   */
  it('lets the process end as it should with its output discarded', () => {
    const { status, signal } = spawnSync(process.execPath, ['-e', 'require("koffi")'], { cwd: dirname(sdk), stdio: 'ignore', timeout: 30_000 })
    const ended = status === null ? `was stopped (${signal}), as after 30 seconds` : `ended with 0x${status.toString(16)}`
    expect(status, `it ${ended}`).toBe(0)
  }, 40_000)

  it('is no older than the first that does, which every computer can tell', () => {
    // The SDK takes any 2.x from 2.10, so a lockfile made again could bring an older one.
    expect(semver.gte(manifestIn(koffi).version!, '2.16.4'), manifestIn(koffi).version).toBe(true)
  })
})
