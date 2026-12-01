/**
 * What CI checks when a PR moves Electron or the SDK (KV-127). Run by
 * `.github/workflows/ci.yml` with Node's own type stripping, so it imports
 * nothing but Node; its rules are tested in `app/tests/bump-check.test.ts`.
 *
 * CI never launches Electron on an ordinary PR: the binary is ~100 MB and no
 * check needs it. So the one dependency the repo is most careful about was the
 * one CI ignored, and a green Dependabot PR for it proved nothing (README, *A
 * green Dependabot PR has not been run*). This decides when the heavier job
 * runs, and, for an Electron pin that moved, reports the Node and Chromium it
 * vendors at the old and new tag — the signal KV-145's two levels turn on.
 *
 * `node app/scripts/bump-check.ts gate <base>` says whether to boot.
 * `node app/scripts/bump-check.ts runtime <base>` reports Electron's runtimes,
 * and fails when the Node it vendors is not the one `tests/pins.test.ts` records.
 */
import { execFileSync } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** The packages whose bump boots Electron: the binary itself, and the SDK with its runtimes. */
export const WATCHED = /^node_modules\/(electron|@smartspectra\/[^/]+)$/

/**
 * Files whose change runs the boot job too: the job and what it runs. A change
 * to the check is checked by running it, rather than waiting for the next bump
 * to find it broken.
 */
export const CHECK_FILES = [
  '.github/workflows/ci.yml',
  'app/scripts/bump-check.ts',
  'app/scripts/sdk-smoke.cjs',
]

/** The version of each watched package a lockfile holds, by its `node_modules/…` path. */
export function pinsOf(lockfile: unknown): Record<string, string> {
  const packages = (lockfile as { packages?: Record<string, { version?: unknown }> }).packages
  if (packages === undefined || typeof packages !== 'object') {
    throw new Error('The lockfile has no "packages" map, so its pins cannot be read.')
  }
  const pins: Record<string, string> = {}
  for (const [path, entry] of Object.entries(packages)) {
    if (!WATCHED.test(path)) continue
    if (typeof entry.version !== 'string') {
      throw new Error(`The lockfile gives ${path} no version.`)
    }
    pins[path] = entry.version
  }
  return pins
}

/** A watched package that moved, appeared or went: `from` or `to` is null for the last two. */
export interface Moved {
  name: string
  from: string | null
  to: string | null
}

/** The watched packages whose version differs between two lockfiles, by name. */
export function moved(base: Record<string, string>, head: Record<string, string>): Moved[] {
  const paths = [...new Set([...Object.keys(base), ...Object.keys(head)])].sort()
  return paths
    .filter((path) => base[path] !== head[path])
    .map((path) => ({
      name: path.slice('node_modules/'.length),
      from: base[path] ?? null,
      to: head[path] ?? null,
    }))
}

/** The Node and Chromium an Electron release vendors, as its `DEPS` file states them. */
export interface Runtime {
  node: string
  chromium: string
}

/**
 * Reads `node_version` and `chromium_version` out of Electron's `DEPS`. Fails
 * rather than guessing when either is missing: a reformatted file must turn
 * the job red, not report a runtime it did not find.
 */
export function runtimeOf(deps: string): Runtime {
  const node = /'node_version':\s*'v?(\d+\.\d+\.\d+)'/.exec(deps)?.[1]
  const chromium = /'chromium_version':\s*'(\d+(?:\.\d+){3})'/.exec(deps)?.[1]
  if (node === undefined || chromium === undefined) {
    throw new Error(
      `Electron's DEPS did not state ${node === undefined ? 'node_version' : 'chromium_version'}, ` +
        'so the runtime it vendors is unknown.',
    )
  }
  return { node, chromium }
}

/** Major, minor and patch of a plain `x.y.z` version. */
function parts(version: string): [number, number, number] {
  const found = /^(\d+)\.(\d+)\.(\d+)$/.exec(version)
  if (found === null) throw new Error(`${version} is not a plain x.y.z version.`)
  return [Number(found[1]), Number(found[2]), Number(found[3])]
}

/**
 * Which of KV-145's levels an Electron bump needs (README, *A green Dependabot
 * PR has not been run*). The lighter one — a launch with no key — only when
 * neither the Node nor the Chromium moved and the release is a patch; anything
 * else needs a real capture too.
 */
export function levelFor(
  from: { version: string; runtime: Runtime },
  to: { version: string; runtime: Runtime },
): 'lighter' | 'heavier' {
  const [fromMajor, fromMinor] = parts(from.version)
  const [toMajor, toMinor] = parts(to.version)
  const patch = fromMajor === toMajor && fromMinor === toMinor
  const same =
    from.runtime.node === to.runtime.node && from.runtime.chromium === to.runtime.chromium
  return patch && same ? 'lighter' : 'heavier'
}

