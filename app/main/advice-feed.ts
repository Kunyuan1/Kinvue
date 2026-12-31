import {
  createGuidanceGate,
  GUIDANCE_TICK_MS,
  type CaptureGuidance,
  type GuidanceUpdate,
} from '@kinvue/core/capture/guidance'
import type { ValidationLog } from './validation-log'

/**
 * One capture's advice, from the SDK's reports to the line on screen.
 *
 * It asks the gate as time passes and not only when a report comes, so a line
 * comes down even if the camera stalls and nothing more is reported (KV-234).
 */
export interface AdviceFeed {
  offer(advice: CaptureGuidance | null): void
  /** The capture is over. Nothing is sent after this. */
  stop(): void
}

export function createAdviceFeed(options: {
  /** Puts a line on screen, or takes it down with null. */
  send: (line: string | null) => void
  /** False once the window has gone. */
  open: () => boolean
  /** Monotonic: a wall clock stepped by NTP mid-capture would mute the advice. */
  now: () => number
  log: ValidationLog | null
}): AdviceFeed {
  const { send, open, now, log } = options
  // One gate per capture, so nothing carries over from the last one.
  const gate = createGuidanceGate()

  const ask = (question: (atMs: number) => GuidanceUpdate | null): void => {
    // Checked before the gate is asked, not after: asking records a line as
    // shown, so the gate would believe it reached a screen that had gone.
    if (!open()) return
    const at = now()
    const update = question(at)
    if (update === null) return
    const line = 'show' in update ? update.show : null
    log?.shown(line, at)
    send(line)
  }

  const passing = setInterval(() => ask(gate.tick), GUIDANCE_TICK_MS)

  return {
    offer: (advice) => ask((at) => gate.offer(advice, at)),
    stop: () => clearInterval(passing),
  }
}
