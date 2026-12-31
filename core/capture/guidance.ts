/**
 * What of the camera's framing advice is worth putting in front of the person.
 *
 * The SDK reports how usable the shot is at camera rate — roughly 30 times a
 * second — and most of that is not advice anyone can act on. Two things are
 * being filtered out:
 *
 * - **The camera complaining about itself.** Six real captures (KV-1), well lit
 *   and badly lit alike, each emitted a burst of "too dark" while exposure
 *   settled, and nothing afterwards. A seventh had it 28 seconds in, for about
 *   two seconds: the runtime darkens the picture itself when it tries to lock
 *   the exposure (KV-234). Passing that through would have every check-in tell
 *   the person to turn on a light, which teaches them to ignore the advice that
 *   matters.
 * - **Flicker.** Someone slightly off-centre *and* slightly too far makes the
 *   SDK alternate between two codes; forwarding each change would swap the
 *   instruction dozens of times a second while they are trying to follow it.
 *
 * Both are handled by timing how long each problem has been reported, rather
 * than by waiting out a fixed opening window. A code that persists is real on
 * any machine, while a wall-clock window has to be calibrated against how long
 * one particular camera takes to open (KV-63) and silently stops working on a
 * slower one.
 *
 * Until KV-234 a problem had to be reported without a break. Two in turn then
 * kept each other from ever being said, and a line already on screen stayed
 * there. Each is now timed on its own, so what else is reported in between does
 * not matter.
 *
 * The SDK reports one code with each frame, "fine" included, as a recorded
 * capture showed (KV-234). So a report counts only for a moment, and `tick` lets
 * time pass when none comes: a camera that stalls does not leave a line up.
 */

/** Advice the capture layer has already put into the person's own words. */
export interface CaptureGuidance {
  message: string
  /**
   * True for codes a settling camera produces on its own — exposure and
   * tuning. These have to hold for much longer before they are believed.
   * Framing advice is never an artefact: nobody is out of frame by accident
   * of warm-up, and it is the most actionable thing the SDK reports.
   */
  settlingArtefact: boolean
}

/** Show this line, or clear what is on screen. Null means: nothing to change. */
export type GuidanceUpdate = { show: string } | { clear: true }

/** How long a problem must have been reported before the person is told. */
export const GUIDANCE_PERSIST_MS = 400

/**
 * How long a problem must have gone unreported to be over. Longer than it takes
 * to be said: in the recorded capture "sit back" gave way to "move up" for the
 * half second that was reported, and came back, faster than either can be read.
 */
export const GUIDANCE_OVER_MS = 600

/**
 * How long exposure advice must have been reported. Past the observed settling
 * burst, so a room that is genuinely too dark is still reported — a few seconds
 * later than a framing problem, which is the cost of not crying wolf on every
 * check-in.
 */
export const SETTLING_PERSIST_MS = 2_500

/** A line already on screen is not re-sent more often than this. */
export const GUIDANCE_REPEAT_MS = 4_000

/** How far back the gate looks to see which problem was reported most. */
export const GUIDANCE_WINDOW_MS = 1_000

/**
 * A problem is said once it has had this much of the time all those going on
 * were reported for. Low enough for the worst of three reported in turn.
 * Together they must have had `GUIDANCE_PERSIST_MS` of the window, so a shot
 * that is mostly fine is left alone.
 */
export const GUIDANCE_SAY_SHARE = 0.3

/**
 * A line comes down once its problem has less of the window than this. Well
 * under what puts one up, so a problem on the edge does not blink.
 */
export const GUIDANCE_DROP_SHARE = 0.1

/**
 * How many times longer than the line's own problem another must have been
 * reported to take its place while both go on. Two reported in turn are about
 * even, so the line stays, and the other is said once the first is put right.
 */
export const GUIDANCE_TAKEOVER = 3

/** A report counts until the next one, but no longer than this. */
export const REPORT_STANDS_MS = 200

/** How often `tick` is called during a capture. */
export const GUIDANCE_TICK_MS = 100

export interface GuidanceGate {
  /**
   * `advice` is null when the SDK reports the shot is fine. `atMs` must come
   * from a monotonic clock — a wall clock stepped by NTP mid-capture would
   * mute guidance or let the settling burst through.
   */
  offer(advice: CaptureGuidance | null, atMs: number): GuidanceUpdate | null
  /** Time has passed, whether or not a report came. The same clock as `offer`. */
  tick(atMs: number): GuidanceUpdate | null
}

/** A stretch of time with one thing reported, or with nothing: `message` is then null. */
interface Stretch {
  message: string | null
  from: number
  to: number
}

