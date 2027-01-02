import { readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { REQUESTED_METRICS } from '../main/requested-metrics'

/**
 * What Kinvue asks the SDK for (KV-385). What README says of uploads rests on no `*_STRICT`
 * metric being asked for, anywhere: `app/main/requested-metrics.ts` has why, and
 * ARCHITECTURE.md what it was read from.
 */
const require = createRequire(import.meta.url)
const sdk = dirname(require.resolve('@smartspectra/node-sdk/package.json'))
// The package's own file of constants, which loads no runtime.
const { MetricType } = require(join(sdk, 'js/constants.js')) as {
  MetricType: Record<string, number>
}

const app = join(import.meta.dirname, '..')
/** Every source file of the app, by its path from `app/`. Not the tests, nor what is built. */
const sources = ['main', 'preload', 'renderer', 'shared', 'scripts'].flatMap((folder) =>
  readdirSync(join(app, folder), { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.(c|m)?tsx?$|\.(c|m)?js$/.test(file))
    .map((file) => `${folder}/${file.replaceAll('\\', '/')}`),
)
const read = (file: string): string => readFileSync(join(app, file), 'utf8')

describe('what the SDK is asked to measure', () => {
  it('is the three readings Kinvue keeps, by the SDK’s own numbers for them', () => {
    const names = REQUESTED_METRICS.map(
      (code) => Object.entries(MetricType).find(([, c]) => c === code)?.[0],
    )
    expect(names).toEqual(['BREATHING_RATE', 'PULSE_RATE', 'HRV'])
  })

  it('is asked in one place in the whole app, so nothing else can ask for more', () => {
    // A second session, or the SDK's readiness check, which takes metrics too, has to come
    // here and say what it asks for.
    expect(sources).toContain('main/vitals.ts')
    expect(sources.filter((f) => /new\s+(\w+\.)?SmartSpectraSDK\b/.test(read(f)))).toEqual([
      'main/vitals.ts',
    ])
    expect(sources.filter((f) => /checkDeviceReadiness/.test(read(f)))).toEqual([])
    expect(sources.filter((f) => /\brequestedMetrics\b/.test(read(f)))).toEqual([
      'main/vitals.ts',
    ])
  })

  it('is that list and nothing beside it, with telemetry off', () => {
    const vitals = read('main/vitals.ts')
    expect(vitals.match(/new SmartSpectraSDK\(/g)).toHaveLength(1)
    expect(vitals).toMatch(/requestedMetrics:\s*\[\s*\.\.\.REQUESTED_METRICS,?\s*\]/)
    expect(vitals).toMatch(/enableTelemetry:\s*false\b/)
    expect(vitals).not.toMatch(/enableTelemetry:\s*(?!false\b)\S/)
  })
})
