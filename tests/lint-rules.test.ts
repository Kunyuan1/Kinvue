import { beforeAll, describe, expect, it } from 'vitest'
import { ESLint } from 'eslint'
import { MAIN_PROBE, MAIN_PROBE_NESTED, probeLinter } from './lint-probe'

/**
 * That no lint rule enabled today quietly stops being enabled (KV-134).
 *
 * Almost every rule here comes from `js.configs.recommended` and
 * `tseslint.configs.recommended`, and both lists ship inside the packages the
 * grouped Dependabot PR bumps. A release that drops a rule from `recommended`
 * makes lint quieter and greener with nothing failing — the same blind spot
 * `lint-boundary.test.ts` and `pins.test.ts` exist for. So the set is written
 * down here and checked against the resolved config.
 *
 * **One direction only.** A rule that disappears fails; a rule a bump *adds*
 * passes, since that makes lint stricter, not quieter. When one does fail,
 * read the release notes: if the rule was removed or renamed on purpose, edit
 * the list in the same PR — that edit is the record that someone looked.
 */

/** At error for every TypeScript file in the repo, as resolved on 2026-09-25. */
const ENABLED_FOR_TS = [
  '@typescript-eslint/ban-ts-comment',
  '@typescript-eslint/no-array-constructor',
  '@typescript-eslint/no-duplicate-enum-values',
  '@typescript-eslint/no-empty-object-type',
  '@typescript-eslint/no-explicit-any',
  '@typescript-eslint/no-extra-non-null-assertion',
  '@typescript-eslint/no-misused-new',
  '@typescript-eslint/no-namespace',
  '@typescript-eslint/no-non-null-asserted-optional-chain',
  '@typescript-eslint/no-require-imports',
  '@typescript-eslint/no-this-alias',
  '@typescript-eslint/no-unnecessary-type-constraint',
  '@typescript-eslint/no-unsafe-declaration-merging',
  '@typescript-eslint/no-unsafe-function-type',
  '@typescript-eslint/no-unused-expressions',
  '@typescript-eslint/no-unused-vars',
  '@typescript-eslint/no-wrapper-object-types',
  '@typescript-eslint/prefer-as-const',
  '@typescript-eslint/prefer-namespace-keyword',
  '@typescript-eslint/triple-slash-reference',
  'for-direction',
  'no-async-promise-executor',
  'no-case-declarations',
  'no-compare-neg-zero',
  'no-cond-assign',
  'no-constant-binary-expression',
  'no-constant-condition',
  'no-control-regex',
  'no-debugger',
  'no-delete-var',
  'no-dupe-else-if',
  'no-duplicate-case',
  'no-empty',
  'no-empty-character-class',
  'no-empty-pattern',
  'no-empty-static-block',
  'no-ex-assign',
  'no-extra-boolean-cast',
  'no-fallthrough',
  'no-global-assign',
  'no-invalid-regexp',
  'no-irregular-whitespace',
  'no-loss-of-precision',
  'no-misleading-character-class',
  'no-nonoctal-decimal-escape',
  'no-octal',
  'no-prototype-builtins',
  'no-regex-spaces',
  'no-self-assign',
  'no-shadow-restricted-names',
  'no-sparse-arrays',
  'no-unassigned-vars',
  'no-unexpected-multiline',
  'no-unsafe-finally',
  'no-unsafe-optional-chaining',
  'no-unused-labels',
  'no-unused-private-class-members',
  'no-useless-assignment',
  'no-useless-backreference',
  'no-useless-catch',
  'no-useless-escape',
  'no-var',
  'prefer-const',
  'prefer-rest-params',
  'prefer-spread',
  'preserve-caught-error',
  'require-yield',
  'use-isnan',
  'valid-typeof',
]

/**
 * typescript-eslint turns these off for `.ts`, because tsc already does their
 * job. For a `.js`/`.mjs` file nothing else checks — no tsc — so these are the
 * rules that matter most there, and `eslint.config.mjs` is exactly such a file
 * (KV-134 review: a `@eslint/js` release dropping `no-undef` would leave a
 * typo in the config lint-clean).
 */
const ENABLED_ONLY_FOR_JS = [
  'constructor-super',
  'getter-return',
  'no-class-assign',
  'no-const-assign',
  'no-dupe-args',
  'no-dupe-class-members',
  'no-dupe-keys',
  'no-func-assign',
  'no-import-assign',
  'no-new-native-nonconstructor',
  'no-obj-calls',
  'no-redeclare',
  'no-setter-return',
  'no-this-before-super',
  'no-undef',
  'no-unreachable',
  'no-unsafe-negation',
  'no-with',
]

/** typescript-eslint's `.ts`-only additions, which a `.mjs` file does not get. */
const ENABLED_ONLY_FOR_TS = ['no-var', 'prefer-const', 'prefer-rest-params', 'prefer-spread']

