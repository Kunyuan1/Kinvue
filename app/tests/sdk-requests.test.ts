import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * Which readings Kinvue asks the SDK for (KV-385). It spreads two lists the SDK keeps, and a
 * release can change what is in them. That matters past the readings: from 3.5.0 the runtime
 * can upload data it has drawn from the picture, for Presage to measure from. By its own
 * messages that serves the `*_STRICT` metrics, so what README says of uploads rests on none
 * of those being asked for (ARCHITECTURE.md, the SDK's traffic).
 *
 * Read from the package's own file of constants, which loads no runtime. An SDK bump that
 * changes either list fails here: read what the new one asks for, and what it sends, before
 * changing these.
 */
const require = createRequire(import.meta.url)
const sdk = dirname(require.resolve('@smartspectra/node-sdk/package.json'))
const { MetricType, breathingMetrics, cardioMetrics } = require(join(sdk, 'js/constants.js')) as {
  MetricType: Record<string, number>
  breathingMetrics: readonly number[]
  cardioMetrics: readonly number[]
}
const names = [...breathingMetrics, ...cardioMetrics].map(
  (code) => Object.entries(MetricType).find(([, c]) => c === code)?.[0],
)

describe('what the SDK is asked to measure', () => {
  it('is these six, and neither of the strict two', () => {
    expect(names).toEqual([
      'CHEST_BREATHING',
      'ABDOMEN_BREATHING',
      'BREATHING_RATE',
      'PULSE_RATE',
      'ARTERIAL_PRESSURE_TRACE',
      'HRV',
    ])
    expect(Object.keys(MetricType).filter((name) => name.endsWith('_STRICT'))).toHaveLength(2)
  })

  it('is those two lists and nothing beside them, with telemetry off, wherever a session is made', () => {
    const vitals = readFileSync(join(import.meta.dirname, '../main/vitals.ts'), 'utf8')
    expect(vitals.match(/requestedMetrics:.*/g)).toEqual([
      'requestedMetrics: [...breathingMetrics, ...cardioMetrics],',
    ])
    expect(vitals.match(/enableTelemetry:.*/g)).toEqual(['enableTelemetry: false,'])
    expect(vitals.match(/new SmartSpectraSDK\(/g)).toHaveLength(1)
  })
})
