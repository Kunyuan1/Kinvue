import { ESLint } from 'eslint'

/**
 * The ESLint the lint tests probe `app/main` with (KV-135).
 *
 * The lint tests lint text at paths that do not exist, so nothing is written
 * to the source tree. Everywhere else that only needs the path to match a
 * config's glob. `app/main` is linted with type information, and under a
 * project service a path that is not on disk is refused — "was not found by
 * the project service" — whatever the tsconfig includes, since a configured
 * project only lists the files it finds there. So the tests name their probe
 * paths here, over the shipped config, rather than the shipped config naming
 * them: `eslint.config.mjs` describes only the real tree.
 *
 * Only these two paths, one folder deep at most: `allowDefaultProject` takes
 * no `**`. A probe anywhere else under `app/main` fails as "was not linted",
 * and the error points at the tsconfig, not here.
 *
 * Linted this way, a probe is in the project service's default project, built
 * from `app/tsconfig.json`'s options but not the configured project the real
 * files are linted in. A test about what the real files get lints at a real
 * path instead (`lint-rules.test.ts`); the allowlist does not touch a file on
 * disk, which goes to its configured project as it would under the shipped
 * config.
 *
 * **One linter per test file.** typescript-eslint keeps a single project
 * service per process, made with the options of the first lint that needs one.
 * A plain `new ESLint()` that lints an `app/main` path first leaves the probe
 * paths refused for every later lint in the file, this linter's included. So a
 * test file that lints `app/main` at all lints everything through this one.
 */
export const MAIN_PROBE = 'app/main/__lint_probe__.ts'
/** One folder down, standing in for the first subfolder `app/main` gets. */
export const MAIN_PROBE_NESTED = 'app/main/remote/__lint_probe__.ts'

export function probeLinter(): ESLint {
  return new ESLint({
    overrideConfig: {
      files: ['app/main/**/*.ts'],
      languageOptions: {
        parserOptions: {
          projectService: {
            allowDefaultProject: ['app/main/__lint_probe__.ts', 'app/main/*/__lint_probe__.ts'],
            defaultProject: 'app/tsconfig.json',
          },
        },
      },
    },
  })
}