const ENABLED_FOR_JS = [
  ...ENABLED_FOR_TS.filter((id) => !ENABLED_ONLY_FOR_TS.includes(id)),
  ...ENABLED_ONLY_FOR_JS,
]

/** The `core/` guard, on top of the above (KV-15, KV-129), `caregiver/`'s (KV-315) and `ui/`'s (KV-318). */
const ENABLED_IN_CORE = ['no-restricted-imports', 'no-restricted-syntax']

/**
 * `app/main`'s own, on top of the above: its IPC and window guard (KV-29), and the two
 * type-aware rules for its promises (KV-135), the only rules anywhere that need types.
 */
const ENABLED_IN_MAIN = [
  'no-restricted-syntax',
  '@typescript-eslint/no-floating-promises',
  '@typescript-eslint/no-misused-promises',
]

/** The shipped config as it is, read here but never linted with: see `probes`. */
const eslint = new ESLint()
/**
 * The same, allowing `app/main`'s probe paths, which are not on disk. Every lint in this
 * file goes through it: typescript-eslint keeps one project service per process, made
 * with the options of the first lint that needs one (`lint-probe.ts`).
 */
const probes = probeLinter()

/**
 * The rule ids set to **error** for `filePath`.
 *
 * Not merely "not off" (KV-134 review): a rule a bump downgrades to `warn`
 * reports and fails nothing, which is the quieter-and-greener regression this
 * file exists for. `npm run lint` runs with `--max-warnings=0` for the same
 * reason, so "enabled" here and "fails CI" there are one statement.
 */
async function enabled(filePath: string): Promise<Set<string>> {
  const config = (await eslint.calculateConfigForFile(filePath)) as
    | { rules: Record<string, unknown> }
    | undefined
  // ESLint answers undefined for a path no config matches; say which.
  if (config === undefined) throw new Error(`no ESLint config applies to ${filePath}`)
  const isError = (setting: unknown): boolean => {
    const severity = Array.isArray(setting) ? setting[0] : setting
    return severity === 2 || severity === 'error'
  }
  return new Set(
    Object.entries(config.rules)
      .filter(([, setting]) => isError(setting))
      .map(([id]) => id),
  )
}

describe('the enabled lint rule set (KV-134)', () => {
  it.each([
    ['core/', 'core/session/__lint_probe__.ts', [...ENABLED_FOR_TS, ...ENABLED_IN_CORE]],
    ['app/main', 'app/main/__lint_probe__.ts', [...ENABLED_FOR_TS, ...ENABLED_IN_MAIN]],
    ['a folder in app/main', 'app/main/remote/__lint_probe__.ts', [...ENABLED_FOR_TS, ...ENABLED_IN_MAIN]],
    ['app/renderer', 'app/renderer/__lint_probe__.tsx', ENABLED_FOR_TS],
    ['caregiver/', 'caregiver/__lint_probe__.ts', [...ENABLED_FOR_TS, ...ENABLED_IN_CORE]],
    ['ui/', 'ui/__lint_probe__.tsx', [...ENABLED_FOR_TS, ...ENABLED_IN_CORE]],
    ['tests/', 'tests/__lint_probe__.test.ts', ENABLED_FOR_TS],
    // The one JavaScript file `eslint .` lints, and the one tsc never sees.
    ['eslint.config.mjs', 'eslint.config.mjs', ENABLED_FOR_JS],
  ])('keeps every rule enabled for %s', async (_where, filePath, expected) => {
    const actual = await enabled(filePath)
    const dropped = expected.filter((id) => !actual.has(id))
    expect(dropped, "enabled before, not now — see this file's docblock").toEqual([])
  }, 30_000)
})

/**
 * Type information only where it is asked for (KV-135). Everywhere else lints a file by
 * its text alone, which is what lets `lint-boundary.test.ts` and the others lint a probe
 * at a path that does not exist: under a project service, such a path is refused unless
 * it is allowed (`lint-probe.ts`). And it keeps `core/`'s guard from depending on a
 * TypeScript program it does not need.
 */
describe('type-aware linting, in app/main only (KV-135)', () => {
  /**
   * Whether `filePath` is linted with type information: by `projectService`, or by
   * `project`, the older way to ask for it. Either set to `false` asks for none
   * (review of #275).
   */
  async function typed(filePath: string): Promise<boolean> {
    const config = (await eslint.calculateConfigForFile(filePath)) as
      | { languageOptions?: { parserOptions?: { projectService?: unknown; project?: unknown } } }
      | undefined
    if (config === undefined) throw new Error(`no ESLint config applies to ${filePath}`)
    const options = config.languageOptions?.parserOptions
    return Boolean(options?.projectService) || Boolean(options?.project)
  }

  it.each([
    'core/session/__lint_probe__.ts',
    'core/ui/__lint_probe__.tsx',
    'relay/__lint_probe__.ts',
    'caregiver/__lint_probe__.ts',
    'ui/__lint_probe__.tsx',
    'app/preload/__lint_probe__.ts',
    'app/renderer/__lint_probe__.tsx',
    'app/scripts/__lint_probe__.ts',
    'tests/__lint_probe__.test.ts',
  ])('lints %s without it', async (filePath) => {
    expect(await typed(filePath)).toBe(false)
  })

  it.each(['app/main/__lint_probe__.ts', 'app/main/remote/__lint_probe__.ts'])('lints %s with it', async (filePath) => {
    expect(await typed(filePath)).toBe(true)
  })
})


