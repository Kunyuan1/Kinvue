/**
 * What CI checks when a PR moves Electron, the SDK or koffi beneath it (KV-127). Run by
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

/**
 * The packages whose bump boots Electron: the binary itself, the SDK with its
 * runtimes, and koffi, which loads the runtime and carries every call into it.
 * The SDK takes koffi as a caret range, so it can move under an SDK that did not
 * (review of #266). protobufjs, its other dependency, is pure JavaScript, and
 * `app/tests/vitals.test.ts` decodes real messages with it on every PR.
 *
 * Hoisted to the root, or under the app's workspace if npm ever leaves a copy
 * there, which is then the one the app loads. A copy nested under any other
 * package is not.
 */
export const WATCHED = /^(?:app\/)?node_modules\/(electron|koffi|@smartspectra\/[^/]+)$/

/**
 * Files whose change runs the boot job too: the job and what it runs. A change
 * to the check is checked by running it, rather than waiting for the next bump
 * to find it broken. And `.npmrc`, which says how koffi and the runtimes are
 * installed: no version moves, and what is there to load can (KV-147).
 */
export const CHECK_FILES = [
  '.github/workflows/ci.yml',
  'app/scripts/bump-check.ts',
  'app/scripts/sdk-smoke.cjs',
  '.npmrc',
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
  /** Its path in the lockfile, which says which copy. */
  path: string
  /** Its package name. */
  name: string
  from: string | null
  to: string | null
}

/** The watched packages whose version differs between two lockfiles, by path. */
export function moved(base: Record<string, string>, head: Record<string, string>): Moved[] {
  const paths = [...new Set([...Object.keys(base), ...Object.keys(head)])].sort()
  return paths
    .filter((path) => base[path] !== head[path])
    .map((path) => ({
      path,
      name: path.replace(/^(?:app\/)?node_modules\//, ''),
      from: base[path] ?? null,
      to: head[path] ?? null,
    }))
}

/** The Electron a lockfile pins: the app workspace's own copy if it has one, else the root's. */
export function electronIn(pins: Record<string, string>): string | undefined {
  return pins['app/node_modules/electron'] ?? pins['node_modules/electron']
}

/**
 * What to say when anything but Electron moved, or null when nothing else did. The
 * SDK, its runtimes and koffi are what a capture calls into, so their bump needs
 * the heavier level whatever Electron's level is: README, *A green Dependabot PR
 * has not been run* (review of #266).
 */
export function captureNeededFor(bumped: Moved[]): string | null {
  const others = bumped.filter((m) => m.name !== 'electron')
  if (others.length === 0) return null
  const list = others.map((m) => `${m.name} ${m.from ?? 'absent'} → ${m.to ?? 'absent'}`)
  return (
    `Also moved: ${list.join(', ')}. Whatever Electron's level, that needs the heavier one: a ` +
    'real capture with a key, and for an SDK release a check for new network behaviour ' +
    "against README's privacy claims."
  )
}

/**
 * Whether a failed fetch of `DEPS` is worth another try: a server error or a
 * rate limit may pass, while anything else in the 4xx range, a 404 for a tag
 * that is not there most of all, will not.
 */
export function worthRetrying(status: number): boolean {
  return status === 429 || status >= 500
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

/**
 * Electron's `DEPS` at a tag. Each try gives up after 30 seconds, and a server
 * error, a 429 or a dropped connection is tried again, up to three times: a
 * stalled socket would otherwise hang the job until its timeout, and one 503
 * would turn a bump red (review of #266). A 404 is not retried; the tag is not
 * there.
 */
async function deps(version: string): Promise<Runtime> {
  const url = `https://raw.githubusercontent.com/electron/electron/v${version}/DEPS`
  for (let attempt = 1; ; attempt++) {
    // Read inside the try, judged outside it: a DEPS that runtimeOf rejects
    // fails at once rather than being fetched again.
    let text: string | undefined
    let status: number | undefined
    let why: string
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(30_000) })
      if (response.ok) text = await response.text()
      else status = response.status
      why = `answered ${String(response.status)}`
    } catch (e) {
      why = `failed: ${e instanceof Error ? e.message : String(e)}`
    }
    if (text !== undefined) return runtimeOf(text)
    if (status !== undefined && !worthRetrying(status)) throw new Error(`${url} ${why}.`)
    if (attempt === 3) throw new Error(`${url}: three tries, and the last ${why}.`)
    console.log(`${url} ${why}; trying again.`)
    await new Promise((resolve) => setTimeout(resolve, 5_000 * attempt))
  }
}

function gate(base: string): void {
  const bumped = moved(lockAt(base), lockNow())
  const changed = git('diff', '--name-only', base, 'HEAD').split('\n')
  const touched = CHECK_FILES.filter((file) => changed.includes(file))
  const lines = [
    ...bumped.map((m) => `${m.path}: ${m.from ?? 'absent'} → ${m.to ?? 'absent'}`),
    ...touched.map((file) => `${file} changed, so it boots.`),
  ]
  const boot = lines.length > 0
  if (!boot) lines.push('Neither Electron, the SDK nor koffi moved: nothing to boot.')
  for (const line of lines) console.log(line)
  report('GITHUB_STEP_SUMMARY', lines.map((line) => `- ${line}`).join('\n'))
  report('GITHUB_OUTPUT', `boot=${String(boot)}`)
}

async function runtime(base: string): Promise<void> {
  const [before, after] = [lockAt(base), lockNow()]
  const from = electronIn(before)
  const to = electronIn(after)
  if (to === undefined) {
    throw new Error(
      'The lockfile holds no Electron, at the root or under app/: ' +
        'it has moved somewhere this script does not look.',
    )
  }
  const now = await deps(to)
  const lines = [`Electron ${to}: Node ${now.node}, Chromium ${now.chromium}.`]
  if (from !== undefined && from !== to) {
    const was = await deps(from)
    lines.unshift(`Electron ${from}: Node ${was.node}, Chromium ${was.chromium}.`)
    const level = levelFor({ version: from, runtime: was }, { version: to, runtime: now })
    lines.push(
      level === 'lighter'
        ? 'Neither moved, and this is a patch: the lighter level, a launch with no key.'
        : 'One of them moved, or this is a minor or major release: the heavier level, a launch ' +
            'and a real capture with a key.',
    )
  } else {
    lines.push('The Electron pin did not move.')
  }
  const others = captureNeededFor(moved(before, after))
  if (others !== null) lines.push(others)
  const mismatch = nodeMismatch(now.node, recordedNode(readFileSync(join(ROOT, 'tests', 'pins.test.ts'), 'utf8')))
  for (const line of lines) console.log(line)
  report('GITHUB_STEP_SUMMARY', lines.join('\n\n'))
  if (mismatch !== null) {
    report('GITHUB_STEP_SUMMARY', `**${mismatch}**`)
    throw new Error(mismatch)
  }
}

// Not a path of our own to compare: through a linked folder that checked nothing and passed (KV-369).
if (import.meta.main !== false) {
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
