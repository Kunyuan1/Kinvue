import { describe, expect, it } from 'vitest'
import {
  createGuidanceGate,
  GUIDANCE_OVER_MS,
  GUIDANCE_PERSIST_MS,
  GUIDANCE_REPEAT_MS,
  GUIDANCE_TICK_MS,
  REPORT_STANDS_MS,
  SETTLING_PERSIST_MS,
  type CaptureGuidance,
  type GuidanceUpdate,
} from '@kinvue/core/capture/guidance'

/**
 * These pin what a person reads while sitting in front of the camera, so the
 * cases are the ones the real captures produced (KV-1): a burst of exposure
 * complaints while the camera settles, then the same code thirty times a
 * second, and — when someone is between two framing problems — two codes
 * alternating at that rate.
 */

const framing = (message: string): CaptureGuidance => ({ message, settlingArtefact: false })
const exposure = (message: string): CaptureGuidance => ({ message, settlingArtefact: true })

const TOO_DARK = exposure('Too dark — turn on a light or face a window.')
const SIT_BACK = framing('Sit back a little so your chest is in view.')
const CENTRE = framing('Move to the centre of the picture.')
const CLOSER = framing('Come a little closer.')
const TOO_LOW = framing('Move up, or tilt the camera down.')

/** The stream arrives at roughly 30 Hz; these walk it at that rate. */
const frames = (gate: ReturnType<typeof createGuidanceGate>, advice: CaptureGuidance | null,
  from: number, toExclusive: number): (ReturnType<typeof gate.offer>)[] => {
  const seen = []
  for (let t = from; t < toExclusive; t += 33) seen.push(gate.offer(advice, t))
  return seen
}

describe('createGuidanceGate', () => {
  it('does not pass on the exposure burst a settling camera produces', () => {
    // Six captures each emitted about a second of "too dark" while exposure
    // settled, well lit and badly lit alike. Saying it would open every
    // check-in with advice the person cannot act on.
    const gate = createGuidanceGate()
    const shown = frames(gate, TOO_DARK, 0, 1_000).filter((u) => u !== null)

    expect(shown).toEqual([])
  })

  it('does say it when the room really is too dark', () => {
    // Held well past the burst, it stops being an artefact and starts being true.
    const gate = createGuidanceGate()
    frames(gate, TOO_DARK, 0, SETTLING_PERSIST_MS)

    expect(gate.offer(TOO_DARK, SETTLING_PERSIST_MS)).toEqual({ show: TOO_DARK.message })
  })

  it('passes framing advice through without waiting on the camera', () => {
    // A face out of frame is never a warm-up artefact, and it is the most
    // actionable line in the table — waiting seconds would eat the capture.
    const gate = createGuidanceGate()
    frames(gate, SIT_BACK, 0, GUIDANCE_PERSIST_MS)

    expect(gate.offer(SIT_BACK, GUIDANCE_PERSIST_MS)).toEqual({ show: SIT_BACK.message })
  })

  it('says nothing while advice is too new to trust', () => {
    const gate = createGuidanceGate()

    expect(gate.offer(SIT_BACK, 0)).toBeNull()
    expect(gate.offer(SIT_BACK, GUIDANCE_PERSIST_MS - 1)).toBeNull()
  })

  it('does not repeat a line the person is already reading', () => {
    const gate = createGuidanceGate()
    frames(gate, SIT_BACK, 0, GUIDANCE_PERSIST_MS)
    const at = GUIDANCE_PERSIST_MS

    expect(gate.offer(SIT_BACK, at)).toEqual({ show: SIT_BACK.message })
    const more = frames(gate, SIT_BACK, at + 33, at + GUIDANCE_REPEAT_MS)
    expect(more.filter((update) => update !== null)).toEqual([])
  })

  it('says it again once it has gone stale and is still true', () => {
    const gate = createGuidanceGate()
    frames(gate, SIT_BACK, 0, GUIDANCE_PERSIST_MS)
    const at = GUIDANCE_PERSIST_MS
    gate.offer(SIT_BACK, at)
    const said = frames(gate, SIT_BACK, at + 33, at + GUIDANCE_REPEAT_MS)

    expect(said.filter((update) => update !== null)).toEqual([])
    expect(gate.offer(SIT_BACK, at + GUIDANCE_REPEAT_MS)).toEqual({ show: SIT_BACK.message })
  })

  it('clears the instruction once the person has fixed it', () => {
    // Someone told to sit back, who sits back, must not still be reading
    // "sit back" for the rest of the capture.
    const gate = createGuidanceGate()
    frames(gate, SIT_BACK, 0, GUIDANCE_PERSIST_MS)
    gate.offer(SIT_BACK, GUIDANCE_PERSIST_MS)

    const at = GUIDANCE_PERSIST_MS + 33
    expect(frames(gate, null, at, at + GUIDANCE_OVER_MS).filter((u) => u !== null)).toEqual([])
    expect(gate.offer(null, at + GUIDANCE_OVER_MS)).toEqual({ clear: true })
  })

  it('does not blink the instruction away on one good frame', () => {
    const gate = createGuidanceGate()
    frames(gate, SIT_BACK, 0, GUIDANCE_PERSIST_MS)
    gate.offer(SIT_BACK, GUIDANCE_PERSIST_MS)

    expect(gate.offer(null, GUIDANCE_PERSIST_MS + 33)).toBeNull()
  })

  it('clears nothing when nothing is on screen', () => {
    const gate = createGuidanceGate()

    expect(gate.offer(null, 0)).toBeNull()
    expect(gate.offer(null, 10_000)).toBeNull()
  })

  it('replaces one instruction with another once the new one holds', () => {
    const gate = createGuidanceGate()
    frames(gate, SIT_BACK, 0, GUIDANCE_PERSIST_MS)
    gate.offer(SIT_BACK, GUIDANCE_PERSIST_MS)

    const at = GUIDANCE_PERSIST_MS + 33
    // Never the reassurance in between: one line gives way to the other.
    expect(frames(gate, CLOSER, at, at + GUIDANCE_OVER_MS).filter((u) => u !== null)).toEqual([])
    expect(gate.offer(CLOSER, at + GUIDANCE_OVER_MS)).toEqual({ show: CLOSER.message })
  })
})

