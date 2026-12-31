/**
 * What the SDK said of the shot during a capture, for the terminal (KV-234).
 *
 * How the advice under the self-view is chosen (`core/capture/guidance.ts`)
 * rests on how the SDK reports a problem: whether two at once arrive in turn or
 * as one, how fast, and what comes once the shot is fine. One capture on one
 * machine has been recorded this way, and is replayed in the gate's tests. This
 * is how to see another. Printed only when `KINVUE_LOG_CAPTURE` asks for it.
 *
 * It holds the SDK's names for what is wrong with the shot, when they came,
 * and the lines shown. Never a picture, and never a reading.
 */

export interface ValidationLog {
  /** The SDK reported this code. A monotonic clock, as for the guidance gate. */
  reported(name: string, atMs: number): void
  /** The person was shown this line, or null when the line was taken down. */
  shown(line: string | null, atMs: number): void
  /** The lines to print, in order. None when nothing was reported. */
  lines(): string[]
}

/** How many of a second's changes are printed in order. */
export const CHANGES_PRINTED = 20

export function createValidationLog(startedAt: number): ValidationLog {
  const reports: { name: string; at: number }[] = []
  const lines: { at: number; line: string | null }[] = []

  const inSecond = (at: number): number => Math.floor((at - startedAt) / 1000)

  return {
    reported: (name, atMs) => void reports.push({ name, at: atMs }),
    shown: (line, atMs) => void lines.push({ at: atMs, line }),
    lines() {
      if (reports.length === 0) return []

      const seconds = new Map<number, string[]>()
      for (const { name, at } of reports) {
        seconds.set(inSecond(at), [...(seconds.get(inSecond(at)) ?? []), name])
      }

      const printed: { at: number; text: string }[] = lines.map(({ at, line }) => ({
        at: at - startedAt,
        text: line === null ? 'the line was taken down' : `shown "${line}"`,
      }))

      // A second with no report is printed too: silence is one of the answers.
      for (let second = 0; second <= inSecond(reports.at(-1)!.at); second++) {
        const names = seconds.get(second) ?? []
        printed.push({ at: second * 1000, text: summary(names) })
      }

      const busiest = [...seconds].reduce((most, next) =>
        runs(next[1]).length > runs(most[1]).length ? next : most,
      )
      return [
        '[capture] what the camera reported, second by second:',
        // A second's own line first, then what was shown during it.
        ...printed
          .sort((a, b) => a.at - b.at)
          .map(({ at, text }) => `[capture] ${(at / 1000).toFixed(1).padStart(5)}s ${text}`),
        ...(runs(busiest[1]).length > 1 ? [inOrder(busiest[0], busiest[1])] : []),
      ]
    },
  }
}

/** The same name in a row, counted: `TooDark, TooDark, Ok` is two runs. */
function runs(names: readonly string[]): { name: string; count: number }[] {
  const found: { name: string; count: number }[] = []
  for (const name of names) {
    const last = found.at(-1)
    if (last?.name === name) last.count += 1
    else found.push({ name, count: 1 })
  }
  return found
}

/** One second: how often each code came, most first, and how often it changed. */
function summary(names: readonly string[]): string {
  if (names.length === 0) return 'nothing reported'
  const counts = new Map<string, number>()
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1)
  const said = [...counts].sort((a, b) => b[1] - a[1]).map(([name, count]) => `${name} ${count}`)
  const changes = runs(names).length - 1
  return said.join(', ') + (changes === 0 ? '' : `; changed ${changes} times`)
}

/** The second that changed most, in the order it came: this is what "in turn" looks like. */
function inOrder(second: number, names: readonly string[]): string {
  const all = runs(names)
  const said = all.slice(0, CHANGES_PRINTED).map(({ name, count }) => `${name} ${count}`)
  const more = all.length > CHANGES_PRINTED ? ' …' : ''
  return `[capture] second ${second} changed most, in order: ${said.join(', ')}${more}`
}
