import { realpathSync } from 'node:fs'
import { link, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { uptime } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { type Readable, Writable } from 'node:stream'
import { BlockList, isIP } from 'node:net'
import type { AddressInfo } from 'node:net'
import { pathToFileURL } from 'node:url'
import { ENROL_TOKEN_TTL_MS } from '@kinvue/core/sync/protocol'
import {
  BACKUP_DIR_WANTED,
  backupConfigFrom,
  BackupError,
  dated,
  makeBackup,
  makeBackupKey,
  MARKER,
  openBackup,
  type RestoreChoices,
  writeRestored,
} from './backup'
import { createRelayServer, plainAddress } from './server'
import { keepToOwnUser } from '@kinvue/core/session/replace'
import { createRelayStore, DeviceEnrolledError, RELAY_FILE_MODE } from './store'
import { relayStatus } from './status'
import { backedUpAt, noteBackup } from './troubles'

/**
 * Running the household's relay (KV-39): `npm run relay`, configured from the
 * environment, and nothing more to it than that.
 *
 * - **Plain HTTP on loopback only.** Anywhere else it needs a certificate, or it refuses
 *   to start: a relay reachable from the internet without TLS would show every request's
 *   metadata to the network between, and nothing about it would look wrong. On loopback, a
 *   reverse proxy in front of it — the household's choice, set up as #46 says — terminates
 *   TLS instead.
 * - **The check-in device's token is printed at start**, while no device is enrolled. Not a
 *   separate command: the store assumes one process owns its file, so a second one writing
 *   a token while the relay ran would have it overwritten by the relay's next change. A
 *   token lasts `ENROL_TOKEN_TTL_MS`; restarting prints another.
 * - **One relay per file.** A lock beside the file says which process holds it, so a
 *   second relay started on the same file refuses rather than overwriting the first's.
 * - **Its files are its own user's** (KV-226): the data file, its temporary file, its lock
 *   and the token are `0o600`, and a data file from before is brought to that at start.
 *   POSIX only: on Windows a mode does not say who may read a file.
 * - **Its log is one JSON line a request** on standard output — method, route, status,
 *   time; never a key, a body or an address (`relay/server.ts`).
 * - **Backups are commands of their own** (KV-359, `backup.ts`): `backup` beside a running
 *   relay, whose file it only reads and beside which it notes when (KV-361), and `restore` never
 *   beside one, since it takes the lock.
 * - **`status` is one too** (KV-361, `status.ts`): it looks at the relay from beside it. What is
 *   wrong is also told to the check-in device (`troubles.ts`), where the household will see it.
 * - **Its own failures are told on standard error** (KV-225), under the same rule: a
 *   request it could not carry out, and a retention run that failed. A pipe closed behind
 *   either stream does not stop it (`writerTo`).
 */

/**
 * What a relay started before KV-226 may have left readable by every user here, dealt
 * with at start rather than at the next write, which on a quiet relay could be days:
 * the data file made its own user's, and a temporary file a crash left removed. The lock
 * is held, so nothing is writing either. The same policy as the desktop app's history
 * and key (`keepToOwnUser`, review of #258); what could not be done is said, and the
 * relay starts anyway (review of #256).
 */
async function private_(dataFile: string, out: Output): Promise<void> {
  const said = await keepToOwnUser(dataFile)
  if (said !== null) out.tell(said)
}

/** Where the relay keeps its file, and where it listens. */
export interface RelayConfig {
  dataFile: string
  host: string
  /**
   * From the environment, 1 to 65535 (`configFrom`). 0, which the system turns into a free
   * port, is for tests building a config directly (review of #219).
   */
  port: number
  tls: { certFile: string; keyFile: string } | null
  /** The reverse proxy's address, whose forwarded addresses are counted (KV-268), or null. */
  trustedProxy: string | null
}

export const DEFAULT_HOST = '127.0.0.1'
export const DEFAULT_PORT = 8787

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost'])

/**
 * Every address that is this machine, however it is written (review of #271): compared as
 * `isFrom` compares the proxy, so a proxy address it would match is never refused here.
 */
const THIS_MACHINE = new BlockList()
THIS_MACHINE.addSubnet('127.0.0.0', 8, 'ipv4')
THIS_MACHINE.addAddress('::1', 'ipv6')

/** Whether `host` is this machine only. */
const isLoopback = (host: string): boolean =>
  LOOPBACK.has(host) || (isIP(host) === 4 && host.startsWith('127.'))

/**
 * The relay's configuration from `env`, or what is wrong with it, said so a household can
 * fix it:
 *
 * - `KINVUE_RELAY_DATA`: the file it keeps. Required: where a household's relay keeps its
 *   state is a choice it makes, not a default it finds later.
 * - `KINVUE_RELAY_HOST`, `KINVUE_RELAY_PORT`: where it listens; 127.0.0.1:8787 unless set.
 * - `KINVUE_RELAY_TLS_CERT`, `KINVUE_RELAY_TLS_KEY`: its certificate and key, PEM files.
 *   Both or neither; required off loopback.
 * - `KINVUE_RELAY_TRUSTED_PROXY`: the reverse proxy's IP address, as the relay sees its
 *   connections arrive (KV-268). Unset, failures at the open routes are counted by the
 *   connection's address, the proxy's, and so one limit for everyone behind it. Set, a
 *   request from that address is counted by the one it forwards. An address, never a
 *   name: a name would be looked up, and could come to mean another machine.
 */
export function configFrom(env: Record<string, string | undefined>): RelayConfig | string {
  // Set but empty is refused, never read as unset or as zero (review of #219): it is how a
  // variable usually ends up empty, in an EnvironmentFile or a compose block, and read as
  // unset or 0 it would start a relay somewhere nobody meant.
  const named = [
    'KINVUE_RELAY_DATA',
    'KINVUE_RELAY_HOST',
    'KINVUE_RELAY_PORT',
    'KINVUE_RELAY_TLS_CERT',
    'KINVUE_RELAY_TLS_KEY',
    'KINVUE_RELAY_TRUSTED_PROXY',
  ]
  const empty = named.find((name) => env[name] === '')
  if (empty !== undefined) return `${empty} is set but empty. Give it a value, or unset it.`
  const dataFile = env.KINVUE_RELAY_DATA
  if (dataFile === undefined) {
    return (
      'Set KINVUE_RELAY_DATA to the file the relay keeps, for example ' +
      '/var/lib/kinvue/relay.json.'
    )
  }
  // Absolute only (reviews of #219): `npm run relay` runs in relay/ and `node
  // relay/dist/main.js` wherever it was typed, so one relative path would name two files —
  // and a relay finding the other one empty would print a fresh token beside the real keys.
  if (!isAbsolute(dataFile)) {
    return (
      `KINVUE_RELAY_DATA is ${dataFile}, a relative path, which names a different file ` +
      'depending on where the relay is started. Give it as an absolute path, for example ' +
      '/var/lib/kinvue/relay.json.'
    )
  }
  const host = env.KINVUE_RELAY_HOST ?? DEFAULT_HOST
  const portText = env.KINVUE_RELAY_PORT ?? String(DEFAULT_PORT)
  // Digits only, 1 to 65535: `Number` would read 0x1f90 as 8080 and 1e3 as 1000, and 0 as
  // a port the system picks, different every start (review of #219).
  const port = /^\d{1,5}$/.test(portText) ? Number(portText) : NaN
  if (!(port >= 1 && port <= 65535)) {
    return `KINVUE_RELAY_PORT is ${portText}, not a port from 1 to 65535.`
  }
  const certFile = env.KINVUE_RELAY_TLS_CERT
  const keyFile = env.KINVUE_RELAY_TLS_KEY
  if ((certFile === undefined) !== (keyFile === undefined)) {
    return 'Set both KINVUE_RELAY_TLS_CERT and KINVUE_RELAY_TLS_KEY, or neither.'
  }
  const tls = certFile !== undefined && keyFile !== undefined ? { certFile, keyFile } : null
  if (tls === null && !isLoopback(host)) {
    return (
      `KINVUE_RELAY_HOST is ${host}, which is not this machine only, and there is no ` +
      'certificate. Set KINVUE_RELAY_TLS_CERT and KINVUE_RELAY_TLS_KEY, or listen on ' +
      '127.0.0.1 behind a reverse proxy that serves HTTPS.'
    )
  }
  const trustedProxy = env.KINVUE_RELAY_TRUSTED_PROXY ?? null
  if (trustedProxy !== null) {
    const plain = plainAddress(trustedProxy)
    if (isIP(plain) === 0) {
      return (
        `KINVUE_RELAY_TRUSTED_PROXY is ${trustedProxy}, not an IP address. Give the address ` +
        "the proxy's connections come from, for example 127.0.0.1."
      )
    }
    // Listening on this machine only, nothing else can connect: a proxy named elsewhere
    // would never match, and the setting would quietly do nothing.
    if (isLoopback(host) && !THIS_MACHINE.check(plain, isIP(plain) === 6 ? 'ipv6' : 'ipv4')) {
      return (
        `KINVUE_RELAY_TRUSTED_PROXY is ${trustedProxy}, but the relay listens on ${host}, ` +
        'which only this machine can reach, so no connection can come from it. Give the ' +
        "address the proxy connects from here, for example 127.0.0.1, or unset it."
      )
    }
  }
  return { dataFile, host, port, tls, trustedProxy }
}

/** Another relay holds this file, or might. */
export class RelayLockedError extends Error {}

/** What a lock says about who holds it. */
export interface Holder {
  pid: number
  /** When the machine the holder ran on last booted, in milliseconds. */
  bootedAt: number
}

/** How far two readings of one boot's time may differ: `uptime` is whole seconds. */
const BOOT_SLACK_MS = 60 * 1000

/** When this machine booted, by `now`. */
export const bootedAt = (now: number): number => now - uptime() * 1000

const holderIn = (text: string | null): Holder | null => {
  try {
    const held = JSON.parse(text ?? '') as Partial<Holder>
    const { pid, bootedAt: at } = held
    return Number.isInteger(pid) && (pid as number) > 0 && Number.isFinite(at)
      ? { pid: pid as number, bootedAt: at as number }
      : null
  } catch {
    return null
  }
}

/**
 * Whether `held` holds nothing any longer: written before this machine last booted — a
 * power cut, a reboot — whatever its pid now names, since a pid means something only
 * within one boot; or by a process no longer running (reviews of #219).
 */
const stale = (held: Holder, now: number): boolean =>
  Math.abs(held.bootedAt - bootedAt(now)) > BOOT_SLACK_MS || !running(held.pid)

/**
 * Takes the lock beside `dataFile` for this process, or refuses (reviews of #219).
 *
 * - **It exists only once it names its holder.** The holder is written to a file of its
 *   own and linked into place, and `link` fails if the lock is there: there is no moment
 *   when the lock is there and empty, for a second relay to read as nobody's.
 * - **A lock that does not say who holds it is held**, never stale: refused, with what to
 *   do. Guessing it was nobody's is how two relays come to share a file.
 * - **A stale lock is taken over**, by moving it aside under a name of this process's own
 *   and checking that what moved is what was judged stale; anything else is put back.
 *
 * Returns what lets go of it, which removes the lock only while it still names this relay.
 */
async function lock(dataFile: string, now: () => number): Promise<() => Promise<void>> {
  const path = `${dataFile}.lock`
  const mine = JSON.stringify({ pid: process.pid, bootedAt: bootedAt(now()) } satisfies Holder)
  const ours = `${path}.${process.pid}`
  const aside = `${path}.stale.${process.pid}`
  const ifUnheld = `If no relay is running on ${dataFile}, delete ${path} and start again.`
  // Linked into place, so the lock is this file, mode and all: its own user's (KV-226).
  // Removed first, since a mode is set only on a file being made, and one left by a relay
  // killed before KV-226 under a process id since reused would keep its own (review of #256).
  await rm(ours, { force: true })
  await writeFile(ours, mine, { encoding: 'utf8', mode: RELAY_FILE_MODE })
  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await link(ours, path)
        return async () => {
          if ((await readFile(path, 'utf8').catch(() => null)) === mine) await rm(path)
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
      }
      const text = await readFile(path, 'utf8').catch(() => null)
      const held = holderIn(text)
      if (held === null) {
        throw new RelayLockedError(`${path} does not say which relay holds it. ${ifUnheld}`)
      }
      if (!stale(held, now())) {
        throw new RelayLockedError(
          `Another relay (process ${held.pid}) holds ${path}; two relays on one file would ` +
            `overwrite each other. ${ifUnheld}`,
        )
      }
      await rename(path, aside).catch(() => undefined)
      const moved = await readFile(aside, 'utf8').catch(() => null)
      if (moved !== null && moved !== text) {
        // Someone else's fresh lock, taken in between: theirs, so it goes back.
        await link(aside, path).catch(() => undefined)
        await rm(aside, { force: true })
        throw new RelayLockedError(`Another relay took ${path} as this one started. ${ifUnheld}`)
      }
      await rm(aside, { force: true })
    }
    throw new RelayLockedError(`Could not take ${path}. ${ifUnheld}`)
  } finally {
    await rm(ours, { force: true })
  }
}

