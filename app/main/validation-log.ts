/**
 * What the SDK said of the shot during a capture, for the terminal (KV-234).
 *
 * How the advice under the self-view is chosen (`core/capture/guidance.ts`)
 * rests on how the SDK reports a problem: whether two at once arrive in turn or
 * as one, how fast, and what comes once the shot is fine. Two captures on one
 * machine have been recorded this way, and are replayed in the gate's tests. This
 * is how to see another. Printed only when `KINVUE_LOG_CAPTURE` asks for it.
 *
 * Each code is printed once it gives way to another, with how many reports it
 * had and over how long, so a recording can be replayed exactly. And as it
 * happens, not at the end: a capture that hangs is the one worth looking at.
 *
 * It holds the SDK's names for what is wrong with the shot, when they came,
 * and the lines shown. Never a picture, and never a reading.
 */
export interface ValidationLog {
  /** The SDK reported this code. A monotonic clock, as for the guidance gate. */
  reported(name: string, atMs: number): void
  /** The person was shown this line, or null when the line was taken down. */
  shown(line: string | null, atMs: number): void
  /** The capture is over: prints the code still being reported. Nothing is printed after it. */
  end(atMs: number): void
}

/** A gap this long between two reports is silence, and printed: it is one of the answers. */
export const SILENCE_MS = 500

export function createValidationLog(startedAt: number, print: (line: string) => void): ValidationLog {
  /** The code being reported, since when, and when it last was. */
  let run: { name: string; count: number; from: number; last: number } | undefined
  let onScreen: string | null = null
  let ended = false

  const seconds = (ms: number): string => (ms / 1000).toFixed(3)
  const say = (atMs: number, text: string): void => {
    if (!ended) print(`[capture] ${seconds(atMs - startedAt).padStart(7)}s ${text}`)
  }

  /** Stamped with when it was over, so the lines come out in order. */
  const finish = (atMs: number): void => {
    if (run === undefined) return
    say(atMs, `${run.name} x${run.count}, since ${seconds(run.from - startedAt)}s`)
    if (atMs - run.last >= SILENCE_MS) say(atMs, `nothing reported for ${seconds(atMs - run.last)}s`)
    run = undefined
  }

  return {
    reported(name, atMs) {
      if (run !== undefined && run.name === name && atMs - run.last < SILENCE_MS) {
        run.count += 1
        run.last = atMs
        return
      }
      finish(atMs)
      run = { name, count: 1, from: atMs, last: atMs }
    },
    shown(line, atMs) {
      // The gate sends a line again while it stands. That is not a change.
      if (line === onScreen) return
      onScreen = line
      say(atMs, line === null ? 'the line was taken down' : `shown "${line}"`)
    },
    end(atMs) {
      finish(atMs)
      ended = true
    },
  }
}
