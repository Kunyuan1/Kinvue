import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ALIAS, askedOf, isFirst, keyAt, newestOf, numberOf, Refusal, sdkIn, signerIn } from '../scripts/release'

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
  it('is a key, and in CI a number and a file as well', () => {
    expect(askedOf(['my key.p12'])).toEqual({ key: 'my key.p12', trial: null })
    expect(askedOf(['--trial', '3', 'k.p12', 'out.apk'])).toEqual({ key: 'k.p12', trial: { build: 3, to: 'out.apk' } })
    for (const args of [[], ['--help'], ['a', 'b'], ['--trial'], ['--trial', '3', 'k.p12'], ['--trial', '0', 'k', 'o'], ['--trial', '1.5', 'k', 'o'], ['--trial', '3', 'k', 'o', 'more']]) {
      expect(() => askedOf(args), args.join(' ')).toThrow(Refusal)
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
  }, 30_000)
})

describe('who signed it', () => {
  const [ours, another] = ['a'.repeat(64), 'b'.repeat(64)]
  const printed = (...digests: string[]): string =>
    digests.map((d, i) => `Signer #${String(i + 1)} certificate DN: CN=Kinvue\nSigner #${String(i + 1)} certificate SHA-256 digest: ${d}\nSigner #${String(i + 1)} certificate SHA-1 digest: ${'c'.repeat(40)}\nSigner #${String(i + 1)} public key SHA-256 digest: ${'d'.repeat(64)}`).join('\n')

  it('is read from what Android’s own tool says, or not at all', () => {
    expect(signerIn(printed(ours))).toBe(ours)
    // Said once for each way the app is signed, by some versions of it.
    expect(signerIn(printed(ours, ours))).toBe(ours)
    expect(() => signerIn(printed(ours, another))).toThrow(/cannot tell/)
    expect(() => signerIn('Verified')).toThrow(/cannot tell/)
  })

  it('is the key that signed the ones before, or there is no app to hand to anyone', () => {
    expect(isFirst(ours, null)).toBe(true)
    expect(isFirst(ours, `${ours}\r\n`)).toBe(false)
    expect(() => isFirst(another, `${ours}\n`)).toThrow(/not the key that signed the releases before/)
    // Emptied is not "none yet": the next key along would be taken for the first.
    expect(() => isFirst(another, '')).toThrow(Refusal)
  })
})

it('finds the newest build tools, where Android Studio put them', () => {
  expect(newestOf(['36.9.0', '36.10.0', '37.0.0-rc1', '9.0.0', '.DS_Store'])).toBe('36.10.0')
  expect(newestOf([])).toBeUndefined()
  expect(sdkIn('# made by Android Studio\r\nsdk.dir=C\\:\\\\Users\\\\a b\\\\Sdk\r\n')).toBe('C:\\Users\\a b\\Sdk')
  expect(sdkIn('sdk.dir=/home/a/Sdk\n')).toBe('/home/a/Sdk')
})

it('leaves signing to Android’s own tool, with no password or key in the repository', () => {
  const gradle = text('caregiver/android/app/build.gradle')
  expect(gradle).not.toMatch(/signingConfig|storePassword|keyPassword/)
  expect(gradle).toMatch(/versionCode\(\(findProperty\('kinvueBuild'\) \?: '1'\) as int\)/)
  expect(text('caregiver/scripts/release.ts')).not.toMatch(/--ks-pass|--key-pass/)
  const tracked = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' }).split('\n')
  expect(tracked.filter((f) => /\.(jks|keystore|p12|pfx|apk|aab)$/.test(f))).toEqual([])
  const ignored = text('caregiver/android/.gitignore').split('\n')
  expect(ignored).toEqual(expect.arrayContaining(['*.jks', '*.keystore', '*.p12', '*.apk']))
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
    expect(script).toContain('release/kinvue-${String(build)}.apk')
    expect(guide).toContain('`caregiver/android/signer.txt`')
    expect(script).toContain("join(ANDROID, 'signer.txt')")
    const scripts = (JSON.parse(text('caregiver/package.json')) as { scripts: Record<string, string> }).scripts
    expect(scripts.release).toBe('node scripts/release.ts')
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