/**
 * Whether a relay holds `dataFile` now, for `status`, which takes no lock; or why that cannot be
 * told. As `lock` has it, one that does not say who holds it is not nobody's (review of #362).
 */
async function isHeld(dataFile: string, now: number): Promise<boolean | string> {
  const path = `${dataFile}.lock`
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (err) {
    const { code, message } = err as NodeJS.ErrnoException
    return code === 'ENOENT' ? false : `${path} cannot be read, ${message}.`
  }
  const held = holderIn(text)
  return held === null ? `${path} does not say which relay holds it.` : !stale(held, now)
}

const running = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    // EPERM: it runs, as someone else.
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export interface Running {
  /**
   * Where this machine reaches it. For a host that is one address, also where the device
   * and viewers would; for a wildcard (`0.0.0.0`, `::`), loopback, since the wildcard
   * itself is not an address anything can reach (reviews of #219).
   */
  url: string
  /** A new one-time token for the check-in device, as at start; voids any earlier one. */
  issueToken: () => Promise<void>
  /** Stops listening, finishes what is in flight, and lets go of the file. */
  close: () => Promise<void>
}

/**
 * Lines written to `stream`, in a way that cannot stop the relay (review of #253).
 *
 * A pipe closed behind standard output or standard error does not make `write` throw. The
 * stream emits `'error'` on a later turn, and an `'error'` nobody listens for is an
 * uncaught exception: the relay would end because its log's reader went away — and since
 * KV-225 standard error is written at the very moment the relay is already failing. So
 * the stream gets a listener that does nothing, and the write its own guard for the
 * failures that do throw. A line that cannot be written is the one thing lost.
 */
