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
 * there. Each is now timed on its own: another framing problem in between does
 * not count against it, and "fine" takes back as much time as it was reported
 * for, so a shot that is mostly fine is left alone.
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
 * How long exposure advice must have been reported. Well past the longest burst
 * the camera has made by itself, which was two seconds, so a room that is
 * genuinely too dark is still reported, a few seconds later than a framing
 * problem. That is the cost of not crying wolf on every check-in.
 */
export const SETTLING_PERSIST_MS = 3_000

/** A line already on screen is not re-sent more often than this. */
export const GUIDANCE_REPEAT_MS = 4_000

/**
 * A report counts until the next one, but no longer than this. Nor does more
 * than this pass between two calls: `tick` comes far more often, so a longer gap
 * is the app being held up, which says nothing of the camera.
 */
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

/** A problem going on now. */
interface Problem {
  /** The picture is too dark or too bright, which a camera also does by itself. */
  exposure: boolean
  /** For how long it has been reported, less what counted against it. */
  held: number
  /** Time other framing problems have had since it was last reported. */
  between: number
  /** For how long it has not been reported, since it last was. */
  unseen: number
  /** It has been reported for long enough to say. Stays so until it is over. */
  believed: boolean
}

export function createGuidanceGate(): GuidanceGate {
  const going = new Map<string, Problem>()

  /** The latest report, and until when it counts. */
  let reported: string | null = null
  let stands = 0
  let now = 0

  /** What the person is looking at, and when it was sent. */
  let onScreen: string | undefined
  let sentAt = 0

  const seen = (problem: Problem, passed: number): void => {
    // The SDK gives one code a frame, so time another framing problem had is
    // not time this one was gone, if it then comes back.
    problem.held += problem.between + passed
    problem.between = 0
    problem.unseen = 0
    const needed = problem.exposure ? SETTLING_PERSIST_MS : GUIDANCE_PERSIST_MS
    if (problem.believed) {
      // Counted twice, so a line comes down only once its problem is in less than a third
      // of the frames, and takes half of them to go up: on the edge, it does not blink.
      problem.held = Math.min(problem.held + passed, GUIDANCE_OVER_MS)
    } else if (problem.held >= needed) {
      problem.believed = true
      // So that it takes as long to be over, however long it took to be said.
      problem.held = GUIDANCE_OVER_MS
    }
  }

  /** Time passes with one thing reported, or with none: `message` is then null. */
  const pass = (message: string | null, to: number): void => {
    if (to <= now) return
    const passed = to - now
    now = to

    const said = message === null ? undefined : going.get(message)
    if (said !== undefined) seen(said, passed)
    // Exposure trouble too short to believe is the camera's own, while it
    // settles or tries to lock its exposure. Framing cannot be judged in the
    // dark, so that takes no line down, and does not help one up either.
    const cameraOwn = said?.exposure === true && !said.believed

    for (const [name, problem] of going) {
      if (problem === said || (cameraOwn && problem.believed)) continue
      problem.unseen += passed
      if (said !== undefined && !said.exposure) {
        if (!problem.exposure) problem.between += passed
      } else {
        problem.held -= passed
      }
      if (problem.unseen >= GUIDANCE_OVER_MS || problem.held <= 0) going.delete(name)
    }
  }

  /** The last report counts until now, or as long as it stands. */
  const catchUp = (atMs: number): void => {
    if (reported !== null) pass(reported, Math.min(stands, atMs))
    now = Math.max(now, atMs - REPORT_STANDS_MS)
    pass(null, atMs)
  }

  /** What the person should be reading now. */
  const line = (): string | undefined => {
    const believed = [...going].filter(([, { believed }]) => believed)
    // The dark first: until there is light, framing cannot be judged.
    const [first] =
      believed.find(([, { exposure }]) => exposure) ??
      // One thing to do at a time: what is on screen stays until it is over.
      believed.find(([message]) => message === onScreen) ??
      believed.sort(([, a], [, b]) => a.unseen - b.unseen)[0] ??
      []
    return first
  }

  const decide = (): GuidanceUpdate | null => {
    const next = line()
    if (next === undefined) {
      if (onScreen === undefined) return null
      // Taking a line down is advice too — someone who sat back when told to
      // must not still be reading "sit back" thirty seconds later.
      onScreen = undefined
      return { clear: true }
    }
    // Already on screen: repeat only once it is stale, so the line does not
    // keep pulling attention back while the person is acting on it.
    if (next === onScreen && now - sentAt < GUIDANCE_REPEAT_MS) return null
    onScreen = next
    sentAt = now
    return { show: next }
  }

  return {
    offer(advice, atMs) {
      catchUp(atMs)
      reported = advice?.message ?? null
      stands = atMs + REPORT_STANDS_MS
      if (advice !== null && !going.has(advice.message)) {
        going.set(advice.message, {
          exposure: advice.settlingArtefact,
          held: 0,
          between: 0,
          unseen: 0,
          believed: false,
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
