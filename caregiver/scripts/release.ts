import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ANDROID, build, failed, from, GUIDE, keyAt, Refusal, ROOT, start, tools } from './signing.ts'

/**
 * Builds the caregiver's app as the family installs it, and has it signed (KV-367):
 *
 *     npm run release -w caregiver -- <key file>
 *
 * Android updates an app only with another signed by the same key and numbered no lower, and where
 * it refuses, the way round that people find is to remove the app, with every pairing and check-in
 * in it. So both are settled before there is a file to hand to anyone: the number is how many
 * commits `main` has, and the key is the one that `signer.txt` names **on `main`**, whatever the
 * file beside this says (review of #368).
 *
 * The first release has no such file, and has to be asked for by name, `--first`. Taken for granted,
 * any key would do again in every checkout until the first one's fingerprint was merged.
 */

type Git = (...args: string[]) => string

/** The fingerprint of the key that signs this app's releases, which is public. Not there until the first. */
const SIGNER = 'caregiver/android/signer.txt'
/** Everything the app is built from. */
const SOURCES = ['caregiver', 'core', 'ui', 'package.json', 'package-lock.json', 'tsconfig.base.json']

export function askedOf(args: readonly string[]): { key: string; first: boolean } {
  const first = args[0] === '--first'
  const [key, ...more] = first ? args.slice(1) : args
  if (key === undefined || key.startsWith('-') || more.length > 0) {
    throw new Refusal(`Usage: npm run release -w caregiver -- [--first] <key file>\n${GUIDE}`)
  }
  return { key, first }
}

/** The release's number, from a checkout that is exactly `main` as GitHub has it. */
export function numberOf(git: Git): number {
  if (git('rev-parse', '--is-shallow-repository') !== 'false') {
    throw new Refusal('This checkout has only part of the history, and the number counts all of it. Run `git fetch --unshallow`.')
  }
  git('fetch', '--quiet', 'origin', 'main')
  // Whatever another branch was numbered, `main` could reach the same number with another app.
  if (git('rev-parse', 'HEAD') !== git('rev-parse', 'FETCH_HEAD')) {
    throw new Refusal(`This is not the newest \`main\`, and a release is built from nothing else. ${GUIDE}`)
  }
  const changed = git('status', '--porcelain', '--untracked-files=all', '--', ...SOURCES)
    .split('\n')
    // What the first release leaves, until it is merged. Once `main` has it, it is a file like any.
    .filter((line) => line !== '' && line !== `?? ${SIGNER}`)
  if (changed.length > 0) throw new Refusal(`There are changes here that are not on \`main\`:\n${changed.join('\n')}`)
  const count = Number(git('rev-list', '--count', 'HEAD'))
  if (!Number.isSafeInteger(count) || count < 1) throw new Error('git counted no commits')
  return count
}

/**
 * Whose key has to sign this one, or `null` when it is the first and nothing says yet. Asked once
 * the checkout is known to be `main`. `left` is the file that an earlier `--first` left here.
 */
export function pinOf(git: Git, first: boolean, left: string | null): string | null {
  if (git('ls-tree', '--name-only', 'HEAD', '--', SIGNER) === '') {
    if (first) return left?.trim() ?? null
    throw new Refusal(
      `\`main\` does not say which key signs this app: it has no ${SIGNER}. If there was a release before, merge the one it left first. ` +
        `If this is the very first, run it again with --first. ${GUIDE}`,
    )
  }
  if (first) throw new Refusal(`This is not the first release: \`main\` has ${SIGNER}. Run it again without --first.`)
  return git('show', `HEAD:${SIGNER}`).trim()
}

/**
 * The packages again, as the lockfile has them. Git ignores `node_modules`, so an old or a patched
 * one is no change to it, and the page and Capacitor are built from there. Installed and not
 * compared: a patched package has the same version (review of #368).
 */
export function installs(npm = process.env.npm_execpath): string[] {
  if (npm === undefined) throw new Refusal(`Run this as \`npm run release -w caregiver\`. ${GUIDE}`)
  return [npm, 'ci', '--no-audit', '--no-fund']
}

/** Throws when another key signed the releases before. */
export function sameKey(digest: string, pin: string | null): void {
  if (pin === null || pin === digest) return
  throw new Refusal(
    'This is not the key that signed the releases before, so no phone would take this as an update. ' +
      'Nobody should remove the app to install it: its check-ins and pairings would go too.\n' +
      `  signed by        ${digest}\n  signer.txt says  ${pin}\n${GUIDE}`,
  )
}

await start(import.meta.url, async (args) => {
  const asked = askedOf(args)
  const key = keyAt(from(asked.key))
  const found = tools()
  const git: Git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim()
  const number = numberOf(git)
  const file = join(ROOT, SIGNER)
  const pin = pinOf(git, asked.first, existsSync(file) ? readFileSync(file, 'utf8') : null)
  const install = installs()
  console.log('Installing the packages again, as the lockfile has them.')
  try {
    execFileSync(process.execPath, install, { cwd: ROOT, stdio: ['ignore', 'inherit', 'inherit'] })
  } catch (e) {
    throw failed(e)
  }
  await build(found, {
    number,
    key,
    to: join(ANDROID, `release/kinvue-${String(number)}.apk`),
    accepts: ({ digest }) => {
      sameKey(digest, pin)
      if (pin === null) {
        writeFileSync(file, `${digest}\n`)
        console.log(`\nThe first release. Commit ${SIGNER}: until \`main\` has it, there is no other.`)
      }
    },
  })
})
