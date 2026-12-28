import { beforeAll, describe, expect, it } from 'vitest'
import { MAIN_PROBE, probeLinter } from './lint-probe'

/**
 * That the `core/` import guard still fires (KV-129).
 *
 * `core/` stays free of Electron, React, the renderer, the SDK and `app/`
 * (KV-15), and the only thing enforcing it is `eslint.config.mjs`: a
 * `no-restricted-imports` block for what may be imported, and a
 * `no-restricted-syntax` block that keeps every load static so the first one
 * can see it. For any other dependency a green run means the code still works;
 * for the linter it cannot tell "nothing is imported" from "the rule stopped
 * matching". An exact `paths` entry once let `electron/main` straight past it.
 * So an eslint or typescript-eslint bump — which arrives in the grouped
 * Dependabot PR — is checked here, not trusted on its version number.
 *
 * **Tied to the config, not a copy of it.** The last test reads the resolved
 * rule options and fails if any configured group or banned syntax has no
 * probe here, so adding a sixth group without a probe is a red build rather
 * than a guard nobody tests. That couples this file to the rules' option
 * shape: a linter that restructures its options will fail it for a reason
 * that is not a regression. That is deliberate — a linter bump is exactly when
 * someone should read this config.
 *
 * Linted as text at paths that do not exist: `core/` is not type-aware, so a
 * path only has to match `core/**` for the rules to apply. If `core/` ever
 * moves to `projectService`, `lintText` at a missing path will start erroring
 * rather than degrading, and `guard` will say so. `app/main` already is
 * type-aware (KV-135), so the control there must be a probe path
 * `tests/lint-probe.ts` allows, linted with its ESLint. Nothing is written to
 * disk, and nothing here imports `core/`.
 */

const eslint = probeLinter()

const IMPORTS = 'no-restricted-imports'
const SYNTAX = 'no-restricted-syntax'
/** The test vectors' own rule (review of #277): a name of its own, beside the guards. */
const VECTORS = 'kinvue/test-vectors'

/**
 * What the guard reported for `source` linted as `filePath`.
 *
 * Throws rather than returning nothing when the file was not really linted —
 * a parse failure, or a path the config ignores both report with no rule id.
 * Filtering those away would turn "never linted" into "nothing to report",
 * and the controls below, which expect nothing, would pass on it.
 */
async function guard(source: string, filePath: string): Promise<string[]> {
  const [result] = await eslint.lintText(source, { filePath })
  if (result === undefined) throw new Error(`ESLint returned no result for ${filePath}`)
  const unlinted = result.messages.filter((m) => m.fatal === true || m.ruleId === null)
  if (unlinted.length > 0) {
    throw new Error(`${filePath} was not linted: ${unlinted.map((m) => m.message).join('; ')}`)
  }
  return result.messages
    .filter((m) => m.ruleId === IMPORTS || m.ruleId === SYNTAX || m.ruleId === VECTORS)
    .map((m) => m.message)
}

const IN_CORE = 'core/session/__lint_probe__.ts'
/** The config's `core/**` glob covers `.tsx` too, though nothing there uses it yet. */
const IN_CORE_TSX = 'core/ui/__lint_probe__.tsx'
const OUTSIDE_CORE = MAIN_PROBE
/** relay/ has an import guard of its own, with the same groups and its own reasons (KV-39). */
const IN_RELAY = 'relay/__lint_probe__.ts'
/** So has the caregiver's client (KV-315). */
const IN_CAREGIVER = 'caregiver/__lint_probe__.ts'

/** What it is, the source, and a fragment of the message it must produce. */
type Probe = [what: string, source: string, says: string]

const ELECTRON = 'must not import Electron'
const REACT = 'must not import React'
const RENDERER = 'must not reach into the renderer'
const SDK = 'must not import the SDK'
const APP = 'must not import from app/'

