import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import lock from '../package-lock.json'
import { ALL, JUDGED, parseAudit, reachable, sort, type Audit, type Packages } from '../scripts/known-problems'

const problem = { title: 'It can be made to hang', url: 'https://github.com/advisories/GHSA-0', severity: 'high' }
const audit = (found: Record<string, string[]>): Audit => ({
  vulnerabilities: Object.fromEntries(Object.entries(found).map(([name, nodes]) => [name, { name, nodes, via: [problem] }])),
})

/** An app that makes its installer with `builder`, which brings `tar`, and a linter that does not. */
const TREE: Packages = {
  '': { devDependencies: { linter: '^1.0.0' } },
  app: { devDependencies: { builder: '^1.0.0' } },
  'node_modules/app': { link: true, resolved: 'app' },
  'node_modules/builder': { dependencies: { packer: '^1.0.0' } },
  'node_modules/packer': { dependencies: { tar: '^7.0.0' } },
  'node_modules/tar': {},
  'node_modules/linter': {},
}
const judged = { tar: { through: 'builder', why: 'Only unpacks what was checked.', read: ['GHSA-0'] } }

describe('known security problems (KV-375)', () => {
  it('are left to wait where the package is judged, and brought in by nothing else', () => {
    const { open, waiting, unused } = sort(audit({ tar: ['node_modules/tar'] }), TREE, judged)

    expect(open).toEqual([])
    expect(waiting.map(({ path }) => path)).toEqual(['node_modules/tar'])
    expect(unused).toEqual([])
  })

  it('are open in a package nobody has judged', () => {
    const { open } = sort(audit({ linter: ['node_modules/linter'] }), TREE, judged)

    expect(open).toEqual([{ name: 'linter', path: 'node_modules/linter', ...problem }])
  })

  it.each<[string, Packages]>([
    ['a package', { 'node_modules/linter': { dependencies: { tar: '^7.0.0' } } }],
    ['a workspace', { app: { dependencies: { tar: '^7.0.0' }, devDependencies: { builder: '^1.0.0' } } }],
    ['a package that takes it if it is there', { 'node_modules/linter': { optionalDependencies: { tar: '^7.0.0' } } }],
    ['a package that expects it beside it', { 'node_modules/linter': { peerDependencies: { tar: '^7.0.0' } } }],
  ])('are open again once %s uses the same copy for something else', (_who, change) => {
    const { open, unused } = sort(audit({ tar: ['node_modules/tar'] }), { ...TREE, ...change }, judged)

    expect(open.map(({ name }) => name)).toEqual(['tar'])
    expect(unused).toEqual(['tar'])
  })

  it('are open when they are new, in a package that was judged for others', () => {
    const found = audit({ tar: ['node_modules/tar'] })
    found.vulnerabilities.tar!.via.push({ title: 'Something else', url: 'https://github.com/advisories/GHSA-01', severity: 'critical' })
    const { open, waiting, unused } = sort(found, TREE, judged)

    expect(open.map(({ title }) => title)).toEqual(['Something else'])
    expect(waiting.map(({ title }) => title)).toEqual([problem.title])
    expect(unused).toEqual([])
  })

  it('are judged copy by copy', () => {
    const tree = { ...TREE, 'node_modules/linter': { dependencies: { tar: '^6.0.0' } }, 'node_modules/linter/node_modules/tar': {} }
    const { open, waiting } = sort(audit({ tar: ['node_modules/tar', 'node_modules/linter/node_modules/tar'] }), tree, judged)

    expect(waiting.map(({ path }) => path)).toEqual(['node_modules/tar'])
    expect(open.map(({ path }) => path)).toEqual(['node_modules/linter/node_modules/tar'])
  })

  it('are told once, and not again for each package that brings one in', () => {
    const found = audit({ linter: ['node_modules/linter'] })
    found.vulnerabilities.app = { name: 'app', nodes: ['app'], via: ['linter'] }

    expect(sort(found, TREE, judged).open).toHaveLength(1)
  })

  it('say when a judgement excuses nothing', () => {
    expect(sort(audit({}), TREE, judged).unused).toEqual(['tar'])
  })

  it.each([
    ['nothing at all', ''],
    ['an error of npm’s', '{"message":"request to the registry failed","error":{"code":"ENOTFOUND"}}'],
    ['something else', 'npm warn'],
  ])('are never taken for none when npm printed %s', (_what, printed) => {
    expect(() => parseAudit(printed)).toThrow('npm did not say what it found')
  })

  it('come with what went wrong, when npm could not say', () => {
    expect(() => parseAudit('', 'spawnSync ENOBUFS')).toThrow('spawnSync ENOBUFS')
  })

  it('are looked for in the tools too, on a computer set to leave them out', () => {
    // What npm is told, asked of npm, since the search itself needs the network.
    const env = { ...process.env, NODE_ENV: 'production', npm_config_omit: 'dev' }
    const left = (flags: string): string =>
      spawnSync(`npm config get omit ${flags}`, { cwd: resolve(import.meta.dirname, '..'), env, shell: true, encoding: 'utf8' }).stdout.trim()
    expect(left('')).toBe('dev')
    expect(left(ALL)).toBe('')
  }, 30_000)

  it('are judged through a package that is here, and that alone brings in a copy', () => {
    const packages = lock.packages as Packages
    for (const [name, { through }] of Object.entries(JUDGED)) {
      const kept = reachable(packages, through)
      expect(Object.keys(packages), through).toContain(`node_modules/${through}`)
      const copies = Object.keys(packages).filter((path) => path.endsWith(`node_modules/${name}`))
      expect(copies.some((path) => !kept.has(path)), name).toBe(true)
    }
  })

  it('are looked for through every package there is', () => {
    // One this cannot find its way to would be excused as electron-builder's. So every path is
    // reached when nothing is left out.
    const packages = lock.packages as Packages
    const kept = reachable(packages, 'nothing')
    expect(Object.keys(packages).filter((path) => !kept.has(path) && packages[path]!.link !== true)).toEqual([])
  })
})
