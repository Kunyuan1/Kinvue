import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  CHECK_FILES,
  captureNeededFor,
  electronIn,
  levelFor,
  moved,
  nodeMismatch,
  pinsOf,
  recordedNode,
  runtimeOf,
  worthRetrying,
  type Runtime,
} from '../scripts/bump-check'

/**
 * The rules of the job that boots Electron on a bump (KV-127). The job itself
 * runs only in CI, where the binary and the network are; what it decides is
 * here, against lockfiles and `DEPS` text written out.
 */

const ROOT = join(__dirname, '..', '..')
const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8')

const lock = (packages: Record<string, { version?: unknown }>): unknown => ({
  lockfileVersion: 3,
  packages: { '': { name: 'kinvue-workspace' }, ...packages },
})

describe('which packages boot Electron when they move', () => {
  it('reads Electron, every @smartspectra package and koffi, and nothing else', () => {
    expect(
      pinsOf(
        lock({
          'node_modules/electron': { version: '44.10.2' },
          'node_modules/@smartspectra/node-sdk': { version: '3.3.0' },
          'node_modules/@smartspectra/node-sdk-linux-x64': { version: '3.3.0' },
          'node_modules/electron-vite': { version: '5.0.0' },
          'node_modules/koffi': { version: '2.14.0' },
          'node_modules/protobufjs': { version: '7.6.5' },
          // Left under the app's workspace, it is the copy the app loads.
          'app/node_modules/electron': { version: '44.10.3' },
          // A copy nested under another package is not.
          'node_modules/something/node_modules/electron': { version: '1.0.0' },
          'relay/node_modules/koffi': { version: '2.15.0' },
        }),
      ),
    ).toEqual({
      'node_modules/electron': '44.10.2',
      'node_modules/@smartspectra/node-sdk': '3.3.0',
      'node_modules/@smartspectra/node-sdk-linux-x64': '3.3.0',
      'node_modules/koffi': '2.14.0',
      'app/node_modules/electron': '44.10.3',
    })
  })

  it('fails rather than reading a lockfile it cannot as one with nothing in it', () => {
    expect(() => pinsOf({ lockfileVersion: 3 })).toThrow(/no "packages" map/)
    expect(() => pinsOf(lock({ 'node_modules/electron': {} }))).toThrow(
      /gives node_modules\/electron no version/,
    )
  })

  it('reads the real lockfile, whose pins are the ones app/package.json makes', () => {
    const pins = pinsOf(JSON.parse(read('package-lock.json')) as unknown)
    const app = JSON.parse(read('app/package.json')) as {
      dependencies: Record<string, string>
      devDependencies: Record<string, string>
    }
    expect(electronIn(pins)).toBe(app.devDependencies.electron)
    expect(pins['node_modules/@smartspectra/node-sdk']).toBe(
      app.dependencies['@smartspectra/node-sdk'],
    )
  })

  it('names what moved, appeared or went, and nothing that stayed', () => {
    const base = { 'node_modules/electron': '44.10.2', 'node_modules/@smartspectra/node-sdk': '3.3.0' }
    expect(moved(base, { ...base })).toEqual([])
    expect(
      moved(base, {
        'node_modules/electron': '44.10.3',
        'node_modules/@smartspectra/node-sdk-linux-x64': '3.4.0',
      }),
    ).toEqual([
      { path: 'node_modules/@smartspectra/node-sdk', name: '@smartspectra/node-sdk', from: '3.3.0', to: null },
      {
        path: 'node_modules/@smartspectra/node-sdk-linux-x64',
        name: '@smartspectra/node-sdk-linux-x64',
        from: null,
        to: '3.4.0',
      },
      { path: 'node_modules/electron', name: 'electron', from: '44.10.2', to: '44.10.3' },
    ])
    expect(moved({}, { 'app/node_modules/electron': '44.10.3' })).toEqual([
      { path: 'app/node_modules/electron', name: 'electron', from: null, to: '44.10.3' },
    ])
  })

  it("takes the app workspace's Electron over the root's, when npm leaves one there", () => {
    expect(electronIn({ 'node_modules/electron': '44.10.2' })).toBe('44.10.2')
    expect(
      electronIn({ 'node_modules/electron': '44.10.2', 'app/node_modules/electron': '44.10.3' }),
    ).toBe('44.10.3')
    expect(electronIn({ 'node_modules/koffi': '2.16.3' })).toBeUndefined()
  })

  it('runs itself when the job or what it runs changes, and each of those exists', () => {
    // A rename would leave the job checking for a file no PR ever changes.
    for (const file of CHECK_FILES) expect(existsSync(join(ROOT, file)), file).toBe(true)
    // How koffi and the runtimes are installed, which no version says (review of #371).
    expect(CHECK_FILES).toContain('.npmrc')
  })
})