export function writerTo(stream: {
  write: (text: string) => unknown
  on: (event: 'error', listener: (err: Error) => void) => unknown
}): (line: string) => void {
  stream.on('error', () => undefined)
  return (line) => {
    try {
      stream.write(`${line}${String.fromCharCode(10)}`)
    } catch {
      // Dropped.
    }
  }
}

/** Where the relay's lines go. */
export interface Output {
  /** One JSON line a request: method, route, status, time. Standard output, in `main`. */
  log: (line: string) => void
  /** What a person running it should know. Standard error, in `main`. */
  tell: (line: string) => void
  /**
   * Whether the token itself may be shown, beside the file it is written to: only when a
   * person is at a terminal, never into a log (reviews of #219).
   */
  showToken: boolean
}

const WILDCARDS = new Set(['0.0.0.0', '::'])

/** Where this machine reaches a relay listening on `host` (`Running.url`). */
function urlOf(host: string, port: number, https: boolean): string {
  const reachable = WILDCARDS.has(host) ? '127.0.0.1' : host
  return `${https ? 'https' : 'http'}://${isIP(reachable) === 6 ? `[${reachable}]` : reachable}:${port}`
}

/** How long `close` waits for requests in flight before cutting them off. */
export const CLOSE_GRACE_MS = 10 * 1000

