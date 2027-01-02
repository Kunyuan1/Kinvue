// Type-only, so it is erased: importing the SDK loads its native runtime, and this has to be
// readable by a test on a machine without one.
import type { MetricType } from '@smartspectra/node-sdk'

/**
 * What the SDK is asked to measure: the three readings `metrics.ts` keeps, and nothing else
 * (KV-385). Named here rather than spread from the SDK's own lists, `breathingMetrics` and
 * `cardioMetrics`, for two reasons (review of #386):
 *
 * - **What is asked for decides what can be sent.** From 3.5.0 the runtime can upload data
 *   drawn from the picture, for Presage to measure from, and by its own messages does so for
 *   the `*_STRICT` metrics. A release cannot add one to this list; it could to its own.
 * - **A reading nobody uses can still fail the capture.** The SDK's cardio list also asks for
 *   the arterial pressure trace, which nothing here reads, and a key not allowed a metric that
 *   is asked for ends the whole reading (`kMetricNotAuthorized`).
 *
 * The codes are repeated rather than imported, and the type holds each to the SDK's own.
 */
const ASKED: Pick<typeof MetricType, 'BREATHING_RATE' | 'PULSE_RATE' | 'HRV'> = {
  BREATHING_RATE: 2,
  PULSE_RATE: 15,
  HRV: 17,
}

export const REQUESTED_METRICS: readonly number[] = Object.values(ASKED)