/** The static forms `no-restricted-imports` exists to stop. */
const STATIC: Probe[] = [
  ['Electron', "import { app } from 'electron'", ELECTRON],
  ['an Electron subpath, the form that once walked past it', "import { app } from 'electron/main'", ELECTRON],
  ['an Electron type', "import type { BrowserWindow } from 'electron'", ELECTRON],
  ['an Electron side-effect import', "import 'electron'", ELECTRON],
  ['an Electron re-export', "export { app } from 'electron'", ELECTRON],
  ['React', "import { useState } from 'react'", REACT],
  ['React DOM', "import { createRoot } from 'react-dom/client'", REACT],
  ['a React type', "import type { ReactNode } from 'react'", REACT],
  ['a React star re-export', "export * from 'react'", REACT],
  ['a testing library named for React', "import { render } from '@testing-library/react'", REACT],
  ['the renderer', "import App from '@renderer/App'", RENDERER],
  ['the SDK', "import { SmartSpectraSDK } from '@smartspectra/node-sdk'", SDK],
  ['an SDK subpath', "import { decodeMetrics } from '@smartspectra/node-sdk/messages'", SDK],
  ['app/ by a relative path', "import { createVitalsAccumulator } from '../../app/main/metrics'", APP],
  ['app/ one level up', "import { x } from '../app/main/vitals'", APP],
]

/** The dynamic forms, which `no-restricted-imports` cannot see (KV-129 review). */
const DYNAMIC: Probe[] = [
  [
    'a deferred SDK import, the likeliest way round the static rule',
    "export const load = async () => await import('@smartspectra/node-sdk/messages')",
    'dynamic import()',
  ],
  [
    'a dynamic import of a computed name',
    'export const load = (name: string) => import(name)',
    'dynamic import()',
  ],
  ['require()', "export const e = require('electron')", 'require()'],
  [
    'createRequire()',
    "import { createRequire } from 'node:module'\n" +
      "export const e = createRequire(import.meta.url)('electron')",
    'createRequire()',
  ],
  ['import x = require()', "import e = require('electron')\nexport { e }", 'import x = require()'],
]

const ALL = [...STATIC, ...DYNAMIC]

/**
 * Imports core/ may use. `@kinvue/core/*` is not a live spelling inside core/; it is here
 * in case it becomes one.
 */
const ALLOWED: [string][] = [
  ["import { readFile } from 'node:fs/promises'"],
  ["import { computeBaseline } from '../baseline'"],
  ["import { scoreSession } from '@kinvue/core/scoring'"],
]

beforeAll(async () => {
  // ESLint resolves the config on the first lint, not in its constructor, and
  // that load is most of this file's time. Taken here, under its own timeout,
  // so it cannot push whichever case runs first past Vitest's 5 s default and
  // read as the guard breaking. The first lint of an app/main path also builds
  // its TypeScript program, which app/main's type-aware rules need (KV-135).
  await guard('', IN_CORE)
  await guard('', OUTSIDE_CORE)
}, 30_000)

