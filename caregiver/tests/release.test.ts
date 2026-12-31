import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { askedOf, installs, numberOf, pinFor, pinOf, sameKey } from '../scripts/release'
import { ALIAS, failed, keyAt, newestOf, Refusal, sdkIn, signerIn, signerOf, THROWAWAY } from '../scripts/signing'
import { onlyThrowaway, trialOf } from '../scripts/trial'

/**
 * What `npm run release -w caregiver` refuses before anything is built or handed to anyone
 * (KV-367). That the signed app opens and updates is `updates.sh`'s, on an emulator in CI.
 */

const ROOT = resolve(__dirname, '../..')
const text = (path: string): string => readFileSync(resolve(ROOT, path), 'utf8')

let dir: string
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'kinvue-release-'))
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe('what it is asked for', () => {
  it('is a key, and whether it is the first', () => {
    expect(askedOf(['my key.p12'])).toEqual({ key: 'my key.p12', first: false })
    expect(askedOf(['--first', 'k.p12'])).toEqual({ key: 'k.p12', first: true })
    for (const args of [[], ['--help'], ['a', 'b'], ['--first'], ['k.p12', '--first'], ['--trial', '3', 'k.p12', 'out.apk'], ['--trial', 'k.p12']]) {
      expect(() => askedOf(args), args.join(' ')).toThrow(Refusal)
    }
  })

  it('is a number, a key and a file in CI', () => {
    expect(trialOf(['3', 'k.p12', 'out.apk'])).toEqual({ number: 3, key: 'k.p12', to: 'out.apk' })
    for (const args of [[], ['3', 'k.p12'], ['0', 'k', 'o'], ['1.5', 'k', 'o'], ['3', 'k', 'o', 'more']]) {
      expect(() => trialOf(args), args.join(' ')).toThrow(Refusal)
    }
  })

  it('is a key that is there, and not in the repository', () => {
    const repo = join(dir, 'repo')
    mkdirSync(join(repo, 'deep'), { recursive: true })
    mkdirSync(join(dir, 'repo-keys'))
    writeFileSync(join(repo, 'deep/in.p12'), '')
    writeFileSync(join(dir, 'repo-keys/out.p12'), '')
    expect(() => keyAt(join(dir, 'none.p12'), repo)).toThrow(/There is no key at/)
    expect(() => keyAt(join(repo, 'deep/in.p12'), repo)).toThrow(/inside the repository/)
    // Named as the way out is, and no way out.
    mkdirSync(join(repo, '..keys'))
    for (const named of ['..keys/in.p12', '..in.p12']) {
      writeFileSync(join(repo, named), '')
      expect(() => keyAt(join(repo, named), repo), named).toThrow(/inside the repository/)
    }
    // Beside it, by a name that starts the same.
    expect(keyAt(join(dir, 'repo-keys/out.p12'), repo)).toMatch(/out\.p12$/)
  })
})