/** A problem going on now. */
interface Problem {
  since: number
  /** How long it must have gone on before it is believed. */
  needed: number
  settlingArtefact: boolean
  /** For how long it has not been reported, since it last was. */
  unseen: number
}

export function createGuidanceGate(): GuidanceGate {
  /** What was reported lately, oldest first and without gaps. */
  let stretches: Stretch[] = []
  const going = new Map<string, Problem>()

  /** The latest report, and until when it counts. */
  let reported: string | null = null
  let stands = 0
  let now = 0

  /** What the person is looking at, and when it was sent. */
  let onScreen: string | undefined
  let sentAt = 0

  /**
   * Exposure trouble too short to believe: the camera's own, while it settles or
   * tries to lock its exposure. It says nothing of the framing, which cannot be
   * judged in the dark, so that time is left out of everything else.
   */
  const cameraOwn = (message: string | null): boolean => {
    const problem = message === null ? undefined : going.get(message)
    return problem?.settlingArtefact === true && now - problem.since < problem.needed
  }

  /** Time passes with one thing reported, or nothing. */
  const pass = (message: string | null, to: number): void => {
    if (to <= now) return
    const passed = to - now
    const last = stretches.at(-1)
    if (last?.message === message) last.to = to
    else stretches.push({ message, from: now, to })
    now = to

    const own = cameraOwn(message)
    for (const [name, problem] of going) {
      if (name === message) problem.unseen = 0
      else if (!own) problem.unseen += passed
      if (problem.unseen >= GUIDANCE_OVER_MS) going.delete(name)
    }
  }

  /** The last report counts until now, or as long as it stands. */
  const catchUp = (atMs: number): void => {
    if (reported !== null) pass(reported, Math.min(stands, atMs))
    pass(null, atMs)
  }

  /** How much of the window each thing was reported for. */
  const held = (): Map<string, number> => {
    const found = new Map<string, number>()
    let left = GUIDANCE_WINDOW_MS
    let first = stretches.length
    while (first > 0 && left > 0) {
      const { message, from, to } = stretches[--first]!
      if (cameraOwn(message)) continue
      const counted = Math.min(to - from, left)
      left -= counted
      if (message !== null) found.set(message, (found.get(message) ?? 0) + counted)
    }
    stretches = stretches.slice(first)
    return found
  }

  /** The problem worth saying: gone on for long enough, and reported most of late. */
  const worst = (times: Map<string, number>): { message: string; time: number } | undefined => {
    // Of those still going on: one just put right must not hold back what is left.
    const together = [...going.keys()].reduce((sum, name) => sum + (times.get(name) ?? 0), 0)
    // A shot that is mostly fine is not one to interrupt. Without this, a problem
    // in one frame of ten changed the line 48 times a minute.
    if (together < GUIDANCE_PERSIST_MS) return undefined

    let found: { message: string; time: number } | undefined
    for (const [message, { since, needed }] of going) {
      const time = times.get(message) ?? 0
      if (now - since < needed || time < together * GUIDANCE_SAY_SHARE) continue
      if (found === undefined || time > found.time) found = { message, time }
    }
    return found
  }

  const show = (message: string): GuidanceUpdate => {
    onScreen = message
    sentAt = now
    return { show: message }
  }

  const decide = (): GuidanceUpdate | null => {
    const times = held()
    const next = worst(times)

    if (onScreen !== undefined) {
      const time = times.get(onScreen) ?? 0
      const goesOn = going.has(onScreen) && time >= GUIDANCE_WINDOW_MS * GUIDANCE_DROP_SHARE
      if (goesOn && (next === undefined || next.time < time * GUIDANCE_TAKEOVER)) {
        // Already on screen: repeat only once it is stale, so the line does not
        // keep pulling attention back while the person is acting on it.
        return now - sentAt < GUIDANCE_REPEAT_MS ? null : show(onScreen)
      }
      // Taking a line down is advice too — someone who sat back when told to
      // must not still be reading "sit back" thirty seconds later.
      if (next === undefined) {
        onScreen = undefined
        return { clear: true }
      }
    }

    return next === undefined ? null : show(next.message)
  }

  return {
    offer(advice, atMs) {
      catchUp(atMs)
      reported = advice?.message ?? null
      stands = atMs + REPORT_STANDS_MS
      if (advice !== null && !going.has(advice.message)) {
        going.set(advice.message, {
          since: atMs,
          needed: advice.settlingArtefact ? SETTLING_PERSIST_MS : GUIDANCE_PERSIST_MS,
          settlingArtefact: advice.settlingArtefact,
          unseen: 0,
        })
      }
      return decide()
    },
    tick(atMs) {
      catchUp(atMs)
      return decide()
    },
  }
}