describe('the core/ import guard (KV-15)', () => {
  it.each(ALL)('reports %s', async (_what, source, says) => {
    const reports = await guard(source, IN_CORE)
    expect(reports.length).toBeGreaterThan(0)
    expect(reports.some((m) => m.includes(says)), reports.join(' | ')).toBe(true)
  })

  it('applies to .tsx under core/ as well', async () => {
    expect((await guard("import { app } from 'electron'", IN_CORE_TSX)).join()).toContain(ELECTRON)
  })

  it.each(ALL)('does not report %s outside core/', async (_what, source) => {
    // Otherwise a rule that fired on every file would pass the tests above.
    expect(await guard(source, OUTSIDE_CORE)).toEqual([])
  })

  it.each(ALLOWED)('does not report %s inside core/', async (source) => {
    expect(await guard(source, IN_CORE)).toEqual([])
  })

  it('refuses to call a file clean when it was never linted', async () => {
    // What keeps the "reports nothing" controls honest (KV-129 review): a path
    // the config ignores, or a file that does not parse, has no rule id to
    // filter on and would otherwise read as clean.
    await expect(guard("import { app } from 'electron'", 'out/__lint_probe__.ts')).rejects.toThrow(
      /was not linted/,
    )
    await expect(guard("import { app from 'electron'", IN_CORE)).rejects.toThrow(/was not linted/)
  })

  it('has a probe for every group and every banned syntax the config holds', async () => {
    const config = (await eslint.calculateConfigForFile(IN_CORE)) as {
      rules: Record<string, [unknown, ...unknown[]]>
    }
    const [, importOptions] = config.rules[IMPORTS] ?? []
    const patterns = (importOptions as { patterns?: { message: string }[] } | undefined)?.patterns
    const [, ...syntaxOptions] = config.rules[SYNTAX] ?? []
    const configured = [
      ...(patterns ?? []).map((p) => p.message),
      ...(syntaxOptions as { message: string }[]).map((s) => s.message),
    ]
    // A shape this cannot read is a loud failure, not an empty list that passes.
    expect(patterns?.length, `${IMPORTS} patterns`).toBeGreaterThan(0)
    expect(syntaxOptions.length, `${SYNTAX} selectors`).toBeGreaterThan(0)

    const unprobed = configured.filter(
      (message) => !ALL.some(([, , says]) => message.includes(says)),
    )
    expect(unprobed, 'configured with no probe in this file').toEqual([])
  })
})

/** What only the relay's guard refuses: core reached round its package (review of #216). */
const RELAY_ONLY: Probe[] = [
  ['core/ by a relative path', "import { x } from '../core/session/store'", 'core/ by a relative'],
  ['core/ two levels up', "import { x } from '../../core/sync/protocol'", 'core/ by a relative'],
]

describe('the relay/ import guard (KV-39)', () => {
  it.each([...STATIC, ...DYNAMIC, ...RELAY_ONLY])('reports %s', async (_what, source, says) => {
    const reports = await guard(source, IN_RELAY)
    expect(reports.some((m) => m.includes(says)), reports.join(' | ')).toBe(true)
    // The relay's own reasons, not core's: the message says which guard it is.
    expect(reports.every((m) => m.includes('relay/ ')), reports.join(' | ')).toBe(true)
  })

  it('allows what the relay and the app share, and Node', async () => {
    expect(await guard("import { ROUTES } from '@kinvue/core/sync/protocol'", IN_RELAY)).toEqual(
      [],
    )
    expect(await guard("import { createServer } from 'node:http'", IN_RELAY)).toEqual([])
  })

  it('has a probe for every group and every banned syntax the config holds', async () => {
    const config = (await eslint.calculateConfigForFile(IN_RELAY)) as {
      rules: Record<string, [unknown, ...unknown[]]>
    }
    const [, importOptions] = config.rules[IMPORTS] ?? []
    const patterns = (importOptions as { patterns?: { message: string }[] } | undefined)?.patterns
    const [, ...syntaxOptions] = config.rules[SYNTAX] ?? []
    // A shape this cannot read is a loud failure, not an empty list that passes.
    expect(patterns?.length, `${IMPORTS} patterns`).toBeGreaterThan(0)
    expect(syntaxOptions.length, `${SYNTAX} selectors`).toBeGreaterThan(0)
    const probes = [...STATIC, ...DYNAMIC, ...RELAY_ONLY]
    const unprobed = [
      ...(patterns ?? []).map((p) => p.message),
      ...(syntaxOptions as { message: string }[]).map((s) => s.message),
    ].filter((message) => !probes.some(([, , says]) => message.includes(says)))
    expect(unprobed, 'configured with no probe in this file').toEqual([])
  })

  it.each(RELAY_ONLY)('does not report %s from app/', async (_what, source) => {
    expect(await guard(source, OUTSIDE_CORE)).toEqual([])
  })
})