/**
 * Starts the relay: takes the file's lock, reads the file (a file it cannot read stops it
 * here, before anything else), listens, and only then — the relay known to be running —
 * gives the check-in device its token if none is enrolled (reviews of #219).
 *
 * **The token is written to a file beside the data file**, `<data>.token`, readable by the
 * relay's own user only, and the path is what is said. A token said on standard output or
 * error would land in the journal or a log file, kept long after it was used, and readable
 * by whoever reads logs. Shown as well only to a person at a terminal (`showToken`).
 */
export async function startRelay(
  config: RelayConfig,
  out: Output,
  now: () => number = Date.now,
): Promise<Running> {
  const unlock = await lock(config.dataFile, now)
  try {
    await private_(config.dataFile, out)
    const store = createRelayStore(config.dataFile)
    // Read now, so a file it cannot read stops it before it listens.
    await store.roleOf('')
    const tls =
      config.tls === null
        ? undefined
        : {
            cert: await readFile(config.tls.certFile),
            key: await readFile(config.tls.keyFile),
          }
    const server = createRelayServer({
      store,
      now,
      tls,
      ...(config.trustedProxy === null ? {} : { trustedProxy: config.trustedProxy }),
      log: (entry) => out.log(JSON.stringify(entry)),
      // A request the relay failed, and a retention run that did (KV-225).
      tell: out.tell,
      backedUpAt: () => backedUpAt(config.dataFile),
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(config.port, config.host, () => {
        server.off('error', reject)
        resolve()
      })
    })
    // Kept for the relay's life (reviews of #219): an accept that fails — out of file
    // descriptors, say — is said, and the relay goes on listening, rather than an
    // unhandled 'error' ending it with its lock behind.
    server.on('error', (err) => out.tell(`The relay could not take a connection: ${err.message}`))

    const { port } = server.address() as AddressInfo
    const url = urlOf(config.host, port, tls !== undefined)
    out.tell(
      WILDCARDS.has(config.host)
        ? `The relay is listening on every address, port ${port} (from this machine, ${url}).`
        : `The relay is listening at ${url}.`,
    )

    const tokenFile = `${config.dataFile}.token`
    const issueToken = async (): Promise<void> => {
      try {
        const token = await store.issueToken(now())
        await rm(tokenFile, { force: true })
        await writeFile(tokenFile, `${token}\n`, { encoding: 'utf8', mode: 0o600 })
        const minutes = ENROL_TOKEN_TTL_MS / 60_000
        out.tell(
          `No check-in device is enrolled. Its one-time token, for the next ${minutes} ` +
            `minutes, is in ${tokenFile}, readable by this user only.`,
        )
        if (out.showToken) out.tell(`  ${token}`)
      } catch (err) {
        if (!(err instanceof DeviceEnrolledError)) throw err
        await rm(tokenFile, { force: true })
        out.tell('A check-in device is enrolled.')
      }
    }
    await issueToken()

    return {
      url,
      issueToken,
      close: async () => {
        const closed = new Promise<Error | undefined>((resolve) => server.close(resolve))
        // Requests still in flight after the grace are cut off, so a stop always ends.
        const grace = setTimeout(() => server.closeAllConnections(), CLOSE_GRACE_MS)
        grace.unref()
        const err = await closed
        clearTimeout(grace)
        await unlock()
        if (err !== undefined) throw err
      },
    }
  } catch (err) {
    await unlock()
    throw err
  }
}