describe('the number of a release', () => {
  /** Git's answers, for a checkout that a release can be built from, but for what is given. */
  const git = (answers: Record<string, string> = {}) => {
    const asked: string[] = []
    const said: Record<string, string> = {
      'rev-parse --is-shallow-repository': 'false',
      'rev-parse HEAD': 'abc',
      'rev-parse FETCH_HEAD': 'abc',
      'rev-list --count HEAD': '712',
      ...answers,
    }
    // `main` with the file, once it has been merged.
    const pinned = answers['show HEAD:caregiver/android/signer.txt'] !== undefined
    said['ls-tree --name-only HEAD -- caregiver/android/signer.txt'] = pinned ? 'caregiver/android/signer.txt' : ''
    return {
      asked,
      ask: (...args: string[]) => {
        asked.push(args.join(' '))
        return said[args.join(' ')] ?? (args[0] === 'status' ? (said.status ?? '') : '')
      },
    }
  }

  it('is how many commits `main` has, as GitHub has it now', () => {
    const { asked, ask } = git()
    expect(numberOf(ask)).toBe(712)
    expect(asked.indexOf('fetch --quiet origin main')).toBeGreaterThan(-1)
    expect(asked.indexOf('fetch --quiet origin main')).toBeLessThan(asked.indexOf('rev-parse FETCH_HEAD'))
  })

  it('is given to nothing else: a branch, an older `main`, changes, or part of the history', () => {
    const refused = (answers: Record<string, string>) => () => numberOf(git(answers).ask)
    expect(refused({ 'rev-parse FETCH_HEAD': 'def' })).toThrow(/not the newest `main`/)
    expect(refused({ status: '?? core/new.ts' })).toThrow(/core\/new\.ts/)
    expect(refused({ 'rev-parse --is-shallow-repository': 'true' })).toThrow(/part of the history/)
    expect(refused({ 'rev-list --count HEAD': '' })).toThrow(/counted no commits/)
  })

  it('leaves the key to `main`, and to nothing beside it', () => {
    const ours = 'a'.repeat(64)
    const merged = git({ 'show HEAD:caregiver/android/signer.txt': `${ours}\r\n` }).ask
    expect(pinOf(merged, false)).toBe(ours)
    expect(() => pinOf(merged, true)).toThrow(/says already/)
    // Emptied on `main` is not "none yet": no key is that one.
    const emptied = pinOf(git({ 'show HEAD:caregiver/android/signer.txt': '' }).ask, false)
    expect(emptied).toBe('')
    expect(() => sameKey(ours, emptied!)).toThrow(Refusal)

    // With none there, no app: only the file, to be merged.
    const { ask } = git()
    expect(() => pinOf(ask, false)).toThrow(/--first/)
    expect(pinOf(ask, true)).toBeNull()
    const script = text('caregiver/scripts/release.ts')
    const first = script.slice(script.indexOf('if (pin === null) {'), script.indexOf('const found = tools()'))
    expect(first).toMatch(/pinFor\(ownerOf\(key\)\)[\s\S]*return\n {2}}\n {2}$/)
    expect(first).not.toContain('build(')
  })

  it('is built from packages installed again, which git would not see were changed', () => {
    expect(installs('npm-cli.js').slice(0, 2)).toEqual(['npm-cli.js', 'ci'])
    // None of them with a script to run, on the computer that is about to be told the password.
    expect(installs('npm-cli.js')).toContain('--ignore-scripts')
    // And it is what CI builds the emulators' releases from.
    const jobs = text('.github/workflows/ci.yml')
    const emulator = jobs.slice(jobs.indexOf('\n  android-emulator:'), jobs.indexOf('updates.sh make'))
    expect([...emulator.matchAll(/run: npm (ci.*)$/gm)].map(([, args]) => args!.trim().split(' '))).toEqual([installs('npm-cli.js').slice(1)])
    vi.stubEnv('npm_execpath', undefined)
    expect(() => installs()).toThrow(/npm run release/)
    vi.unstubAllEnvs()
    const script = text('caregiver/scripts/release.ts')
    expect(script.lastIndexOf('execFileSync(process.execPath, install,')).toBeGreaterThan(script.lastIndexOf('numberOf(git)'))
    expect(script.lastIndexOf('execFileSync(process.execPath, install,')).toBeLessThan(script.lastIndexOf('await build('))
  })

  // Git itself, for what only it can say. One repository, since each command is a program started,
  // which takes a busy Windows computer half a second.
  it('counts as changes what the app is built from, and nothing beside it', () => {
    const repo = join(dir, 'checkout')
    mkdirSync(join(repo, 'core'), { recursive: true })
    // Git tells a hook which repository it is in, over whatever folder this names. Run by the
    // pre-commit hook, these would be commits in the real one.
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')))
    const run = (...args: string[]): string =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], {
        cwd: repo,
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim()
    run('init', '--quiet', '-b', 'main')
    run('commit', '--quiet', '--allow-empty', '-m', 'one')
    const ask = (...args: string[]): string =>
      args[0] === 'status' || args[0] === 'rev-list' ? run(...args) : git().ask(...args)
    writeFileSync(join(repo, 'notes.md'), 'built into nothing')
    // The first release writes this one, and the next must not be stopped by it.
    mkdirSync(join(repo, 'caregiver/android'), { recursive: true })
    writeFileSync(join(repo, 'caregiver/android/signer.txt'), '')
    expect(numberOf(ask)).toBe(1)
    writeFileSync(join(repo, 'core/new.ts'), '')
    expect(() => numberOf(ask)).toThrow(/core\//)
    rmSync(join(repo, 'core/new.ts'))
    // Merged, it is a file like any other.
    run('add', 'caregiver')
    run('commit', '--quiet', '-m', 'two')
    expect(numberOf(ask)).toBe(2)
    writeFileSync(join(repo, 'caregiver/android/signer.txt'), 'another')
    expect(() => numberOf(ask)).toThrow(/signer\.txt/)
    rmSync(join(repo, 'caregiver/android/signer.txt'))
    expect(() => numberOf(ask)).toThrow(/signer\.txt/)
  }, 30_000)
})