/** What only the caregiver's client is refused: a webview has no Node, and the relay is the other end. */
const CAREGIVER_ONLY: Probe[] = [
  ...RELAY_ONLY,
  ['a Node module', "import { createHash } from 'node:crypto'", 'must not import a Node module'],
  ['a Node type', "import type { Server } from 'node:http'", 'must not import a Node module'],
  ['a Node subpath', "import { readFile } from 'node:fs/promises'", 'must not import a Node module'],
  ['a Node module by its bare name', "import { randomBytes } from 'crypto'", 'must not import a Node module'],
  ['a bare Node subpath', "import { readFile } from 'fs/promises'", 'must not import a Node module'],
  ['relay/ by a relative path', "import { hashOf } from '../relay/keys'", 'must not import from relay/'],
  ['the relay by its package', "import { hashOf } from '@kinvue/relay/keys'", 'must not import from relay/'],
  ['the stand-in shell', "import { standIn } from './dev/stand-in'", 'must not import from dev/'],
  ['the stand-in shell from a screen', "import { standIn } from '../dev/stand-in'", 'must not import from dev/'],
]

describe('the caregiver/ import guard (KV-315)', () => {
  // React is left to it: the screens are written in it.
  const probes = [...STATIC.filter(([, , says]) => says !== REACT), ...DYNAMIC, ...CAREGIVER_ONLY]

  it.each(probes)('reports %s', async (_what, source, says) => {
    const reports = await guard(source, IN_CAREGIVER)
    expect(reports.some((m) => m.includes(says)), reports.join(' | ')).toBe(true)
    expect(reports.every((m) => m.includes('caregiver/ ')), reports.join(' | ')).toBe(true)
  })

  it('allows what it shares with the other two, its own library, and its own files', async () => {
    for (const source of [
      "import { ROUTES } from '@kinvue/core/sync/protocol'",
      "import sodium from 'libsodium-wrappers'",
      "import { publicKeys } from './crypto'",
      "import { x } from './screens/events'",
      "import { useState } from 'react'",
    ]) {
      expect(await guard(source, IN_CAREGIVER), source).toEqual([])
    }
  })

  it('leaves its tests to run on Node beside the real other ends', async () => {
    for (const [, source] of CAREGIVER_ONLY) {
      expect(await guard(source, 'caregiver/tests/__lint_probe__.ts'), source).toEqual([])
    }
  })

  it('has a probe for every group and every banned syntax the config holds', async () => {
    const config = (await eslint.calculateConfigForFile(IN_CAREGIVER)) as {
      rules: Record<string, [unknown, ...unknown[]]>
    }
    const [, importOptions] = config.rules[IMPORTS] ?? []
    const patterns = (importOptions as { patterns?: { message: string }[] } | undefined)?.patterns
    const [, ...syntaxOptions] = config.rules[SYNTAX] ?? []
    // A shape this cannot read is a loud failure, not an empty list that passes.
    expect(patterns?.length, `${IMPORTS} patterns`).toBeGreaterThan(0)
    expect(syntaxOptions.length, `${SYNTAX} selectors`).toBeGreaterThan(0)
    const unprobed = [
      ...(patterns ?? []).map((p) => p.message),
      ...(syntaxOptions as { message: string }[]).map((s) => s.message),
    ].filter((message) => !probes.some(([, , says]) => message.includes(says)))
    expect(unprobed, 'configured with no probe in this file').toEqual([])
  })
})

const IN_UI = 'ui/__lint_probe__.tsx'
const UI_ONLY: Probe[] = [
  ...CAREGIVER_ONLY.filter(([, , says]) => !says.includes('dev/')),
  ['caregiver/ by a relative path', "import { x } from '../caregiver/phone'", 'must not import from caregiver/'],
  ['the client by its package', "import { x } from '@kinvue/caregiver/phone'", 'must not import from caregiver/'],
]

