import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ANDROID, build, claimOf, failed, from, git, GUIDE, keyAt, ownerOf, pinOn, Refusal, ROOT, SIGNER, start, THROWAWAY, tools, type Git, type Signer } from './signing.ts'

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
 * Before the first release there is no such file. `--first` writes it, **and makes no app**: whose key
 * it is has to be on `main` before there is anything to put on a phone, the first app included.
 */

/**
 * What git ignores and a release leaves, or Android Studio. Anything else that it ignores is a
 * change like any: vite would read an `.env`, and git would not have said that it was there.
 */
const LEFT = [
  'node_modules/',
  'caregiver/android/.gradle/',
  'caregiver/android/.idea/',
  'caregiver/android/app/build/',
  'caregiver/android/app/src/main/assets/public/',
  'caregiver/android/build/',
  'caregiver/android/local.properties',
  'caregiver/android/release/',
]

export function askedOf(args: readonly string[]): { key: string; first: boolean } {
  const first = args[0] === '--first'
  const [key, ...more] = first ? args.slice(1) : args
  if (key === undefined || key.startsWith('-') || more.length > 0) {
    throw new Refusal(`Usage: npm run release -w caregiver -- [--first] <key file>\n${GUIDE}`)
  }
  return { key, first }
}

/**
 * The release's number, from a folder that is for releases and is exactly `main` as GitHub has it.
 *
 * The folder is the one the guide has made: a worktree beside the usual checkout, on no branch. A
 * release installs this app's packages over whatever is there, and in the usual checkout the desktop
 * app and the relay would run no more (review of #368).
 */
export function numberOf(git: Git): number {
  const [own, shared] = ['--git-dir', '--git-common-dir'].map((which) => git('rev-parse', '--path-format=absolute', which))
  if (own === shared || git('branch', '--show-current') !== '') {
    throw new Refusal(`This is not a folder for releases, and one would replace the packages installed here. Make that folder first. ${GUIDE}`)
  }
  if (git('rev-parse', '--is-shallow-repository') !== 'false') {
    throw new Refusal('This checkout has only part of the history, and the number counts all of it. Run `git fetch --unshallow`.')
  }
  git('fetch', '--quiet', 'origin', 'main')
  // Whatever another branch was numbered, `main` could reach the same number with another app.
  if (git('rev-parse', 'HEAD') !== git('rev-parse', 'FETCH_HEAD')) {
    throw new Refusal(`This is not the newest \`main\`, and a release is built from nothing else. ${GUIDE}`)
  }
  // Of the whole folder: vite looks for settings all the way up from the page, and npm at the root.
  const changed = git('status', '--porcelain', '--ignored=matching')
    .split('\n')
    // What `--first` leaves, until it is merged. Once `main` has it, it is a file like any.
    .filter((line) => line !== '' && line !== `?? ${SIGNER}` && !LEFT.some((path) => line === `!! ${path}`))
  if (changed.length > 0) {
    throw new Refusal(`There are files here that are not on \`main\`, and the app could be built from them:\n${changed.join('\n')}`)
  }
  const count = Number(git('rev-list', '--count', 'HEAD'))
  if (!Number.isSafeInteger(count) || count < 1) throw new Error('git counted no commits')
  return count
}

/**
 * Throws unless the number is above every release made in this folder. It goes down only if `main`'s
 * history is written again, and then no phone would take the app (review of #368).
 */
export function above(number: number, made: readonly string[]): void {
  const last = Math.max(0, ...made.map((name) => Number(/^kinvue-(\d+)\.apk$/.exec(name)?.[1] ?? 0)))
  if (number > last) return
  throw new Refusal(
    number === last
      ? `Release ${String(number)} is here already, and \`main\` has nothing newer. Hand that one out, or delete it to have it built again.`
      : `This would be release ${String(number)}, and ${String(last)} was made here before it, so no phone that has that one would take it. ` +
          `Nobody should remove the app to install it. \`main\` has fewer commits than it had. ${GUIDE}`,
  )
}

/** What `signer.txt` is to say. Not of a key that a trial could be signed with. */
export function pinFor({ digest, name }: Signer): string {
  // Whatever else is in the name. `apksigner` and Node each write one of several parts in its own way.
  if (name.split(/[\n,+]/).some((part) => part.trim() === THROWAWAY)) throw new Refusal(`This key is ${name}, made to be thrown away, and a trial could be signed with it. Make another. ${GUIDE}`)
  return `${digest}\n`
}