describe('who signed it', () => {
  const [ours, another] = ['a'.repeat(64), 'b'.repeat(64)]
  const printed = (...digests: string[]): string =>
    digests.map((d, i) => `Signer #${String(i + 1)} certificate DN: CN=Kinvue\nSigner #${String(i + 1)} certificate SHA-256 digest: ${d}\nSigner #${String(i + 1)} certificate SHA-1 digest: ${'c'.repeat(40)}\nSigner #${String(i + 1)} public key SHA-256 digest: ${'d'.repeat(64)}`).join('\n')

  it('is read from what Android’s own tool says, or not at all', () => {
    expect(signerIn(printed(ours))).toEqual({ digest: ours, name: 'CN=Kinvue' })
    // Said once for each way the app is signed, by some versions of it.
    expect(signerIn(printed(ours, ours)).digest).toBe(ours)
    expect(() => signerIn(printed(ours, another))).toThrow(/cannot tell/)
    expect(() => signerIn('Verified')).toThrow(/cannot tell/)
    // A name decides what a trial takes, so there is one or none.
    expect(() => signerIn(`${printed(ours)}\n${printed(ours).replace('CN=Kinvue', THROWAWAY)}`)).toThrow(/cannot tell/)
  })

  // `--first` reads the certificate, and a release is told by `apksigner`. A key told two ways would
  // be another key. These two are what `keytool -list -v` prints of the certificate kept here.
  it('is told of a key as it is of an app', () => {
    const { digest, name } = signerOf(readFileSync(resolve(__dirname, 'throwaway-key.pem')))
    expect(digest).toBe('79ce26ac3c1a60c96fc90d38bf664e731af134aa8e04d242032e56f417e1a17d')
    expect(name).toBe(THROWAWAY)
  })

  it('is the key that signed the ones before, or there is no app to hand to anyone', () => {
    expect(() => sameKey(ours, ours)).not.toThrow()
    expect(() => sameKey(another, ours)).toThrow(/not the key that `main` names/)
  })

  // Numbered as anyone likes and built from anything, one signed by the family's key would keep every
  // release off the phone it reached (review of #368).
  it('is never the family’s key in a trial', () => {
    const { name } = signerIn(printed(ours))
    expect(text('caregiver/RELEASING.md')).toContain(`-dname "${name}"`)
    expect(() => onlyThrowaway({ digest: ours, name })).toThrow(Refusal)
    expect(() => onlyThrowaway({ digest: ours, name: `${THROWAWAY}, O=x` })).toThrow(Refusal)
    expect(() => onlyThrowaway({ digest: ours, name: THROWAWAY })).not.toThrow()
    // And the other way: named as they are, it could be in one, so it signs no release.
    expect(pinFor({ digest: ours, name })).toBe(`${ours}\n`)
    expect(() => pinFor({ digest: ours, name: THROWAWAY })).toThrow(Refusal)
    expect(text('caregiver/android/updates.sh')).toContain(`-dname ${THROWAWAY}\n`)
    expect(text('caregiver/scripts/release.ts')).not.toMatch(/trial\.ts|trialOf|onlyThrowaway/)
    expect(text('caregiver/package.json')).not.toMatch(/trial/)
  })
})

it('finds the newest build tools, where Android Studio put them', () => {
  expect(newestOf(['36.9.0', '36.10.0', '37.0.0-rc1', '9.0.0', '.DS_Store'])).toBe('36.10.0')
  expect(newestOf([])).toBeUndefined()
  expect(sdkIn('# made by Android Studio\r\nsdk.dir=C\\:\\\\Users\\\\a b\\\\Sdk\r\n')).toBe('C:\\Users\\a b\\Sdk')
  expect(sdkIn('sdk.dir=/home/a/Sdk\n')).toBe('/home/a/Sdk')
})

it('runs through a linked folder too, where it would have done nothing and said so to nobody', () => {
  const link = join(dir, 'linked')
  symlinkSync(ROOT, link, 'junction')
  try {
    for (const script of ['release', 'trial']) {
      const { status, stderr } = spawnSync(process.execPath, [join(link, `caregiver/scripts/${script}.ts`)], { encoding: 'utf8' })
      expect(stderr, script).toMatch(/Usage: /)
      expect(status, script).toBe(1)
    }
  } finally {
    // The link, and nothing it leads to.
    unlinkSync(link)
  }
}, 30_000)

it('says why a program failed, where the program has not', () => {
  const ran = (script: string, options: object = {}): unknown => {
    try {
      return execFileSync(process.execPath, ['-e', script], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], ...options })
    } catch (e) {
      return e
    }
  }
  const ended = failed(ran("console.log('DOES NOT VERIFY'); process.exit(3)"))
  expect(ended).toBeInstanceOf(Refusal)
  expect(ended.message).toMatch(/DOES NOT VERIFY\n.*\(3\)/)
  for (const e of [ran("console.log('x'.repeat(99))", { maxBuffer: 9 }), ran('', { cwd: join(dir, 'nowhere') })]) {
    expect(failed(e)).toBe(e)
    expect(failed(e)).not.toBeInstanceOf(Refusal)
  }
})