describe('the ui/ import guard (KV-318)', () => {
  // React is what it is made of.
  const probes = [...STATIC.filter(([, , says]) => says !== REACT), ...DYNAMIC, ...UI_ONLY]

  it.each(probes)('reports %s', async (_what, source, says) => {
    const reports = await guard(source, IN_UI)
    expect(reports.some((m) => m.includes(says)), reports.join(' | ')).toBe(true)
    expect(reports.every((m) => m.includes('ui/ ')), reports.join(' | ')).toBe(true)
  })

  it('allows React, core/ and its own files', async () => {
    for (const source of [
      "import { useState } from 'react'",
      "import type { SessionRecord } from '@kinvue/core/session/types'",
      "import { CARD_BOX } from './boxes'",
    ]) {
      expect(await guard(source, IN_UI), source).toEqual([])
    }
  })

  it('has a probe for every group and every banned syntax the config holds', async () => {
    const config = (await eslint.calculateConfigForFile(IN_UI)) as {
      rules: Record<string, [unknown, ...unknown[]]>
    }
    const [, importOptions] = config.rules[IMPORTS] ?? []
    const patterns = (importOptions as { patterns?: { message: string }[] } | undefined)?.patterns
    const [, ...syntaxOptions] = config.rules[SYNTAX] ?? []
    expect(patterns?.length, `${IMPORTS} patterns`).toBeGreaterThan(0)
    expect(syntaxOptions.length, `${SYNTAX} selectors`).toBeGreaterThan(0)
    const unprobed = [
      ...(patterns ?? []).map((p) => p.message),
      ...(syntaxOptions as { message: string }[]).map((s) => s.message),
    ].filter((message) => !probes.some(([, , says]) => message.includes(says)))
    expect(unprobed, 'configured with no probe in this file').toEqual([])
  })
})

/**
 * The test vectors stay in the tests (review of #277). Their private keys are published,
 * so code that signs with them makes check-ins anyone can forge, and only lint stops a
 * fallback importing them: core exports the module, for the tests of four workspaces.
 */
describe('the test vectors guard', () => {
  const SAYS = 'Only tests import the test vectors'
  const BY_NAME = "import { DEVICE } from '@kinvue/core/sync/vectors'"
  const IN_SYNC = 'core/sync/__lint_probe__.ts'

  it.each([
    ['by name from app/main', BY_NAME, MAIN_PROBE],
    ['by name from the renderer', BY_NAME, 'app/renderer/__lint_probe__.tsx'],
    ['by name from the relay', BY_NAME, IN_RELAY],
    ['by name from the caregiver’s client', BY_NAME, IN_CAREGIVER],
    ['by name from core', BY_NAME, IN_CORE],
    ['by a sibling path in core/sync', "import { DEVICE } from './vectors'", IN_SYNC],
    ['by a path with the extension', "import { DEVICE } from '../sync/vectors.ts'", IN_CORE],
    ['as a type', "import type { VectorKeys } from '@kinvue/core/sync/vectors'", MAIN_PROBE],
    ['as a re-export', "export { DEVICE } from '@kinvue/core/sync/vectors'", MAIN_PROBE],
    ['as a star re-export', "export * from '@kinvue/core/sync/vectors'", MAIN_PROBE],
    [
      'through a dynamic import()',
      "export const load = async () => await import('@kinvue/core/sync/vectors')",
      MAIN_PROBE,
    ],
    [
      'through import x = require()',
      "import v = require('@kinvue/core/sync/vectors')\nexport { v }",
      MAIN_PROBE,
    ],
  ])('reports the vectors imported %s', async (_how, source, filePath) => {
    const reports = await guard(source, filePath)
    expect(reports.some((m) => m.includes(SAYS)), reports.join(' | ')).toBe(true)
  })

  it.each([
    ['app/tests/__lint_probe__.ts'],
    ['core/tests/__lint_probe__.ts'],
    ['relay/tests/__lint_probe__.ts'],
    ['caregiver/tests/__lint_probe__.ts'],
  ])('does not report them in %s', async (filePath) => {
    expect(await guard(BY_NAME, filePath)).toEqual([])
  })

  it('does not report the modules beside them', async () => {
    const envelope = "import { envelopeBytes } from '@kinvue/core/sync/envelope'"
    expect(await guard(envelope, MAIN_PROBE)).toEqual([])
    expect(await guard("import { isKey } from './protocol'", IN_SYNC)).toEqual([])
    expect(await guard("import { x } from './vectors-notes'", IN_SYNC)).toEqual([])
  })
})
