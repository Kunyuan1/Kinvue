import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import pkg from '../package.json'
import lock from '../package-lock.json'

/**
 * No package runs a script of its own when it is installed (KV-147): `.npmrc` turns them all off,
 * under every npm that a supported Node brings. Without it npm 10 runs each one and says nothing,
 * and npm 11 runs each one nobody has decided on, and warns.
 *
 * So a package that needs its script is installed broken, and nothing says so at the time. That is
 * what this is for: one with a script that is not in the list below fails, until someone has read
 * the script and written down why it is not needed.
 *
 * By name and not by version, since no version's script runs. What is written here can stop being
 * true with a bump all the same, so each says what would show it.
 */
const DECIDED: Record<string, string> = {
  koffi:
    'Loads its prebuilt binary, and compiles one if it cannot. The SDK loads its runtime through it, so the tests below ask for the binary, and load it.',
  protobufjs:
    'Changes nothing: warns when the folder it is installed in asks for it by a loose range. Plain JavaScript, which the app’s tests decode the SDK’s messages with.',
  esbuild:
    'Checks its binary, fetches one if npm left it out, and off Windows puts it in the place of `bin/esbuild`, which only starts faster. The build fails without one.',
  '@swc/core':
    'Loads its binary, and installs another package if it cannot. electron-vite takes it for decorators, and there are none: nothing here loads it.',
  'electron-winstaller':
    'Copies the 7-Zip for this processor. For Squirrel installers, and ours is NSIS (KV-19).',
  fsevents: 'Compiles for macOS, where it comes with a binary. Only tells vite that a file has changed.',
}

const ROOT = resolve(import.meta.dirname, '..')
const packages = lock.packages as Record<string, { name?: string; hasInstallScript?: boolean }>
const nameOf = (path: string): string => packages[path]!.name ?? path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length)

describe('scripts that packages run when they are installed', () => {
  it('are off for everyone, whatever npm they have', () => {
    const settings = readFileSync(join(ROOT, '.npmrc'), 'utf8').split(/\r?\n/)
    expect(settings.filter((line) => line !== '' && !line.startsWith('#'))).toEqual(['ignore-scripts=true'])
  })

  it('are each read and decided on, and none is that is not here', () => {
    const has = Object.keys(packages).filter((path) => packages[path]!.hasInstallScript === true)
    // Read its script, then say above why it works without. If it does not, it cannot be installed so.
    expect([...new Set(has.map(nameOf))].sort()).toEqual(Object.keys(DECIDED).sort())
  })

  it.runIf(process.env.CI)('did not run in what CI has just installed', () => {
    // The copy its script makes. Not asked here at home, where an older install may have made it,
    // which does no harm.
    const tools = readdirSync(join(ROOT, 'node_modules/electron-winstaller/vendor')).filter((name) => name.startsWith('7z'))
    expect(tools).toContain('7z-x64.exe')
    expect(tools).not.toContain('7z.exe')
  })

  it('are none of our own, which the same setting would leave out and not say', () => {
    for (const folder of ['.', ...pkg.workspaces]) {
      const { scripts = {} } = JSON.parse(readFileSync(join(ROOT, folder, 'package.json'), 'utf8')) as { scripts?: Record<string, string> }
      const names = Object.keys(scripts)
      const hooks = names.filter((name) => {
        const of = /^(?:pre|post)(.+)$/.exec(name)?.[1]
        return ['install', 'prepare', 'prepublish'].includes(name) || (of !== undefined && ['install', 'prepare', 'pack', 'publish', ...names].includes(of))
      })
      expect(hooks, folder).toEqual([])
    }
  })
})

describe('koffi, which compiles its binary when it brings none', () => {
  it('brings one for every platform the SDK runs on', () => {
    const platforms = Object.keys(packages).flatMap((path) => /node-sdk-([a-z0-9]+)-([a-z0-9]+)$/.exec(path)?.slice(1).join('_') ?? [])
    expect(platforms).toContain('win32_x64')
    expect(platforms.filter((one) => !existsSync(join(ROOT, 'node_modules/koffi/build/koffi', one, 'koffi.node')))).toEqual([])
  })

  it('loads the one for this computer', () => {
    // What its script does before it compiles one, and in a process of its own as there.
    const { status, stderr } = spawnSync(process.execPath, ['-e', 'require("koffi")'], { cwd: ROOT, encoding: 'utf8' })
    expect(stderr).toBe('')
    expect(status).toBe(0)
  })
})
