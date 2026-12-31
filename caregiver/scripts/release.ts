import { execFileSync, type StdioOptions } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * Builds the caregiver's app as the family installs it, and has it signed (KV-367):
 *
 *     npm run release -w caregiver -- <key file>
 *
 * **The key's password never comes here.** Gradle builds the app unsigned, and Android's own
 * `apksigner` signs it and asks for the password itself, at the terminal it is given.
 *
 * Android updates an app only with another signed by the same key and numbered no lower, and where
 * it refuses, the way round that people find is to remove the app, with every pairing and check-in
 * in it. So both are settled before there is a file to hand to anyone: the number is how many
 * commits `main` has, and the key is the one `signer.txt` names.
 *
 *     node caregiver/scripts/release.ts --trial <number> <key file> <app.apk>
 *
 * is CI's (`updates.sh`), with a throwaway key: numbered as told, and held to neither.
 */

const ROOT = resolve(import.meta.dirname, '../..')
const ANDROID = join(ROOT, 'caregiver/android')
/** The fingerprint of the key that signs this app's releases, which is public. Not there until the first. */
export const SIGNER = join(ANDROID, 'signer.txt')
/** The key's name in its file, as `RELEASING.md` has it made. */
export const ALIAS = 'kinvue'
/** Everything the app is built from. */
const SOURCES = ['caregiver', 'core', 'ui', 'package.json', 'package-lock.json', 'tsconfig.base.json']
const GUIDE = 'See caregiver/RELEASING.md.'

/** Something the person running this can put right: said without a stack. */
export class Refusal extends Error {}

export type Asked = { key: string; trial: { build: number; to: string } | null }

export function askedOf(args: readonly string[]): Asked {
  if (args[0] === '--trial') {
    const [, build = '', key, to, ...more] = args
    if (!/^[1-9]\d{0,8}$/.test(build) || key === undefined || to === undefined || more.length > 0) {
      throw new Refusal('Usage: release.ts --trial <number> <key file> <app.apk>')
    }
    return { key, trial: { build: Number(build), to } }
  }
  const [key, ...more] = args
  if (key === undefined || key.startsWith('-') || more.length > 0) {
    throw new Refusal(`Usage: npm run release -w caregiver -- <key file>\n${GUIDE}`)
  }
  return { key, trial: null }
}

/** Where the key is. Never in the repository, which is public. */
export function keyAt(path: string, root = ROOT): string {
  if (!existsSync(path)) throw new Refusal(`There is no key at ${path}, and an app cannot be signed without one. ${GUIDE}`)
  const key = realpathSync(path)
  const inside = relative(realpathSync(root), key)
  if (!isAbsolute(inside) && !inside.startsWith('..')) {
    throw new Refusal(`The key is inside the repository, which is public: ${key}. Move it out, and check it was never committed.`)
  }
  return key
}

/** The release's number, from a checkout that is exactly `main` as GitHub has it. */
export function numberOf(git: (...args: string[]) => string): number {
  if (git('rev-parse', '--is-shallow-repository') !== 'false') {
    throw new Refusal('This checkout has only part of the history, and the number counts all of it. Run `git fetch --unshallow`.')
  }
  git('fetch', '--quiet', 'origin', 'main')
  // Whatever another branch was numbered, `main` could reach the same number with another app.
  if (git('rev-parse', 'HEAD') !== git('rev-parse', 'FETCH_HEAD')) {
    throw new Refusal(`This is not the newest \`main\`, and a release is built from nothing else. ${GUIDE}`)
  }
  const changed = git('status', '--porcelain', '--', ...SOURCES, ':!caregiver/android/signer.txt')
  if (changed !== '') throw new Refusal(`There are changes here that are not on \`main\`:\n${changed}`)
  const build = Number(git('rev-list', '--count', 'HEAD'))
  if (!Number.isSafeInteger(build) || build < 1) throw new Error('git counted no commits')
  return build
}

/** Who signed an app, from what `apksigner verify --print-certs` prints. */
export function signerIn(printed: string): string {
  const signers = new Set([...printed.matchAll(/certificate SHA-256 digest: ([0-9a-f]{64})\b/g)].map(([, digest]) => digest!))
  const [signer, ...more] = signers
  if (signer === undefined || more.length > 0) throw new Error(`cannot tell who signed it:\n${printed}`)
  return signer
}

/** Whether this is the first release. Throws when another key signed the ones before. */
export function isFirst(signer: string, kept: string | null): boolean {
  if (kept === null) return true
  if (kept.trim() === signer) return false
  throw new Refusal(
    'This is not the key that signed the releases before, so no phone would take this as an update. ' +
      'Nobody should remove the app to install it: its check-ins and pairings would go too.\n' +
      `  signed by        ${signer}\n  signer.txt says  ${kept.trim()}\n${GUIDE}`,
  )
}