/** Rule ids reported at error for `source` linted as `filePath`. */
async function reported(source: string, filePath = MAIN_PROBE): Promise<string[]> {
  const [result] = await probes.lintText(source, { filePath })
  if (result === undefined) throw new Error('ESLint returned no result')
  return result.messages.filter((m) => m.severity === 2).map((m) => m.ruleId ?? '(fatal)')
}

/**
 * What app/main's own promises rest on (KV-135): a promise dropped, or handed to
 * something that ignores what it returns, and a `void` that says it was meant.
 *
 * Linted at a real file (review of #275), so these run in the TypeScript program the
 * real files are linted in, not the default project a made-up path gets
 * (`lint-probe.ts`). That is the only program it can be: the default project admits
 * just the two probe paths, so a real file linted with types at all was found in its
 * configured project. `lintText` checks the text given, not the file on disk, which is
 * left alone. Any file in `app/main` will do: if this one moves, every case fails as
 * "(fatal)", and another can take its place.
 */
describe("app/main's promise rules (KV-135)", () => {
  const REAL_MAIN = 'app/main/env.ts'
  /** A module whose `go` does `body` with `work`, an async function. */
  const calling = (body: string): string =>
    `export async function work(): Promise<void> {}\nexport function go(): void {\n  ${body}\n}\n`
  const inMain = (body: string): Promise<string[]> => reported(calling(body), REAL_MAIN)
  const FLOATING = '@typescript-eslint/no-floating-promises'
  const MISUSED = '@typescript-eslint/no-misused-promises'

  beforeAll(async () => {
    // The first lint of each builds its TypeScript program, which takes seconds:
    // taken here, so no case pays it and fails Vitest's 5 s default when run alone.
    await reported('export {}', REAL_MAIN)
    await reported('export {}', MAIN_PROBE_NESTED)
  }, 30_000)

  it('reports a promise nobody awaits', async () => {
    expect(await inMain('work()')).toEqual([FLOATING])
  })

  it('reports a promise handed to what ignores it, or tested as a condition', async () => {
    expect(await inMain('[1].forEach(work)')).toEqual([MISUSED])
    expect(await inMain('if (work()) return')).toEqual([MISUSED])
  })

  it('allows a promise dropped on purpose with void, which app/main does', async () => {
    expect(await inMain('void work()')).toEqual([])
  })

  it('reports a dropped promise in a folder under app/main too', async () => {
    // No such folder exists yet, so this one is a probe path.
    expect(await reported(calling('work()'), MAIN_PROBE_NESTED)).toEqual([FLOATING])
  })

  it('does not report a dropped promise outside app/main', async () => {
    expect(await reported(calling('work()'), 'app/renderer/__lint_probe__.ts')).toEqual([])
  })
})

/**
 * Rules whose options carry the enforcement (KV-134 review). An id at error
 * can still enforce nothing if a release flips its default — `ban-ts-comment`
 * allowing a bare `@ts-ignore`, `no-empty` allowing an empty `catch` — or if
 * this repo's own `argsIgnorePattern` is widened. So these are checked the way
 * `lint-boundary.test.ts` checks the import guard: by what they report, in an
 * ordinary app/main file.
 */
describe('what the option-shaped rules still report (KV-134)', () => {
  beforeAll(async () => {
    // The config load, and app/main's TypeScript program: as above.
    await reported('export {}')
  }, 30_000)

  it('reports a bare @ts-ignore', async () => {
    expect(await reported('// @ts-ignore\nexport const x: number = 1\n')).toContain(
      '@typescript-eslint/ban-ts-comment',
    )
  })

  it('reports an empty catch', async () => {
    expect(
      await reported('export function g(f: () => void): void {\n  try {\n    f()\n  } catch {}\n}\n'),
    ).toContain('no-empty')
  })

  it('reports an unused variable and argument, and not one named with a leading underscore', async () => {
    const unused = '@typescript-eslint/no-unused-vars'
    expect(
      await reported('export function g(unused: number): void {\n  const x = 1\n}\n'),
    ).toEqual([unused, unused])
    expect(
      await reported('export function g(_unused: number): void {\n  const _x = 1\n}\n'),
    ).toEqual([])
  })
})
