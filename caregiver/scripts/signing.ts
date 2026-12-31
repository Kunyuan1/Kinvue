import { execFileSync, type StdioOptions } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * Building the caregiver's app and having it signed (KV-367): what the owner's `release.ts` and
 * CI's `trial.ts` share. **Neither gets an app out of it without saying whose key is right**, by the
 * `accepts` that `build` is given, so there is no key that nobody has looked at.
 *
 * **The key's password never comes here.** Gradle builds the app unsigned, and Android's own
 * `apksigner` signs it and asks for the password itself, at the terminal it is given.
 */

export const ROOT = resolve(import.meta.dirname, '../..')
export const ANDROID = join(ROOT, 'caregiver/android')
/** The key's name in its file, as `RELEASING.md` has it made. */
export const ALIAS = 'kinvue'
/**
 * The name in a key that is made to be thrown away, as `updates.sh` makes them. **A key is for
 * trials or for releases, and never both** (review of #368): `trial.ts` takes no other, and
 * `release.ts` takes none of these, so the family's can be in no trial, whatever it was named.
 */
export const THROWAWAY = 'CN=throwaway'
export const GUIDE = 'See caregiver/RELEASING.md.'

/** Something the person running this can put right: said without a stack. */
export class Refusal extends Error {}

/** Where the key is. Never in the repository, which is public. */
export function keyAt(path: string, root = ROOT): string {
  if (!existsSync(path)) throw new Refusal(`There is no key at ${path}, and an app cannot be signed without one. ${GUIDE}`)
  const key = realpathSync(path)
  const inside = relative(realpathSync(root), key)
  // `..keys` is a folder in it, and only `..` the way out.
  if (!isAbsolute(inside) && inside !== '..' && !inside.startsWith(`..${sep}`)) {
    throw new Refusal(`The key is inside the repository, which is public: ${key}. Move it out, and check it was never committed.`)
  }
  return key
}

/** Who signed an app: the key's fingerprint, and the name in its certificate. */
export type Signer = { digest: string; name: string }