const USAGE = `Usage: node main.js start
         Runs the relay. In a checkout: npm run relay
       node main.js backup-key [--from-restore-key]
         Makes the key backups are encrypted with, and prints the half to keep elsewhere, once.
         --from-restore-key asks for one there is, on a server that replaces another.
       node main.js backup
         Backs the relay's file up, running or not, and removes old backups.
       node main.js status
         Says whether the relay is running and answers, can write its file, and is backed up.
         Exits with 1 if anything is wrong. Run it with what the relay is started with set.
       node main.js restore [--check] [--not-newest]
                            [--card-was-called-off | --card-still-in-use] [file]
         Restores the newest backup, or the one named, and asks for the restore key.
         --check opens it and says what it is, and restores nothing.
         --not-newest restores one that may not be the newest.
`

/** `restore`'s options from what was typed, or null when they are not ones it has. */
export function restoreChoicesFrom(args: string[]): RestoreChoices | null {
  // One dash too: `-check` is a slip for an option, and not a file (review of #360).
  const files = args.filter((arg) => !arg.startsWith('-'))
  const options = new Set(args.filter((arg) => arg.startsWith('-')))
  const has = (option: string): boolean => options.delete(option)
  const check = has('--check')
  const notNewest = has('--not-newest')
  const calledOff = has('--card-was-called-off')
  const inUse = has('--card-still-in-use')
  if (options.size > 0 || files.length > 1 || (calledOff && inUse)) return null
  return {
    file: files[0] ?? null,
    check,
    notNewest,
    card: calledOff ? 'called-off' : inUse ? 'in-use' : null,
  }
}