/**
 * The packages again, as the lockfile has them. Git ignores `node_modules`, so an old or a patched
 * one is no change to it, and the page and Capacitor are built from there. Installed and not
 * compared: a patched package has the same version (review of #368).
 *
 * Only this app's, and **none of them runs a script of its own**: one that did could change
 * Android's signing tool, moments before that asks for the password. None is needed. CI builds what
 * the emulators open from packages installed this way.
 */
export function installs(npm = process.env.npm_execpath): string[] {
  if (npm === undefined) throw new Refusal(`Run this as \`npm run release -w caregiver\`. ${GUIDE}`)
  return [npm, 'ci', '--ignore-scripts', '--workspace', 'caregiver', '--include-workspace-root', '--no-audit', '--no-fund']
}

/** Throws when it is not the key that `main` names. */
export function sameKey(digest: string, pin: string): void {
  if (pin === digest) return
  throw new Refusal(
    'This is not the key that `main` names, so no phone with the app would take this as an update. ' +
      'Nobody should remove the app to install it: its check-ins and pairings would go too.\n' +
      `  signed by        ${digest}\n  signer.txt says  ${pin}\n${GUIDE}`,
  )
}

/** What a release does to the world, so that a test can see what is done, and in what order. */
export type Does = {
  git: Git
  /** The names in the folder that releases go to. */
  made: () => string[]
  /** What the file beside this says, merged or not. */
  signer: () => string | undefined
  write: (says: string) => void
  ownerOf: (key: string) => Signer
  claimOf: (key: string) => Signer | undefined
  install: () => void
  build: (number: number, accepts: (signer: Signer) => void) => Promise<void>
  say: (words: string) => void
}

export async function release({ key, first }: { key: string; first: boolean }, does: Does): Promise<void> {
  const number = numberOf(does.git)
  const pin = pinOn(does.git)
  const waiting = pin === null ? does.signer()?.trim() : undefined
  if (first) {
    if (pin !== null) throw new Refusal(`\`main\` says already which key signs this app, in ${SIGNER}. Run this again without --first.`)
    does.say("Java's own tool asks for the key's password.")
    const says = pinFor(does.ownerOf(key))
    if (waiting !== undefined && waiting !== says.trim()) {
      throw new Refusal(`${SIGNER} is here already, not merged yet, and names another key:\n  it says       ${waiting}\n  this key is   ${says.trim()}\nDelete it if it is the wrong one. ${GUIDE}`)
    }
    does.write(says)
    does.say(`\n${SIGNER}\n  signed by  ${says}\nNo app was made. Commit that file and merge it: \`main\` then has whose key it is, and releases can be made.`)
    return
  }
  if (pin === null) {
    throw new Refusal(
      waiting === undefined
        ? `\`main\` does not say which key signs this app: it has no ${SIGNER}. Run this with --first, and merge what it writes. ${GUIDE}`
        : `${SIGNER} is here, and not on \`main\` yet. Merge it first. ${GUIDE}`,
    )
  }
  above(number, does.made())
  // A wrong key now, if it says so, and not after the wait. What signed the app is asked all the same.
  const claimed = does.claimOf(key)
  if (claimed !== undefined) sameKey(claimed.digest, pin)
  does.say('Installing the packages again, as the lockfile has them.')
  does.install()
  await does.build(number, ({ digest }) => sameKey(digest, pin))
  does.say(`  built from ${does.git('rev-parse', 'HEAD')}`)
}

await start(import.meta.main, async (args) => {
  const asked = askedOf(args)
  const key = keyAt(from(asked.key))
  const file = join(ROOT, SIGNER)
  const releases = join(ANDROID, 'release')
  // Found when there is an app to make, and before the wait for it.
  let found: ReturnType<typeof tools>
  await release(
    { ...asked, key },
    {
      git,
      made: () => (existsSync(releases) ? readdirSync(releases) : []),
      signer: () => (existsSync(file) ? readFileSync(file, 'utf8') : undefined),
      write: (says) => writeFileSync(file, says),
      ownerOf,
      claimOf,
      install: () => {
        found = tools()
        try {
          execFileSync(process.execPath, installs(), { cwd: ROOT, stdio: ['ignore', 'inherit', 'inherit'] })
        } catch (e) {
          throw e instanceof Refusal ? e : failed(e)
        }
      },
      build: (number, accepts) => build(found, { number, key, to: join(releases, `kinvue-${String(number)}.apk`), accepts }),
      say: (words) => console.log(words),
    },
  )
})