it('leaves signing to Android’s own tool, with no password or key in the repository', () => {
  const gradle = text('caregiver/android/app/build.gradle')
  expect(gradle).not.toMatch(/signingConfig|storePassword|keyPassword/)
  expect(gradle).toMatch(/versionCode\(\(findProperty\('kinvueBuild'\) \?: '1'\) as int\)/)
  for (const script of ['release', 'signing', 'trial']) {
    expect(text(`caregiver/scripts/${script}.ts`)).not.toMatch(/--ks-pass|--key-pass/)
  }
  const tracked = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' }).split('\n')
  expect(tracked.filter((f) => /\.(jks|keystore|p12|pfx|apk|aab)$/.test(f))).toEqual([])
  const ignored = text('caregiver/android/.gitignore').split('\n')
  expect(ignored).toEqual(expect.arrayContaining(['*.jks', '*.keystore', '*.p12', '*.apk']))
  // One cut short leaves an app that nobody has said is signed by the right key: ignored too.
  expect(text('caregiver/scripts/signing.ts')).toContain("'.signing.apk'")
  expect(text('caregiver/android/updates.sh')).toContain(`-alias ${ALIAS} `)
})

/**
 * `RELEASING.md` is followed by somebody who may do it once a year, and its first steps cannot be
 * taken back. Its commands and links are held to the code, by value and not by sentence.
 */
describe('the guide to releasing it', () => {
  const guide = text('caregiver/RELEASING.md')
  const anchorsOf = (page: string): string[] =>
    [...page.replace(/^ *```.*?^ *```$/gms, '').matchAll(/^#{1,6} (.+)$/gm)].map(([, title]) =>
      title!.toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, '').replaceAll(' ', '-'),
    )

  it('makes and uses one key, by the name the release looks for, outside the repository', () => {
    const keys = [...guide.matchAll(/"(\$HOME\\[^"]+\.p12)"/g)].map(([, path]) => path)
    expect(keys.length).toBeGreaterThan(2)
    expect(new Set(keys).size).toBe(1)
    expect(text('README.md')).toContain(`npm run release -w caregiver -- "${keys[0]!}"`)
    expect([...guide.matchAll(/-alias (\S+)/g)].map(([, alias]) => alias)).toEqual([ALIAS, ALIAS])
  })

  it('has it last longer than anyone will use the app', () => {
    expect(Number(/-validity (\d+)/.exec(guide)?.[1]) / 365).toBeGreaterThanOrEqual(25)
  })

  it('names the app, the files and the commands there are', () => {
    const gradle = text('caregiver/android/app/build.gradle')
    expect(guide).toContain(`\`${/applicationId '([^']+)'/.exec(gradle)![1]!}\``)
    const script = text('caregiver/scripts/release.ts')
    expect(guide).toContain('caregiver\\android\\release\\kinvue-<number>.apk')
    expect(script).toContain('release/kinvue-${String(number)}.apk')
    expect(guide).toContain('`caregiver/android/signer.txt`')
    expect(script).toContain("'caregiver/android/signer.txt'")
    const scripts = (JSON.parse(text('caregiver/package.json')) as { scripts: Record<string, string> }).scripts
    expect(scripts.release).toBe('node scripts/release.ts')
    // Every way it is typed is one that the script takes.
    const typed = [...guide.matchAll(/^npm run release -w caregiver -- (.+?)\r?$/gm)].map(([, args]) => args!.replaceAll('"', '').split(' '))
    expect(typed.map((args) => askedOf(args).first)).toEqual([true, false])
    // The reasons Android gives, which the emulator's run has it give.
    const reasons = [...new Set([...guide.matchAll(/INSTALL_\w+/g)].map(([reason]) => reason))]
    expect(reasons).toHaveLength(2)
    for (const reason of reasons) expect(text('caregiver/android/updates.sh')).toContain(reason)
  })

  it('links to headings there are', () => {
    const links = [...guide.matchAll(/\]\((?!https:)([^)#]*)#([^)]+)\)/g)]
    expect(links.length).toBeGreaterThan(4)
    for (const [link, file, anchor] of links) {
      expect(anchorsOf(file === '' ? guide : text(join('caregiver', file!))), link).toContain(anchor)
    }
  })
})
