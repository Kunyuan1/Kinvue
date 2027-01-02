import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

/**
 * Whether a package installed here has a known security problem that nobody has judged (KV-375).
 *
 *   node scripts/known-problems.ts
 *
 * npm knows of the problems; what it cannot know is whether one can be reached from here. That is
 * what `JUDGED` is for. Run each week by `.github/workflows/known-problems.yml`, and on a PR that
 * changes the lockfile. Not on every PR: a problem is published on a day of its own, and would turn
 * red whatever was open.
 *
 * What to do with one is in README, under Conventions & Workflow.
 */

export interface Judgement {
  /** The package that alone brings this one in. */
  through: string
  /** What it does here, and why its problems cannot be reached. */
  why: string
  /** The problems `why` was held against, by npm's number for each. */
  read: string[]
}

/**
 * Packages whose known problems can wait, and why. A problem that is not in `read` is open, however
 * good the reason: it may be of a kind the reason never thought of (review of #376). So read it,
 * see that `why` answers it, and only then add its number.
 *
 * Only for a copy that `through` alone brings in. The same package reached any other way is used
 * for something else, and is not excused.
 */
export const JUDGED: Record<string, Judgement> = {
  tar: {
    through: 'electron-builder',
    why: 'Unpacks the tools that make the installer, each checked first against a checksum electron-builder carries. It writes no archive, since the one target is NSIS, and node-gyp, which unpacks with the same copy, is not run, since `npmRebuild` is off.',
    read: [
      // An archive made to do harm when it is unpacked or listed.
      'GHSA-25mm-r35j-6hgm', 'GHSA-mhqm-9wj8-w7r4', 'GHSA-jmj2-9c5q-vw73', 'GHSA-hqgx-p3r3-2cfg',
      'GHSA-gvrf-jx37-rjv5', 'GHSA-6wwr-g865-f46r', 'GHSA-4pf9-5fpx-xmr6', 'GHSA-3wwj-8j6r-q339',
      'GHSA-98v3-7xjr-fg83', 'GHSA-wpwg-r92p-fjjh', 'GHSA-rgjp-p5j7-w36x', 'GHSA-qv2w-fc3h-pm27',
      'GHSA-p96f-8xj2-g85p', 'GHSA-mpg7-vg3p-wc3m', 'GHSA-ffhw-4r4q-5cwv', 'GHSA-7c32-79xj-j3jp',
      'GHSA-72fp-85cc-g945', 'GHSA-xm6h-2993-3ch9', 'GHSA-9hmx-4f52-v64x', 'GHSA-5qxq-cgm8-6j7r',
      'GHSA-343g-5v7x-x325', 'GHSA-9239-v992-p74f', 'GHSA-hjrx-998g-jwmr', 'GHSA-9pfw-68pj-348w',
      'GHSA-2h56-6pjq-xv8m', 'GHSA-5vw7-xqq4-x9hg', 'GHSA-5mp5-f8vr-fwgg', 'GHSA-qm2x-gh7j-rqqf',
      'GHSA-8282-h5g3-523j', 'GHSA-844h-fxvq-x544', 'GHSA-p4w4-63wp-74wq', 'GHSA-fv35-hr65-fh5c',
      // Writing one.
      'GHSA-q375-c72j-q2hj',
    ],
  },
  minimatch: {
    through: 'electron-builder',
    why: 'Matches patterns written in our own electron-builder.config.ts, or in electron-builder and the tools it brings, against the files of our own build. No pattern comes from anywhere else, and none of them calls `escape()`.',
    read: [
      'GHSA-g3hv-75wg-m249', 'GHSA-c859-jr93-m5j4',
    ],
  },
  semver: {
    through: 'electron-builder',
    why: 'Reads the versions of Electron and of the packages in our own lockfile, and the ranges they ask for.',
    read: ['GHSA-rfgr-cjwv-66j6'],
  },
}

interface Entry {
  link?: boolean
  resolved?: string
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
}
export type Packages = Record<string, Entry>

/** The parts read of what `npm audit --json` prints. A `via` that is a name is another entry here. */
export interface Audit {
  vulnerabilities: Record<string, { name: string; nodes: string[]; via: (string | { title: string; url: string; severity: string })[] }>
}

export interface Problem {
  name: string
  path: string
  severity: string
  title: string
  url: string
}

