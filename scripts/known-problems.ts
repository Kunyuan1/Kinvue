import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

/**
 * Whether a package installed here has a known security problem that nobody has judged (KV-375).
 *
 *   node scripts/known-problems.ts
 *
 * npm knows of the problems; what it cannot know is whether one can be reached from here. That is
 * what `JUDGED` is for. Run each week by `.github/workflows/known-problems.yml`, and not on every
 * PR: a problem is published on a day of its own, and would turn red whatever was open.
 *
 * What to do with one is in README, under Conventions & Workflow.
 */

/**
 * Packages whose problems can wait, and why. By what the package does here and not by the problem,
 * since `tar` alone has a new one every few weeks. So the reason has to hold for the next one too.
 *
 * Only for a copy that `through` alone brings in. The same package reached any other way is used
 * for something else, and is not excused.
 */
export const JUDGED: Record<string, { through: string; why: string }> = {
  tar: {
    through: 'electron-builder',
    why: 'Unpacks the tools that make the installer, each checked first against a checksum electron-builder carries. Nothing else is unpacked with it.',
  },
  minimatch: {
    through: 'electron-builder',
    why: 'Matches the patterns in our own electron-builder.config.ts, and electron-builder’s, against the files of our own build.',
  },
  semver: {
    through: 'electron-builder',
    why: 'Reads the versions of Electron and of the packages in our own lockfile.',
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

/** What npm found, apart from what was judged, and which judgements nothing needs any more. */
export function sort(audit: Audit, packages: Packages, judged = JUDGED): { open: Problem[]; waiting: Problem[]; unused: string[] } {
  const open: Problem[] = []
  const waiting: Problem[] = []
  const without = new Map([...new Set(Object.values(judged).map(({ through }) => through))].map((name) => [name, reachable(packages, name)]))
  for (const { name, nodes, via } of Object.values(audit.vulnerabilities)) {
    const verdict = judged[name]
    for (const path of nodes) {
      const excused = verdict !== undefined && !without.get(verdict.through)!.has(path)
      for (const problem of via) {
        // Only a package's own. One that brings it in is listed by npm as well, and says no more.
        if (typeof problem === 'string') continue
        const { title, url, severity } = problem
        ;(excused ? waiting : open).push({ name, path, severity, title, url })
      }
    }
  }
  return { open, waiting, unused: Object.keys(judged).filter((name) => !waiting.some((one) => one.name === name)) }
}

/** npm exits 1 when it finds something and when it could not ask, so what it printed decides. */
export function parseAudit(printed: string): Audit {
  let read: Partial<Audit> | null = null
  try {
    read = JSON.parse(printed) as Partial<Audit> | null
  } catch {
    // Said below, with what was printed.
  }
  if (typeof read?.vulnerabilities !== 'object' || read.vulnerabilities === null) {
    throw new Error(`npm did not say what it found: ${printed.trim().slice(0, 500) || 'nothing printed'}`)
  }
  return read as Audit
}

function main(): void {
  const root = resolve(import.meta.dirname, '..')
  // The lockfile, and not what is installed: nothing has to be, and CI installs nothing for this.
  const { stdout } = spawnSync('npm audit --json --package-lock-only', { cwd: root, shell: true, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  const { packages } = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8')) as { packages: Packages }
  const { open, waiting, unused } = sort(parseAudit(stdout ?? ''), packages)

  for (const name of new Set(waiting.map((one) => one.name))) {
    console.log(`Can wait: ${name}, ${waiting.filter((one) => one.name === name).length} known. ${JUDGED[name]!.why}`)
  }
  for (const name of unused) console.log(`Nothing is known of ${name} now: take it off the list in scripts/known-problems.ts.`)
  for (const { severity, path, title, url } of open) console.log(`${severity.toUpperCase()}: ${path}: ${title} (${url})`)
  console.log(open.length === 0 ? 'No known problem is waiting to be judged.' : `${open.length} to update or judge. README says how, under Conventions & Workflow.`)
  if (open.length > 0) process.exitCode = 1
}

// Run only as the program, not when a test imports this file (KV-369).
if (import.meta.main !== false) main()