/** The newest of the SDK's build tools: `36.10.0` is after `36.9.0`. */
export function newestOf(versions: readonly string[]): string | undefined {
  return versions
    .filter((v) => /^\d+(\.\d+)*$/.test(v))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
    .at(-1)
}

/** Where Android Studio says the SDK is, in a file whose backslashes and colons are escaped. */
export const sdkIn = (properties: string): string | undefined =>
  /^sdk\.dir=(.+?)\r?$/m.exec(properties)?.[1]?.replace(/\\(.)/g, '$1')

function apksigner(): string {
  const properties = join(ANDROID, 'local.properties')
  const sdk = process.env.ANDROID_HOME ?? (existsSync(properties) ? sdkIn(readFileSync(properties, 'utf8')) : undefined)
  const tools = sdk === undefined ? undefined : join(sdk, 'build-tools')
  const newest = tools !== undefined && existsSync(tools) ? newestOf(readdirSync(tools)) : undefined
  if (tools === undefined || newest === undefined) {
    throw new Refusal(`Android's build tools were not found. Open caregiver/android in Android Studio once, or set ANDROID_HOME. ${GUIDE}`)
  }
  return join(tools, newest, 'lib/apksigner.jar')
}

function java(): string {
  const name = process.platform === 'win32' ? 'java.exe' : 'java'
  const folders = [
    ...(process.env.JAVA_HOME === undefined ? [] : [join(process.env.JAVA_HOME, 'bin')]),
    ...(process.env.PATH ?? '').split(delimiter),
  ]
  const found = folders.map((folder) => join(folder, name)).find((path) => existsSync(path))
  if (found === undefined) throw new Refusal(`Java was not found. Install a JDK, or set JAVA_HOME. ${GUIDE}`)
  return found
}

async function release(args: readonly string[]): Promise<void> {
  const asked = askedOf(args)
  // From wherever npm was asked, which is not where it runs a workspace's script.
  const from = process.env.INIT_CWD ?? process.cwd()
  const key = keyAt(resolve(from, asked.key))
  const [jvm, signs] = [java(), apksigner()]
  const run = (args: string[], stdio: StdioOptions): string => {
    try {
      return execFileSync(jvm, args, { cwd: ANDROID, stdio, encoding: 'utf8' }) ?? ''
    } catch {
      // It has said why itself, above: a mistyped password, more often than not.
      throw new Refusal('\nThat failed, as said above. There is no new app.')
    }
  }
  const build = asked.trial?.build ?? numberOf((...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim())

  // The page first, which Gradle packs. Vite is loaded here, once there is something to build.
  const vite = await import('vite')
  await vite.build({ configFile: join(ROOT, 'caregiver/shell/vite.config.ts'), logLevel: 'warn' })
  // Gradle is given nothing to read, so whatever is typed waits for what asks for the password.
  run(['-jar', 'gradle/wrapper/gradle-wrapper.jar', 'assembleRelease', `-PkinvueBuild=${String(build)}`], ['ignore', 'inherit', 'inherit'])

  const to = asked.trial === null ? join(ANDROID, `release/kinvue-${String(build)}.apk`) : resolve(from, asked.trial.to)
  const signed = `${to}.signing`
  mkdirSync(dirname(to), { recursive: true })
  try {
    console.log(`\nSigning release ${String(build)}. Android's tool asks for the key's password.`)
    run(
      ['-jar', signs, 'sign', '--ks', key, '--ks-key-alias', ALIAS, '--v4-signing-enabled', 'false', '--out', signed, 'app/build/outputs/apk/release/app-release-unsigned.apk'],
      'inherit',
    )
    const signer = signerIn(run(['-jar', signs, 'verify', '--print-certs', signed], ['ignore', 'pipe', 'inherit']))
    if (asked.trial === null && isFirst(signer, existsSync(SIGNER) ? readFileSync(SIGNER, 'utf8') : null)) {
      writeFileSync(SIGNER, `${signer}\n`)
      console.log('\nThe first release. Commit caregiver/android/signer.txt, so the next is held to the same key.')
    }
    renameSync(signed, to)
    console.log(`\n${to}\n  release    ${String(build)}\n  signed by  ${signer}`)
  } finally {
    rmSync(signed, { force: true })
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await release(process.argv.slice(2))
  } catch (e) {
    if (!(e instanceof Refusal)) throw e
    console.error(e.message)
    process.exitCode = 1
  }
}