/**
 * The Node `tests/pins.test.ts` records as the one the pinned Electron vendors
 * (`TYPES_NODE_MAJOR`, `TYPES_NODE_MINOR`), read from it as text: it is the one
 * place they are written down (review of #153).
 */
export function recordedNode(pinsTest: string): { major: number; minor: number } {
  const major = /^const TYPES_NODE_MAJOR = (\d+)$/m.exec(pinsTest)?.[1]
  const minor = /^const TYPES_NODE_MINOR = (\d+)$/m.exec(pinsTest)?.[1]
  if (major === undefined || minor === undefined) {
    throw new Error('tests/pins.test.ts no longer states TYPES_NODE_MAJOR and TYPES_NODE_MINOR.')
  }
  return { major: Number(major), minor: Number(minor) }
}

/**
 * Null when the Node Electron vendors is the one recorded, or what to say. Not
 * the same means the PR must be closed and replaced by a hand-written one with
 * the new constants (README; KV-159): merged as it is, they go stale.
 */
export function nodeMismatch(node: string, recorded: { major: number; minor: number }): string | null {
  const [major, minor] = parts(node)
  if (major === recorded.major && minor === recorded.minor) return null
  return (
    `Electron vendors Node ${node}, but tests/pins.test.ts records ` +
    `${String(recorded.major)}.${String(recorded.minor)}. Close this PR and replace it with ` +
    'one carrying the bump and the new TYPES_NODE constants together (KV-159).'
  )
}

// ---------------------------------------------------------------------------
// The command line, for CI. Nothing below is reached from a test.

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..')

const git = (...args: string[]): string =>
  execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })

/** Appends to a file GitHub Actions names in the environment, when it names one. */
function report(variable: 'GITHUB_OUTPUT' | 'GITHUB_STEP_SUMMARY', text: string): void {
  const file = process.env[variable]
  if (file !== undefined && file !== '') appendFileSync(file, `${text}\n`)
}

function lockAt(base: string): Record<string, string> {
  return pinsOf(JSON.parse(git('show', `${base}:package-lock.json`)) as unknown)
}

function lockNow(): Record<string, string> {
  return pinsOf(JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8')) as unknown)
}

async function deps(version: string): Promise<Runtime> {
  const url = `https://raw.githubusercontent.com/electron/electron/v${version}/DEPS`
  const response = await fetch(url)
  if (!response.ok) throw new Error(`${url} answered ${String(response.status)}.`)
  return runtimeOf(await response.text())
}

function gate(base: string): void {
  const bumped = moved(lockAt(base), lockNow())
  const changed = git('diff', '--name-only', base, 'HEAD').split('\n')
  const touched = CHECK_FILES.filter((file) => changed.includes(file))
  for (const m of bumped) console.log(`${m.name}: ${m.from ?? 'absent'} → ${m.to ?? 'absent'}`)
  for (const file of touched) console.log(`${file} changed: the check runs itself.`)
  const boot = bumped.length > 0 || touched.length > 0
  if (!boot) console.log('Neither Electron nor the SDK moved: nothing to boot.')
  report('GITHUB_OUTPUT', `boot=${String(boot)}`)
}

async function runtime(base: string): Promise<void> {
  const from = lockAt(base)['node_modules/electron']
  const to = lockNow()['node_modules/electron']
  if (to === undefined) throw new Error('The lockfile holds no Electron.')
  const now = await deps(to)
  const lines = [`Electron ${to}: Node ${now.node}, Chromium ${now.chromium}.`]
  if (from !== undefined && from !== to) {
    const before = await deps(from)
    lines.unshift(`Electron ${from}: Node ${before.node}, Chromium ${before.chromium}.`)
    const level = levelFor({ version: from, runtime: before }, { version: to, runtime: now })
    lines.push(
      level === 'lighter'
        ? 'Neither moved, and this is a patch: the lighter level, a launch with no key.'
        : 'One of them moved, or this is a minor or major release: the heavier level, a launch ' +
            'and a real capture with a key.',
    )
  } else {
    lines.push('The Electron pin did not move.')
  }
  const mismatch = nodeMismatch(now.node, recordedNode(readFileSync(join(ROOT, 'tests', 'pins.test.ts'), 'utf8')))
  for (const line of lines) console.log(line)
  report('GITHUB_STEP_SUMMARY', lines.join('\n\n'))
  if (mismatch !== null) {
    report('GITHUB_STEP_SUMMARY', `**${mismatch}**`)
    throw new Error(mismatch)
  }
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [command, base] = process.argv.slice(2)
  if (base === undefined || base === '' || (command !== 'gate' && command !== 'runtime')) {
    console.error('Usage: node app/scripts/bump-check.ts gate|runtime <base commit>')
    process.exit(2)
  }
  try {
    if (command === 'gate') gate(base)
    else await runtime(base)
  } catch (e) {
    console.error(e instanceof Error ? e.message : e)
    process.exit(1)
  }
}