describe('what Electron vendors, read from its DEPS', () => {
  // As Electron's DEPS writes them, among a few hundred other lines.
  const deps = (node: string, chromium: string): string =>
    `vars = {\n  'chromium_version':\n    '${chromium}',\n  'node_version':\n    '${node}',\n` +
    `  'nan_version':\n    'e14bdcd1f72d62bca1d541b66da43130384ec213',\n}\n`

  it('reads the Node and the Chromium, with or without the v', () => {
    expect(runtimeOf(deps('v24.22.2', '152.0.7977.169'))).toEqual({
      node: '24.22.2',
      chromium: '152.0.7977.169',
    })
    expect(runtimeOf(deps('24.22.2', '152.0.7977.169')).node).toBe('24.22.2')
  })

  it('fails when either is missing, rather than reporting one it did not find', () => {
    expect(() => runtimeOf(deps('v24.22.2', 'main'))).toThrow(/did not state chromium_version/)
    expect(() => runtimeOf("vars = { 'chromium_version': '152.0.7977.169' }")).toThrow(
      /did not state node_version/,
    )
  })
})

describe('which of the two levels a bump needs (KV-145)', () => {
  const at = (version: string, node: string, chromium: string): { version: string; runtime: Runtime } => ({
    version,
    runtime: { node, chromium },
  })
  const before = at('44.4.3', '24.21.0', '152.0.7977.130')

  it('is the lighter one only for a patch that moves neither runtime', () => {
    expect(levelFor(before, at('44.4.4', '24.21.0', '152.0.7977.130'))).toBe('lighter')
  })

  it('is the heavier one when the Node moves, the Chromium moves, or the release is not a patch', () => {
    expect(levelFor(before, at('44.4.4', '24.22.0', '152.0.7977.130'))).toBe('heavier')
    expect(levelFor(before, at('44.4.4', '24.21.0', '152.0.7977.169'))).toBe('heavier')
    // KV-221: 44.4.5 to 44.10.2 moved both, and was a minor besides.
    expect(levelFor(before, at('44.10.2', '24.21.0', '152.0.7977.130'))).toBe('heavier')
    expect(levelFor(before, at('45.0.0', '24.21.0', '152.0.7977.130'))).toBe('heavier')
  })
})

describe('the level when the SDK or koffi moves (review of #266)', () => {
  const m = (name: string, from: string | null, to: string | null) => ({
    path: `node_modules/${name}`,
    name,
    from,
    to,
  })

  it('says nothing when only Electron moved, or nothing did', () => {
    expect(captureNeededFor([])).toBeNull()
    expect(captureNeededFor([m('electron', '44.10.2', '44.10.3')])).toBeNull()
  })

  it('names what else moved and asks for the heavier level, whatever Electron did', () => {
    expect(
      captureNeededFor([
        m('@smartspectra/node-sdk', '3.3.0', '3.4.0'),
        m('electron', '44.10.2', '44.10.3'),
        m('koffi', '2.16.3', '2.17.0'),
      ]),
    ).toBe(
      'Also moved: @smartspectra/node-sdk 3.3.0 → 3.4.0, koffi 2.16.3 → 2.17.0. Whatever ' +
        "Electron's level, that needs the heavier one: a real capture with a key, and for an " +
        "SDK release a check for new network behaviour against README's privacy claims.",
    )
    expect(captureNeededFor([m('@smartspectra/node-sdk-win32-x64', null, '3.4.0')])).toMatch(
      /^Also moved: @smartspectra\/node-sdk-win32-x64 absent → 3\.4\.0\./,
    )
  })
})

