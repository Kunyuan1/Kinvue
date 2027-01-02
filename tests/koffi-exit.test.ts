import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * A process that has loaded koffi exits as it should, with its output discarded (KV-389).
 *
 * The app loads koffi as it starts, under the SDK. Up to 2.16.3 it flushed stderr as the process
 * exited, holding its lock. Windows cannot flush the null device, so koffi said so, on stderr,
 * which takes the same lock, and the process ended with 0xC0000409. Kinvue started by a script
 * that wants no output did that however it was closed, and it was taken for a fault of ours.
 *
 * Plain Node is enough to show it, and only on Windows: elsewhere the older one passes too.
 */

// As the app reaches it, wherever npm put it: the SDK from the app, and koffi from the SDK.
const sdk = createRequire(resolve(import.meta.dirname, '../app/package.json')).resolve(
  '@smartspectra/node-sdk',
)

describe('a process that has loaded koffi', () => {
  it.each(['ignore', 'pipe'] as const)('exits 0 with its output to %s', (stdio) => {
    const { status } = spawnSync(process.execPath, ['-e', 'require("koffi")'], { cwd: dirname(sdk), stdio })
    expect(status).toBe(0)
  })
})