/** Every installed path that can be reached from the workspaces without going through `without`. */
export function reachable(packages: Packages, without: string): Set<string> {
  const found = new Set<string>()
  const todo = Object.keys(packages).filter((path) => !path.includes('node_modules/'))
  for (let path = todo.pop(); path !== undefined; path = todo.pop()) {
    if (found.has(path)) continue
    found.add(path)
    const entry = packages[path]!
    if (entry.link === true) continue // A workspace, which is where this began.
    const names = Object.keys({ ...entry.dependencies, ...entry.devDependencies, ...entry.optionalDependencies, ...entry.peerDependencies })
    for (const name of names) {
      if (name === without) continue
      const at = installedFor(packages, path, name)
      if (at !== undefined) todo.push(at)
    }
  }
  return found
}

/** Where Node would find `name` from the package at `from`: beside it, or in a folder above. */
function installedFor(packages: Packages, from: string, name: string): string | undefined {
  for (let folder = from; ; folder = folder.slice(0, Math.max(0, folder.lastIndexOf('/')))) {
    const at = folder === '' ? `node_modules/${name}` : `${folder}/node_modules/${name}`
    if (packages[at] !== undefined) return at
    if (folder === '') return undefined
  }
}

/** What npm found, apart from what was judged, and which judgements excuse nothing. */
export function sort(audit: Audit, packages: Packages, judged = JUDGED): { open: Problem[]; waiting: Problem[]; unused: string[] } {
  const open: Problem[] = []
  const waiting: Problem[] = []
  const without = new Map([...new Set(Object.values(judged).map(({ through }) => through))].map((name) => [name, reachable(packages, name)]))
  for (const { name, nodes, via } of Object.values(audit.vulnerabilities)) {
    const verdict = judged[name]
    for (const path of nodes) {
      const covered = verdict !== undefined && !without.get(verdict.through)!.has(path)
      for (const problem of via) {
        // Only a package's own. One that brings it in is listed by npm as well, and says no more.
        if (typeof problem === 'string') continue
        const { title, url, severity } = problem
        const read = covered && verdict.read.includes(url.slice(url.lastIndexOf('/') + 1))
        ;(read ? waiting : open).push({ name, path, severity, title, url })
      }
    }
  }
  return { open, waiting, unused: Object.keys(judged).filter((name) => !waiting.some((one) => one.name === name)) }
}

/**
 * So that npm looks at every package, whatever this computer is set to. `NODE_ENV=production`, or
 * `omit=dev` in someone's own settings, leaves the tools out, and npm then finds nothing and says
 * so (review of #376). The total it gives counts them all the same, so it does not show it.
 */
export const ALL = '--include=dev --include=optional --include=peer'

/**
 * npm exits 1 when it finds something and when it could not ask, so what it printed decides.
 * `trouble` is what else there is to say of a run that printed nothing of use.
 */
export function parseAudit(printed: string, trouble = ''): Audit {
  let read: Partial<Audit> | null = null
  try {
    read = JSON.parse(printed) as Partial<Audit> | null
  } catch {
    // Said below, with what was printed.
  }
  if (typeof read?.vulnerabilities !== 'object' || read.vulnerabilities === null) {
    const said = [printed, trouble].map((text) => text.trim().slice(0, 500)).filter((text) => text !== '')
    throw new Error(`npm did not say what it found: ${said.join('\n') || 'nothing printed'}`)
  }
  return read as Audit
}

function main(): void {
  const root = resolve(import.meta.dirname, '..')
  // The lockfile, and not what is installed: nothing has to be, and CI installs nothing for this.
  const { stdout, stderr, error } = spawnSync(`npm audit --json --package-lock-only ${ALL}`, { cwd: root, shell: true, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  const { packages } = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8')) as { packages: Packages }
  const { open, waiting, unused } = sort(parseAudit(stdout ?? '', `${error?.message ?? ''}\n${stderr ?? ''}`), packages)

  for (const name of new Set(waiting.map((one) => one.name))) {
    console.log(`Can wait: ${name}, ${waiting.filter((one) => one.name === name).length} known. ${JUDGED[name]!.why}`)
  }
  // Said, and not failed on: it excuses no problem that was not read, and a PR that fixes the last
  // of them, which is often Dependabot's, would be red for having done so.
  for (const name of unused) console.log(`The reason for ${name} excuses nothing now. If it is not listed below either, take it off the list in scripts/known-problems.ts.`)
  for (const { severity, path, title, url } of open) console.log(`${severity.toUpperCase()}: ${path}: ${title} (${url})`)
  console.log(open.length === 0 ? 'No known problem is waiting to be judged.' : `${open.length} to update or judge. README says how, under Conventions & Workflow.`)
  if (open.length > 0) process.exitCode = 1
}

// Run only as the program, not when a test imports this file (KV-369).
if (import.meta.main !== false) main()