/** Who signed an app, from what `apksigner verify --print-certs` prints. */
export function signerIn(printed: string): Signer {
  const all = (pattern: RegExp): string[] => [...new Set([...printed.matchAll(pattern)].map(([, found]) => found!))]
  const digests = all(/certificate SHA-256 digest: ([0-9a-f]{64})\b/g)
  const names = all(/certificate DN: (.+?)\r?$/gm)
  if (digests.length !== 1 || names.length !== 1) throw new Error(`cannot tell who signed it:\n${printed}`)
  return { digest: digests[0]!, name: names[0]! }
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

function jdk(program: 'java' | 'keytool'): string {
  const name = process.platform === 'win32' ? `${program}.exe` : program
  const folders = [
    ...(process.env.JAVA_HOME === undefined ? [] : [join(process.env.JAVA_HOME, 'bin')]),
    ...(process.env.PATH ?? '').split(delimiter),
  ]
  const found = folders.map((folder) => join(folder, name)).find((path) => existsSync(path))
  if (found === undefined) throw new Refusal(`${program} was not found. Install a JDK, or set JAVA_HOME. ${GUIDE}`)
  return found
}

/**
 * What to say of a program that failed. One that ran and ended has said why itself, above: a
 * mistyped password, more often than not. One that never started, or was stopped, has not, and what
 * Node says of it is all there is (review of #368).
 */
export function failed(e: unknown): Error {
  const { status, stdout } = e as { status?: unknown; stdout?: unknown }
  if (typeof status !== 'number') return e instanceof Error ? e : new Error(String(e))
  // Kept from the screen when it was read here, so said now.
  const kept = typeof stdout === 'string' && stdout.trim() !== '' ? `\n${stdout.trim()}` : ''
  return new Refusal(`${kept}\nThat failed (${String(status)}), as said above.`)
}

/** Java and Android's tools, found before there is anything to wait for. */
export const tools = (): { jvm: string; signs: string } => ({ jvm: jdk('java'), signs: apksigner() })

/** Whose key a certificate is, told as `signerIn` tells it of an app that the key signed. */
export function signerOf(certificate: Buffer): Signer {
  const { fingerprint256, subject } = new X509Certificate(certificate)
  return { digest: fingerprint256.replaceAll(':', '').toLowerCase(), name: subject }
}

/** Whose key this is, before it has signed anything. `keytool` asks for the password itself. */
export function ownerOf(key: string): Signer {
  const keytool = jdk('keytool')
  const dir = mkdtempSync(join(tmpdir(), 'kinvue-key-'))
  // To a file: with its output read here, `keytool` would show the password as it is typed.
  const file = join(dir, 'certificate')
  try {
    execFileSync(keytool, ['-exportcert', '-keystore', key, '-alias', ALIAS, '-file', file], { stdio: 'inherit' })
    return signerOf(readFileSync(file))
  } catch (e) {
    throw failed(e)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** From wherever npm was asked, which is not where it runs a workspace's script. */
export const from = (path: string): string => resolve(process.env.INIT_CWD ?? process.cwd(), path)

/**
 * Builds the app as `number`, has it signed with `key`, and leaves it at `to` only if `accepts`,
 * told who signed it, does not throw.
 */
export async function build(
  { jvm, signs }: { jvm: string; signs: string },
  { number, key, to, accepts }: { number: number; key: string; to: string; accepts: (signer: Signer) => void },
): Promise<void> {
  const run = (args: string[], stdio: StdioOptions): string => {
    try {
      return execFileSync(jvm, args, { cwd: ANDROID, stdio, encoding: 'utf8' }) ?? ''
    } catch (e) {
      throw failed(e)
    }
  }
  // The page first, which Gradle packs. Vite is loaded here, once there is something to build.
  const vite = await import('vite')
  await vite.build({ configFile: join(ROOT, 'caregiver/shell/vite.config.ts'), logLevel: 'warn' })
  // Gradle is given nothing to read, so whatever is typed waits for what asks for the password.
  run(['-jar', 'gradle/wrapper/gradle-wrapper.jar', 'assembleRelease', `-PkinvueBuild=${String(number)}`], ['ignore', 'inherit', 'inherit'])

  // An app's name, so that wherever a run is cut short, git ignores what it leaves.
  const signed = to.replace(/(\.apk)?$/, '.signing.apk')
  mkdirSync(dirname(to), { recursive: true })
  try {
    console.log(`\nSigning release ${String(number)}. Android's tool asks for the key's password.`)
    run(
      ['-jar', signs, 'sign', '--ks', key, '--ks-key-alias', ALIAS, '--v4-signing-enabled', 'false', '--out', signed, 'app/build/outputs/apk/release/app-release-unsigned.apk'],
      'inherit',
    )
    const signer = signerIn(run(['-jar', signs, 'verify', '--print-certs', signed], ['ignore', 'pipe', 'inherit']))
    accepts(signer)
    renameSync(signed, to)
    console.log(`\n${to}\n  release    ${String(number)}\n  signed by  ${signer.digest}`)
  } finally {
    rmSync(signed, { force: true })
  }
}

/**
 * Runs a script's `main`, unless a test is importing it. A refusal is said without a stack.
 *
 * Node names a module by where its file really is, and `argv` by the way it was reached. Through a
 * linked folder the two differ, and the script would build nothing and say nothing (review of #368).
 */
export async function start(module: string, main: (args: string[]) => Promise<void>): Promise<void> {
  if (process.argv[1] === undefined || module !== pathToFileURL(realpathSync(process.argv[1])).href) return
  try {
    await main(process.argv.slice(2))
  } catch (e) {
    if (!(e instanceof Refusal)) throw e
    console.error(e.message)
    process.exitCode = 1
  }
}
