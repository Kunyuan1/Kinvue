/**
 * Whether the packaged app's fuses are the ones `electron-builder.config.ts` asks for
 * (Electron's checklist item 19, review of #379).
 *
 *   node app/scripts/fuses.ts [the packaged binary]
 *
 * `npm run dist` ends with it, so no installer is made without it. The configuration says
 * what is wanted; an Electron or electron-builder that flipped something else, or nothing,
 * would still build, and the app would still open.
 *
 * Read from the binary itself and not with `@electron/fuses`, which is what flipped them:
 * the version electron-builder takes names eight, and Electron 45 has nine. A fuse this
 * does not know fails too, so that a new one is decided on and not inherited.
 *
 * Exits 0 when every fuse is as it should be, 1 when one is not, 2 when it could not look.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import config from '../electron-builder.config.ts'

/** What Electron puts before its fuses in the binary, so that a tool can find them. */
export const SENTINEL = 'dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX'

/** Electron's fuses in the order of its `build/fuses/fuses.json5`, which only ever grows. */
const ORDER = [
  'runAsNode',
  'enableCookieEncryption',
  'enableNodeOptionsEnvironmentVariable',
  'enableNodeCliInspectArguments',
  'enableEmbeddedAsarIntegrityValidation',
  'onlyLoadAppFromAsar',
  'loadBrowserProcessSpecificV8Snapshot',
  'grantFileProtocolExtraPrivileges',
  'wasmTrapHandlers',
] as const

/** What each fuse should be. */
export const WANTED: Record<(typeof ORDER)[number], boolean> = {
  ...config.electronFuses,
  // Left as Electron ships it: this electron-builder cannot set it. On or off, WebAssembly
  // stays inside its own memory; off only makes it check in slower code.
  wasmTrapHandlers: true,
}

/** The fuses in a packaged binary, by position: `1` on, `0` off, `r` removed by Electron. */
export function wireOf(binary: Buffer): string {
  const at = binary.indexOf(SENTINEL)
  if (at === -1) throw new Error('No fuses were found in it. Is it the packaged Electron binary?')
  if (binary.indexOf(SENTINEL, at + 1) !== -1) {
    throw new Error('It has more than one set of fuses, and this reads only one.')
  }
  const start = at + SENTINEL.length
  const [version, length] = binary.subarray(start, start + 2)
  if (version !== 1) throw new Error(`Its fuses are of version ${version}, and this reads only 1.`)
  const wire = binary.subarray(start + 2, start + 2 + (length ?? 0)).toString('latin1')
  if (wire.length === 0 || wire.length !== length) throw new Error('Its fuses are cut short.')
  return wire
}

/** What is wrong with a set of fuses, a line for each; empty when nothing is. */
export function wrongIn(wire: string): string[] {
  const wrong = ORDER.flatMap((name, i) => {
    const is = wire[i]
    const wanted = WANTED[name] ? '1' : '0'
    if (is === wanted) return []
    if (is === undefined) return [`${name}: this Electron does not have it`]
    if (is === 'r') return [`${name}: Electron has removed it`]
    return [`${name}: ${is === '1' ? 'on' : is === '0' ? 'off' : `"${is}"`}, and should be ${WANTED[name] ? 'on' : 'off'}`]
  })
  for (let i = ORDER.length; i < wire.length; i += 1) {
    wrong.push(`number ${i}: a fuse this does not know. Find it in Electron's fuses.json5, and decide it`)
  }
  return wrong
}

function main(): void {
  const binary =
    process.argv[2] ?? join(import.meta.dirname, '..', 'dist', 'win-unpacked', `${config.productName}.exe`)
  let wire: string
  try {
    wire = wireOf(readFileSync(binary))
  } catch (err) {
    console.error(`The fuses of ${binary} could not be read.`, err instanceof Error ? err.message : err)
    process.exitCode = 2
    return
  }
  const wrong = wrongIn(wire)
  if (wrong.length > 0) {
    console.error(`The packaged app's fuses are not as they should be:\n  ${wrong.join('\n  ')}`)
    process.exitCode = 1
    return
  }
  console.log(`All ${wire.length} fuses of the packaged app are as they should be.`)
}

// Not `=== true`: before 22.18 Node does not say, and this must not do nothing there (KV-369).
if (import.meta.main !== false) main()