/** Where a command that ends says things, and is given the restore key. */
export interface Console {
  /** Standard output: what was asked for, and nothing else. */
  print: (line: string) => void
  /** Standard error: what a person running it should know. */
  tell: (line: string) => void
  /** The restore key, typed or piped in: never an argument, which every user here can list. */
  askKey: () => Promise<string>
}

/** `status`, `backup-key`, `backup` or `restore`, with its exit code. Throws what it could not do, in words. */
export async function runCommand(
  [command, ...args]: string[],
  env: Record<string, string | undefined>,
  { print, tell, askKey }: Console,
  now: () => number = Date.now,
): Promise<number> {
  const choices = command === 'restore' ? restoreChoicesFrom(args) : null
  const fromKept = command === 'backup-key' && args.length === 1 && args[0] === '--from-restore-key'
  const known =
    command === 'restore' ? choices !== null : ['status', 'backup', 'backup-key'].includes(command ?? '')
  if (!known || (choices === null && args.length > 0 && !fromKept)) {
    tell(USAGE.trimEnd())
    return 2
  }
  const wrong = (problem: string): number => {
    tell(problem)
    return 1
  }
  if (command === 'status') {
    const config = configFrom(env)
    if (typeof config === 'string') return wrong(config)
    const { dataFile, host, port, tls } = config
    const looked = await relayStatus(dataFile, await isHeld(dataFile, now()), urlOf(host, port, tls !== null), now())
    for (const { ok, line } of looked) print(`${ok ? 'ok     ' : 'WRONG  '}${line}`)
    return looked.every(({ ok }) => ok) ? 0 : 1
  }
  if (choices === null) {
    const backups = backupConfigFrom(env)
    if (typeof backups === 'string') return wrong(backups)
    if (command === 'backup-key') {
      const { restoreKey, sameDisk } = await makeBackupKey(backups, fromKept ? askKey : null)
      if (restoreKey !== null) {
        print(restoreKey)
        tell(
          'This is the restore key, and this is the only time it is shown. Keep it somewhere other ' +
            'than this server, such as a password manager or on paper: without it no backup opens.',
        )
      }
      tell(`This server's half is in ${backups.keyFile}, and cannot open a backup.`)
      if (sameDisk) {
        const marker = join(backups.dir, MARKER)
        tell(
          `Backups in ${backups.dir} go on the same disk as that file, and are lost with it unless ` +
            'they are copied elsewhere. If that folder is meant to be on another disk, the disk is ' +
            `not mounted: delete ${marker}, mount it, and make an empty file of that name there.`,
        )
      }
      return 0
    }
    const config = configFrom(env)
    if (typeof config === 'string') return wrong(config)
    const at = now()
    const { path, removed, ahead } = await makeBackup(config.dataFile, backups, at)
    print(path)
    let noted = true
    try {
      await noteBackup(config.dataFile, at)
    } catch (err) {
      noted = false
      tell(
        "The backup was made, but that it was could not be kept beside the relay's file, so the " +
          `check-in computer will be told that backups stopped: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    if (removed > 0) tell(`Removed ${String(removed)} older than a week.`)
    if (ahead === null) return noted ? 0 : 1
    // An error, so that whatever hears of the timer's failures hears of this: `restore` would stop.
    return wrong(
      `The backup was made, but ${ahead.path} is dated later than it, ${dated(ahead.madeAt)}. Check ` +
        "this machine's clock. If it is right, move that one away: `restore` stops while it is there.",
    )
  }
  // The folder alone, and not needed where a backup is named: the server these were set on may
  // be gone, with everything but a copy of its backups.
  const dir = env.KINVUE_RELAY_BACKUP_DIR ?? null
  if (dir !== null && !isAbsolute(dir)) return wrong(BACKUP_DIR_WANTED)
  if (choices.check) {
    await openBackup(null, dir, choices, askKey, tell, now())
    tell('It opens, and a relay can start on it. Nothing was restored.')
    return 0
  }
  const config = configFrom(env)
  if (typeof config === 'string') return wrong(config)
  // A new server has no folder yet, and the lock goes in it. With none, no relay is running on that
  // file, and none is made until there is something to put there (review of #360): a restore
  // refused, or a path mistyped, leaves nothing behind.
  const folder = dirname(config.dataFile)
  const holding = (): Promise<() => Promise<void>> => lock(config.dataFile, now)
  let unlock = (await stat(folder).catch(() => null)) === null ? null : await holding()
  try {
    const opened = await openBackup(config.dataFile, dir, choices, askKey, tell, now())
    if (unlock === null) {
      await mkdir(folder, { recursive: true })
      unlock = await holding()
    }
    await writeRestored(config.dataFile, opened, tell)
  } finally {
    await unlock?.()
  }
  return 0
}

/**
 * One line from `input`. At a terminal it is asked for, by `say`, and not shown as it is typed.
 * Ctrl+C there throws: left to itself, `readline` only stops reading, and the program then ends
 * as if it had restored something, with its lock left behind (review of #360).
 */
export function keyFrom(input: Readable, terminal: boolean, say: (text: string) => void): Promise<string> {
  if (terminal) say('Restore key (not shown as you type): ')
  const nowhere = new Writable({ write: (_chunk, _encoding, done) => done() })
  const lines = createInterface({ input, output: nowhere, terminal })
  return new Promise((resolve, reject) => {
    lines.once('SIGINT', () => {
      reject(new BackupError('Stopped. Nothing was restored.'))
      lines.close()
    })
    lines.once('line', (line) => {
      resolve(line)
      lines.close()
    })
    // Ended with nothing typed: no key, which is then said.
    lines.once('close', () => {
      if (terminal) say('\n')
      resolve('')
    })
  })
}

/** `node main.js start`: the relay, until it is stopped. Any other command, until it is done. */
async function main(): Promise<void> {
  const args = process.argv.slice(2)
  if (args[0] !== 'start') {
    process.exitCode = await runCommand(args, process.env, {
      print: writerTo(process.stdout),
      tell: writerTo(process.stderr),
      askKey: () => keyFrom(process.stdin, process.stdin.isTTY === true, (text) => process.stderr.write(text)),
    })
    return
  }
  const config = configFrom(process.env)
  if (typeof config === 'string') {
    process.stderr.write(`${config}\n`)
    process.exitCode = 1
    return
  }
  const relay = await startRelay(config, {
    log: writerTo(process.stdout),
    tell: writerTo(process.stderr),
    showToken: process.stderr.isTTY === true,
  })
  // Stopped once, however many signals arrive while it drains (reviews of #219); a close
  // that fails is said and exits non-zero. No `process.exit`: once the server is closed
  // nothing keeps the process, and the last log lines are not cut off in a pipe.
  let stopping = false
  const stop = (): void => {
    if (stopping) return
    stopping = true
    relay.close().then(
      () => undefined,
      (err: unknown) => {
        process.stderr.write(`The relay did not stop cleanly: ${String(err)}\n`)
        process.exitCode = 1
      },
    )
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  // A token on demand, from the running relay, which stays the only writer of its file
  // (review of #219). SIGUSR2, since Node keeps SIGUSR1 for its debugger; Windows has none.
  if (process.platform !== 'win32') {
    process.on('SIGUSR2', () => {
      relay.issueToken().catch((err: unknown) => {
        process.stderr.write(`No token was issued: ${String(err)}\n`)
      })
    })
  }
}

// Run only as the program, not when a test imports this file. Its real path, since that is what
// `import.meta.url` has: through a linked folder nothing would run, and exit 0 (KV-369).
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch((err: unknown) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
    process.exitCode = 1
  })
}