/**
 * Two problems at once (KV-234). A stream is what the SDK says at each frame,
 * `undefined` for a frame it says nothing about; `tick` runs beside it as it
 * does in main.
 */
type Said = CaptureGuidance | null | undefined

const play = (
  gate: ReturnType<typeof createGuidanceGate>,
  from: number,
  to: number,
  at: (frame: number) => Said,
): { at: number; line: string | null }[] => {
  const seen: { at: number; line: string | null }[] = []
  const add = (update: GuidanceUpdate | null, ms: number): void => {
    if (update !== null) seen.push({ at: ms, line: 'show' in update ? update.show : null })
  }
  for (let ms = from; ms < to; ms++) {
    if ((ms - from) % 33 === 0) {
      const said = at((ms - from) / 33)
      if (said !== undefined) add(gate.offer(said, ms), ms)
    }
    if (ms % GUIDANCE_TICK_MS === 0) add(gate.tick(ms), ms)
  }
  return seen
}

/** The lines in the order the person reads them, a repeat of the same one left out. */
const read = (seen: { line: string | null }[]): (string | null)[] =>
  seen.map(({ line }) => line).filter((line, i, all) => line !== all[i - 1])

/** mulberry32: the same frames on every run. */
function rng(seed: number): () => number {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const inTurn = (...problems: Said[]) => (frame: number): Said => problems[frame % problems.length]

describe('two problems at once (KV-234)', () => {
  it('says one of them, soon, and keeps to it', () => {
    const seen = play(createGuidanceGate(), 0, 10_000, inTurn(CENTRE, CLOSER))

    expect(seen[0]!.at).toBeLessThan(1_000)
    expect(read(seen)).toHaveLength(1)
  })

  it('says neither when both are over before they could be believed', () => {
    const turns = inTurn(CENTRE, CLOSER)

    expect(play(createGuidanceGate(), 0, 5_000, (frame) => (frame < 10 ? turns(frame) : null))).toEqual([])
  })

  it('says one of three as well', () => {
    const seen = play(createGuidanceGate(), 0, 10_000, inTurn(CENTRE, CLOSER, SIT_BACK))

    expect(seen[0]!.at).toBeLessThan(1_500)
    expect(read(seen)).toHaveLength(1)
  })

  /** A minute of frames, each drawn on its own: harsher than any person moves. Averaged over seeds. */
  const changesAMinute = (share: number, problem: Said, otherwise: Said): number => {
    const seeds = 10
    let changes = 0
    for (let seed = 1; seed <= seeds; seed++) {
      const random = rng(seed)
      const seen = play(createGuidanceGate(), 0, 60_000, () => (random() < share ? problem : otherwise))
      changes += Math.max(0, read(seen).length - 1)
    }
    return changes / seeds
  }

  it('does not flicker when which one comes is as good as random', () => {
    expect(changesAMinute(0.5, CENTRE, CLOSER)).toBeLessThan(1.5)
  })

  it('nor when the shot is fine about as often as it is not', () => {
    for (const share of [0.4, 0.5, 0.6, 0.7]) {
      expect(changesAMinute(share, CENTRE, null), `${share}`).toBeLessThan(1.5)
    }
  })

  it('leaves a shot that is mostly fine alone', () => {
    for (const share of [0.1, 0.2, 0.3]) expect(changesAMinute(share, CENTRE, null)).toBe(0)
  })

  it('says the other once the first is put right', () => {
    const gate = createGuidanceGate()
    const [first] = read(play(gate, 0, 3_000, inTurn(CENTRE, CLOSER)))
    const other = first === CENTRE.message ? CLOSER : CENTRE
    const after = play(gate, 3_000, 5_000, () => other)

    expect(read(after)).toEqual([other.message])
    expect(after[0]!.at).toBeLessThan(3_000 + 1_000)
  })

  it('says the dark, though a framing problem is reported in between', () => {
    // The easiest to starve: it once had to go without one frame of anything else. And
    // never the framing line first: nobody can judge that in the dark.
    const gate = createGuidanceGate()
    const seen = play(gate, 0, 5_000, (frame) => (frame % 5 === 0 ? SIT_BACK : TOO_DARK))

    expect(read(seen)).toEqual([TOO_DARK.message])
    expect(seen[0]!.at).toBeGreaterThanOrEqual(SETTLING_PERSIST_MS)
    expect(seen[0]!.at).toBeLessThan(SETTLING_PERSIST_MS + 1_000)
  })

  it('gives way to the dark, while its own problem still comes now and then', () => {
    const gate = createGuidanceGate()
    play(gate, 0, 2_000, () => SIT_BACK)
    const seen = play(gate, 2_000, 8_000, (frame) => (frame % 4 === 0 ? SIT_BACK : TOO_DARK))

    expect(read(seen)).toEqual([SIT_BACK.message, TOO_DARK.message])
  })

  it('does not say the settling burst, with a framing problem in the same second', () => {
    const gate = createGuidanceGate()
    const seen = play(gate, 0, 6_000, (frame) =>
      frame >= 30 ? null : frame % 2 === 0 ? TOO_DARK : CLOSER,
    )

    expect(read(seen)).toEqual([])
  })
})

describe('one problem put right with two still there (KV-234)', () => {
  it('says one of them, with no reassurance in between', () => {
    const gate = createGuidanceGate()
    play(gate, 0, 2_000, () => SIT_BACK)
    const seen = play(gate, 2_000, 5_000, inTurn(CLOSER, CENTRE, CENTRE))

    expect(read(seen)).toHaveLength(1)
    expect(read(seen)).not.toContain(null)
    expect(seen[0]!.at).toBeLessThan(2_000 + 1_000)
  })

  it('does the same with three still there', () => {
    const gate = createGuidanceGate()
    play(gate, 0, 2_000, () => SIT_BACK)

    expect(read(play(gate, 2_000, 5_000, inTurn(CLOSER, CENTRE, TOO_LOW)))).not.toContain(null)
  })

  it('does not take one stray report for a problem, straight after another', () => {
    const gate = createGuidanceGate()
    play(gate, 0, 2_000, () => SIT_BACK)
    const seen = play(gate, 2_000, 5_000, (frame) => (frame === 0 ? CLOSER : null))

    expect(read(seen)).toEqual([null])
  })
})

describe('a line does not outlast its problem (KV-234)', () => {
  const upFor = (then: (frame: number) => Said): { at: number; line: string | null }[] => {
    const gate = createGuidanceGate()
    expect(read(play(gate, 0, 2_000, () => SIT_BACK))).toEqual([SIT_BACK.message])
    return play(gate, 2_000, 12_000, then)
  }

  // The recorded capture said fine with every frame. A camera that stalls says nothing.
  it.each<[string, (frame: number) => Said]>([
    ['fine with every frame', () => null],
    ['fine once, and then nothing', (frame) => (frame === 0 ? null : undefined)],
    ['nothing at all', () => undefined],
  ])('comes down within a second: %s', (_how, then) => {
    const seen = upFor(then)

    expect(read(seen)).toEqual([null])
    expect(seen[0]!.at).toBeLessThan(2_000 + 1_000)
  })

  it('comes down when the shot is fine but for a stray report', () => {
    const seen = upFor((frame) => (frame % 10 === 0 ? SIT_BACK : null))

    expect(read(seen).at(-1)).toBeNull()
    expect(read(seen).filter((line) => line !== null).length).toBeLessThanOrEqual(1)
    // However long it had been up.
    expect(seen.find(({ line }) => line === null)!.at).toBeLessThan(2_000 + 1_500)
  })

  it('gives way to the dark once that is believed, and is kept until then', () => {
    // Framing cannot be judged in the dark, so the dark says nothing of whether it is over.
    const seen = upFor(() => TOO_DARK)

    expect(read(seen)).not.toContain(null)
    expect(read(seen).at(-1)).toBe(TOO_DARK.message)
    const dark = seen.find(({ line }) => line === TOO_DARK.message)!
    expect(dark.at).toBeGreaterThanOrEqual(2_000 + SETTLING_PERSIST_MS)
    expect(dark.at).toBeLessThan(2_000 + SETTLING_PERSIST_MS + 500)
  })

  it('does not blink where the problem comes and goes, near the edge of being said', () => {
    // Anywhere from one report in ten to every one, and for a minute each.
    for (let every = 1; every <= 10; every++) {
      const seen = play(createGuidanceGate(), 0, 60_000, (frame) =>
        frame % every === 0 ? SIT_BACK : null,
      )
      expect(read(seen).length, `one in ${every}`).toBeLessThanOrEqual(1)
    }
  })
})

describe('the settling burst, however it is reported', () => {
  it.each<[string, Said]>([
    ['followed by fine', null],
    ['followed by nothing, which is all KV-1 recorded', undefined],
  ])('is not said: %s', (_how, after) => {
    const seen = play(createGuidanceGate(), 4_000, 14_000, (frame) => (frame < 31 ? TOO_DARK : after))

    expect(seen).toEqual([])
  })

  it('says nothing for one report on its own', () => {
    for (const said of [SIT_BACK, TOO_DARK]) {
      expect(play(createGuidanceGate(), 0, 5_000, (frame) => (frame === 0 ? said : undefined))).toEqual([])
    }
  })

  it('has numbers that can work together', () => {
    // A lone report must not be enough to put a line up, nor a missed tick be a stall.
    expect(REPORT_STANDS_MS).toBeLessThan(GUIDANCE_PERSIST_MS)
    expect(GUIDANCE_TICK_MS).toBeLessThan(REPORT_STANDS_MS)
    // A line is up for long enough to be over only after the next can be said, or the
    // reassurance would show in between.
    expect(GUIDANCE_OVER_MS).toBeGreaterThanOrEqual(GUIDANCE_PERSIST_MS)
  })
})

describe('the dark the camera makes by itself, of any length up to the wait', () => {
  // The recorded one was 57. Counting from the first report, and not what was reported,
  // had one of 58 believed half a second after it was over.
  it.each([57, 58, 60, 70, 80])('is never said, not even once it is over: %i frames', (count) => {
    const alone = play(createGuidanceGate(), 0, 10_000, (frame) => (frame < count ? TOO_DARK : null))
    expect(alone).toEqual([])

    const gate = createGuidanceGate()
    play(gate, 0, 2_000, () => SIT_BACK)
    const during = play(gate, 2_000, 12_000, (frame) => (frame < count ? TOO_DARK : SIT_BACK))
    expect(read(during)).toEqual([SIT_BACK.message])
  })
})

describe('the app held up (KV-234)', () => {
  it.each([['the timer', true], ['a report', false]])('does not blink the line, whichever comes first: %s', (_first, tickFirst) => {
    const gate = createGuidanceGate()
    play(gate, 0, 2_000, () => SIT_BACK)

    // Two seconds of nothing, not even a tick, and then every report that waited, at once.
    const late = [...Array.from({ length: 60 }, () => gate.offer(SIT_BACK, 4_000))]
    const all = tickFirst ? [gate.tick(4_000), ...late] : late
    expect(all.filter((update) => update !== null && 'clear' in update)).toEqual([])
    expect(read(play(gate, 4_000, 8_000, () => SIT_BACK))).not.toContain(null)
  })
})

/**
 * What the SDK reported in a real capture (KV-234), on the owner's machine on
 * 2026-12-31: one code with each frame, 30 a second, `kOk` included. Rebuilt
 * from `KINVUE_LOG_CAPTURE`'s counts by the second, so the order within a
 * second is exact only where it changed once or twice.
 *
 * The 57 "too dark" are the camera's own: at that moment the runtime logged
 * that locking the exposure had darkened the picture, and that it undid it.
 * KV-1 recorded 57 as well, near the start, where the person was framed sooner.
 */
const NO_FACE = framing('No face in view — sit in front of the camera.')
const TOO_HIGH = framing('Move down, or tilt the camera up.')
const MOTION = framing('Try to hold still.')
const RECORDED: [CaptureGuidance | null, number][] = [
  [null, 1], [NO_FACE, 286], [TOO_HIGH, 20], [SIT_BACK, 145], [null, 4], [TOO_DARK, 57], [null, 1],
  [SIT_BACK, 123], [TOO_LOW, 14], [SIT_BACK, 52], [TOO_LOW, 10], [SIT_BACK, 258], [null, 3],
  [SIT_BACK, 1], [CENTRE, 13], [TOO_DARK, 15], [CENTRE, 167], [null, 43], [MOTION, 31], [null, 286],
]

describe('a recorded capture (KV-234)', () => {
  const stream = RECORDED.flatMap(([said, count]) => Array.from({ length: count }, () => said))
  const seen = play(createGuidanceGate(), 0, stream.length * 33, (frame) => stream[frame])
  /** When the stream reached its nth stretch. */
  const startOf = (stretch: number): number =>
    RECORDED.slice(0, stretch).reduce((sum, [, count]) => sum + count, 0) * 33

  it('says each thing that was wrong, once, in order', () => {
    expect(read(seen)).toEqual([
      NO_FACE.message,
      TOO_HIGH.message,
      SIT_BACK.message,
      CENTRE.message,
      null,
      MOTION.message,
      null,
    ])
  })

  it('keeps the line through the dark the camera made, and does not say it is dark', () => {
    const during = seen.filter(({ at }) => at >= startOf(5) && at < startOf(8))

    expect(during.filter(({ line }) => line !== SIT_BACK.message)).toEqual([])
    expect(seen.map(({ line }) => line)).not.toContain(TOO_DARK.message)
  })
})

/**
 * A second capture the same evening, by the same person on the same machine, on
 * the gate as it now is. The log prints exact runs, so this is as it came: what
 * was said, how many times, and from when, in milliseconds.
 *
 * It has both kinds of dark. The 339 are a room with the light off. The 57 came
 * once the light was on, with the runtime logging the same failed exposure lock.
 */
const SECOND: [CaptureGuidance | null, number, number][] = [
  [null, 1, 1_702], [NO_FACE, 260, 1_703], [SIT_BACK, 265, 10_363], [TOO_LOW, 1, 19_210],
  [SIT_BACK, 1, 19_241], [TOO_LOW, 6, 19_292], [TOO_DARK, 339, 19_480], [TOO_LOW, 87, 30_826],
  [null, 4, 33_774], [TOO_DARK, 57, 33_866], [null, 69, 35_775], [MOTION, 30, 38_083],
  [null, 1_526, 39_091],
]
const SECOND_END = 90_467

describe('a second recorded capture, as it came (KV-234)', () => {
  const reports = SECOND.flatMap(([said, count, from], i) => {
    const to = SECOND[i + 1]?.[2] ?? SECOND_END
    return Array.from({ length: count }, (_, n) => ({ said, at: Math.round(from + (n * (to - from)) / count) }))
  })
  const at = new Map(reports.map(({ said, at }) => [at, said]))
  const gate = createGuidanceGate()
  const seen: { at: number; line: string | null }[] = []
  for (let ms = 0; ms < SECOND_END; ms++) {
    const updates = [at.has(ms) ? gate.offer(at.get(ms)!, ms) : null, ms % GUIDANCE_TICK_MS === 0 ? gate.tick(ms) : null]
    for (const update of updates) {
      if (update !== null) seen.push({ at: ms, line: 'show' in update ? update.show : null })
    }
  }
  const first = (line: string): number => seen.find((one) => one.line === line)!.at

  it('shows what the person was shown that evening', () => {
    expect(read(seen)).toEqual([
      NO_FACE.message,
      SIT_BACK.message,
      TOO_DARK.message,
      TOO_LOW.message,
      null,
      MOTION.message,
      null,
    ])
  })

  it('says the room is dark when it is, and not when the camera made it so', () => {
    expect(first(TOO_DARK.message) - 19_480).toBeGreaterThanOrEqual(SETTLING_PERSIST_MS)
    expect(first(TOO_DARK.message) - 19_480).toBeLessThan(SETTLING_PERSIST_MS + 100)
    expect(seen.filter((one) => one.line === TOO_DARK.message && one.at >= 33_000)).toEqual([])
  })
})