describe('the Node tests/pins.test.ts records (KV-159)', () => {
  it('is read from that file, as the one place it is written down', () => {
    const recorded = recordedNode(read('tests/pins.test.ts'))
    expect(Number.isInteger(recorded.major) && Number.isInteger(recorded.minor)).toBe(true)
    expect(() => recordedNode('const TYPES_NODE_MAJOR = 24\n')).toThrow(/no longer states/)
  })

  it('passes a Node of the same minor, whatever its patch, and names the fix otherwise', () => {
    const recorded = { major: 24, minor: 22 }
    expect(nodeMismatch('24.22.2', recorded)).toBeNull()
    expect(nodeMismatch('24.22.9', recorded)).toBeNull()
    expect(nodeMismatch('24.23.0', recorded)).toBe(
      'Electron vendors Node 24.23.0, but tests/pins.test.ts records 24.22. Close this PR and ' +
        'replace it with one carrying the bump and the new TYPES_NODE constants together (KV-159).',
    )
    expect(nodeMismatch('26.0.0', recorded)).toMatch(/^Electron vendors Node 26\.0\.0/)
  })
})

describe('fetching DEPS (review of #266)', () => {
  it('tries again after a server error or a rate limit, and not after a missing tag', () => {
    for (const status of [429, 500, 502, 503, 504]) expect(worthRetrying(status), String(status)).toBe(true)
    for (const status of [400, 403, 404, 410]) expect(worthRetrying(status), String(status)).toBe(false)
  })
})

describe('the job in CI (KV-127)', () => {
  const ci = read('.github/workflows/ci.yml')
  const start = ci.indexOf('\n  electron-bump:')
  // To the next job, or the end of the file: a job after this one is not part of it.
  const next = ci.slice(start + 1).search(/\n {2}[\w-]+:\n/)
  const job = ci.slice(start, next === -1 ? undefined : start + 1 + next)

  it('is there', () => {
    expect(start).toBeGreaterThan(-1)
    expect(job).toMatch(/^\n {2}electron-bump:\n/)
  })

  it('downloads the binary the other jobs skip', () => {
    // Set as an environment variable; its comment names it to say it is absent.
    expect(job).not.toMatch(/^\s+ELECTRON_SKIP_BINARY_DOWNLOAD:/m)
    expect(ci).toMatch(/^\s+ELECTRON_SKIP_BINARY_DOWNLOAD:/m)
    // Nor set for the whole workflow, where it would reach this job too: the
    // only env blocks are a job's or a step's, indented under it.
    expect(ci).not.toMatch(/^env:/m)
  })

  it('runs the gate, the runtime report and the smoke, the last two only past the gate', () => {
    expect(job).toMatch(/app\/scripts\/bump-check\.ts gate "\$BASE"/)
    expect(job).toMatch(
      /if: steps\.gate\.outputs\.boot == 'true'\n\s+run: node [^\n]*app\/scripts\/bump-check\.ts runtime "\$BASE"/,
    )
    expect(job).toMatch(
      /if: steps\.gate\.outputs\.boot == 'true'\n\s+working-directory: app\n\s+run: xvfb-run [^\n]*npx --no -- electron --no-sandbox scripts\/sdk-smoke\.cjs/,
    )
  })
})
