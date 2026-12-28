import {
  baselineWindow,
  computeBaseline,
  MIN_BASELINE_SESSIONS,
  type Baseline,
  type Stat,
} from '../baseline'
import {
  ALL_RULES,
  canBeCalledUsual,
  METRIC_NAME,
  READING_LABEL,
  READING_UNIT,
  readingText,
  RULES_VERSION,
  scoreSession,
  VERDICTS_MOVED_IN,
  flaggedIn,
  narrowestRangeAround,
  usualRangeOf,
  type UsualRange,
} from '../scoring'
import { recordsOf } from '../session/people'
import { localDateOf, zoneUnreadable } from '../session/time'
import type { Assessment, ComparedMetric, SessionRecord, Vitals } from '../session/types'
import { unusableReason } from '../session/usable'

/**
 * One metric over the baseline window, with the latest check-in marked and the
 * usual it was compared against drawn behind it (KV-4).
 *
 * Shaped here rather than in React because the caregiver's own client (#42)
 * needs exactly the same series and will not be running this renderer. What
 * the chart *says* — every caveat under it — is composed here too, like every
 * other sentence the app shows, so the two clients cannot word it differently.
 *
 * It is a view of the baseline, not a second opinion. The points are
 * `baselineWindow` of the check-ins before the latest one, the line is
 * `computeBaseline`'s mean for them, and it is drawn only where
 * `canBeCalledUsual` would let a rule quote it: the chart never shows a usual
 * the card below it declined to use (KV-71). Severity is not plotted — the
 * flag is not a number.
 *
 * **A day, here, is a `TrendDay`** (KV-170, review of #262): one point on the line, the
 * latest of a run of readings taken on the same local date, one after another. Every
 * count of days in the notes is a count of these, and every count of points is a count
 * of what is drawn. Readings — what the usual, the band and the title count — are
 * `points`.
 */

/** The metrics a trend can show, in the order the card lists them. */
export const TREND_METRICS: readonly ComparedMetric[] = ['pulse', 'breathing', 'hrv']

const READING: Record<ComparedMetric, (v: Vitals) => number | null> = {
  pulse: (v) => v.pulseRateBpm,
  breathing: (v) => v.breathingRateBrpm,
  hrv: (v) => v.hrvRmssdMs,
}

const USUAL: Record<ComparedMetric, (b: Baseline) => Stat | null> = {
  pulse: (b) => b.pulseRateBpm,
  breathing: (b) => b.breathingRateBrpm,
  hrv: (b) => b.hrvRmssdMs,
}

export interface TrendPoint {
  id: string
  capturedAt: string
  /**
   * The zone it was captured in (KV-28), for showing its date where it
   * happened. Absent on a record from before zones were kept: unknown.
   */
  timeZone?: string
  value: number
  /** Seeded demo data (KV-8): drawn differently, never passed off as measured. */
  seeded: boolean
  /** The latest usable check-in — the one the usual is drawn for. */
  latest: boolean
}

/**
 * One local day on the chart (KV-170): the point drawn for it, the day's latest reading,
 * and the day's earlier ones, oldest first. A day with one check-in has none.
 */
export interface TrendDay {
  point: TrendPoint
  earlier: TrendPoint[]
}

export interface Trend {
  metric: ComparedMetric
  /**
   * Oldest first. Only check-ins that measured this metric and could be used: every
   * reading behind the usual, which the table lists and the hover reaches.
   */
  points: TrendPoint[]
  /**
   * `points` by the day each was taken, where it was taken (`localDateOf`), oldest
   * first: what the line is drawn through (KV-170). Placed by time, readings minutes
   * apart on one day landed a pixel apart and drew a near-vertical zig-zag, a day of
   * several retakes looking far more eventful than a day of one. So each day is one
   * point, its latest reading, and a gap between days still shows as one.
   *
   * **A day is a run, not a date** (review of #262): readings in time order whose local
   * dates are the same, one after another. Someone travelling west can be on the 22nd
   * in Tokyo, the 21st in Los Angeles and the 22nd again: three days, drawn in the order
   * they were taken, never one day folded around another. A reading with no local
   * day — no zone, or one this device cannot read — is never merged into a day.
   *
   * A day is never seeded and measured at once, because a trend never is: whose a
   * record is, is `recordsOf`'s answer, a seeded day is the demo's (KV-252), and the
   * store refuses a record under the demo's id that is not seeded (review of #263).
   */
  days: TrendDay[]
  /** Days in `days` with more than one reading. */
  daysWithMore: number
  /**
   * The usual the latest check-in was compared against, or null when there
   * was none to compare with: too few readings of this metric (KV-71).
   */
  usual: number | null
  /**
   * Where a reading falls with no comparison rule firing, around that usual
   * (`usualRangeOf`, KV-165). Null when `usual` is — a band is drawn only
   * around a usual the rules would quote — and where the rules would not run.
   */
  usualRange: UsualRange | null
  /**
   * On a viewer's chart, why no usual is drawn though the check-in device may have one
   * (`trendAsSent`); null everywhere else, where `usual` says all there is to say.
   * `not-all-here`: the check-ins held are not known to be the ones the latest was compared
   * with. `other-rules`: they are, and this app does not have the rules that compared it.
   */
  usualWithheld: 'not-all-here' | 'other-rules' | null
  /** Readings of this metric behind that usual, whether or not it is one yet. */
  usualReadings: number
  /** Whether the latest check-in measured this metric at all. */
  latestMeasured: boolean
  /**
   * How many of the points drawn — `days` — are seeded demo data. Of what is drawn, so
   * the legend keys a hollow dot only when there is one (review of #262).
   */
  seededPoints: number
  /**
   * How many of the points drawn carry a zone that could not be read, and so are dated in the
   * reader's zone (KV-166). Not those with no zone, from before KV-28: nothing better
   * is knowable about them.
   */
  unreadZonePoints: number
  /**
   * Usable check-ins from the first point drawn to the latest: the stretch the
   * chart spans, which `points` undercounts when some did not measure this
   * metric (review of #162).
   */
  checkIns: number
  /**
   * This person's check-ins in that stretch that could not be used, so are not
   * plotted: a point on a line carries no "not trusted" beside it, the way a
   * card's sentence does (KV-12). The stretch runs from the first point to the
   * latest, so this follows the metric shown. A lone point that is the latest
   * has no stretch, and looks back instead: from just after the usable check-in
   * before it, or from the start, so a first week of failed captures is said.
   */
  refused: number
  /**
   * Check-ins after the latest usable one that could not be used: the chart's
   * newest point is not their newest check-in, and a caregiver reading the chart
   * first should be told (review of #162).
   */
  refusedSince: number
  /**
   * Points other than the latest whose own day's card says otherwise
   * than the band: flagged then and inside it now, or the reverse. Each day was
   * compared with the check-ins before it, when the usual and its spread were
   * not the latest's, so its card can disagree with where it sits (review of
   * #168). Read off each card, so the note under the chart is a fact about this
   * chart rather than a standing caveat, and a day whose card cannot say is not
   * counted (review of #322). 0 with no band.
   */
  disagreeing: number
}

/**
 * The trend for one person and metric, or null with no usable check-in to
 * draw. `records` is everyone's; only this person's are read, picked by
 * `recordsOf` (KV-252), so a seeded day is the demo's whatever it was written
 * under. A trend is therefore all seeded — the demo's own — or not seeded at all.
 */
export function trendOf(
  records: readonly SessionRecord[],
  personId: string,
  metric: ComparedMetric,
): Trend | null {
  return shaped(records, personId, metric, false)
}

/**
 * The same trend on a viewer's device (KV-321), which holds only what it was sent (KV-32).
 *
 * Sharing starts at the earliest check-in behind the usual, so most often what is held is
 * what the latest was compared with, and the chart is the dashboard's. Not always: one may
 * have been deleted at the check-in device since, or held aside here, or have been a seeded
 * day, which never leaves. A usual worked out from less than its card had would contradict the
 * card in front of a caregiver, so **it is drawn only when the check-ins held are the ones the
 * latest card says it was compared with** (their count, and when the first and last were
 * taken), by rules this app has. Otherwise `usualWithheld` says why there is none.
 *
 */
export function trendAsSent(
  records: readonly SessionRecord[],
  personId: string,
  metric: ComparedMetric,
): Trend | null {
  return shaped(records, personId, metric, true)
}

/** Why the usual worked out from `baseline` is not known to be the one `latest` was given. */
function whyWithheld(latest: SessionRecord, baseline: Baseline): Trend['usualWithheld'] {
  const card = latest.assessment
  if (card === undefined) return 'not-all-here'
  // First: a card from before rules carried a version may state no span either, and it is not
  // the check-ins that are missing (review of #322).
  if (!byRulesHere(card)) return 'other-rules'
  if (
    card.baselineSessions !== baseline.sessions ||
    card.baselineSpan?.from !== baseline.span?.from ||
    card.baselineSpan?.to !== baseline.span?.to
  ) {
    return 'not-all-here'
  }
  return null
}

/** Whether a verdict came from rules that would give it again here, so its rule ids are these. */
const byRulesHere = ({ rulesVersion: by }: Assessment): boolean =>
  by !== undefined && by >= VERDICTS_MOVED_IN && by <= RULES_VERSION

/**
 * Whether a rule comparing `metric` fired on `record`'s own card, or null when the card cannot
 * say: it has no verdict, or one from rules whose ids this app does not know (review of #322).
 *
 * Off the card, on the check-in device too, and never worked out again from the check-ins
 * before it: those are not what they were once one has been deleted, and the note this is for
 * would say a card "says otherwise" that does not. A seeded day's card is scored as it is shown
 * (KV-103, `present`), so it is here.
 */
function flaggedOnCard(
  record: SessionRecord,
  theirs: readonly SessionRecord[],
  metric: ComparedMetric,
): boolean | null {
  const card =
    record.seeded === true
      ? scoreSession(record, theirs.filter((o) => o.capturedAt < record.capturedAt))
      : record.assessment
  if (card === undefined || !byRulesHere(card)) return null
  return card.firedRules.some((fired) =>
    ALL_RULES.some((rule) => rule.id === fired.id && rule.compares?.metric === metric),
  )
}

function shaped(
  records: readonly SessionRecord[],
  personId: string,
  metric: ComparedMetric,
  asSent: boolean,
): Trend | null {
  const theirs = recordsOf(records, personId).sort((a, b) =>
    a.capturedAt.localeCompare(b.capturedAt),
  )
  const usable = theirs.filter((r) => unusableReason(r.vitals) === null)
  const latest = usable[usable.length - 1]
  if (latest === undefined) return null

  // What the latest check-in was scored against: the check-ins before it.
  const before = theirs.filter((r) => r.capturedAt < latest.capturedAt)
  const window = baselineWindow(before)
  const baseline = computeBaseline(before)
  const usualWithheld = asSent ? whyWithheld(latest, baseline) : null
  const stat = usualWithheld === null ? USUAL[metric](baseline) : null
  const read = READING[metric]

  const points = [...window, latest].flatMap((r): TrendPoint[] => {
    const value = read(r.vitals)
    return value === null
      ? []
      : [
          {
            id: r.id,
            capturedAt: r.capturedAt,
            ...(r.timeZone === undefined ? {} : { timeZone: r.timeZone }),
            value,
            seeded: r.seeded === true,
            latest: r === latest,
          },
        ]
  })

  const days: TrendDay[] = []
  // The local date of the run the last day belongs to, kept rather than worked out
  // again from its point on every pass; null when that point has none.
  let runDate: string | null = null
  for (const point of points) {
    const date = localDateOf(point)
    const current = days.at(-1)
    if (current !== undefined && date !== null && runDate === date) {
      current.earlier.push(current.point)
      current.point = point
    } else {
      days.push({ point, earlier: [] })
      runDate = date
    }
  }
  const drawn = days.map((d) => d.point)

  // What each other day's own card said of its point, and what the latest's band says
  // of it, as it is drawn. A day, not a reading (review of
  // #262): the point the reader sees, so the latest's own day is never an "other
  // day", and a retake hidden inside a day is never counted as one.
  const band = canBeCalledUsual(stat) ? usualRangeOf(metric, stat) : null
  const disagreeing =
    band === null
      ? 0
      : days.slice(0, -1).filter(({ point }) => {
          const record = theirs.find((r) => r.id === point.id)
          const flaggedThen = record === undefined ? null : flaggedOnCard(record, theirs, metric)
          return flaggedThen !== null && flaggedThen !== flaggedIn(band, point.value)
        }).length

  const first = points[0]
  const refusedAt = (r: SessionRecord): boolean => unusableReason(r.vitals) !== null
  // The stretch the chart spans: from its first point to the latest, so a
  // refusal counts only where the reader would expect a point for it, whichever
  // metric is shown. A lone point that is the latest has no stretch, and looks
  // back instead, to the usable check-in before it or to the start — a first
  // week of failed captures is exactly when the chart must not be silent.
  const lone = points.length === 1 && first?.latest === true
  const earlier = lone ? usable.filter((r) => r.capturedAt < latest.capturedAt).at(-1) : undefined
  const inStretch = (r: SessionRecord): boolean =>
    first !== undefined &&
    r.capturedAt <= latest.capturedAt &&
    (lone
      ? earlier === undefined || r.capturedAt > earlier.capturedAt
      : r.capturedAt >= first.capturedAt)

  return {
    metric,
    points,
    days,
    daysWithMore: days.filter((d) => d.earlier.length > 0).length,
    usual: canBeCalledUsual(stat) ? stat.mean : null,
    usualRange: band,
    usualWithheld,
    usualReadings: stat?.n ?? 0,
    latestMeasured: read(latest.vitals) !== null,
    seededPoints: drawn.filter((p) => p.seeded).length,
    unreadZonePoints: drawn.filter((p) => zoneUnreadable(p.timeZone)).length,
    checkIns: usable.filter(
      (r) => first !== undefined && r.capturedAt >= first.capturedAt && inStretch(r),
    ).length,
    refused: theirs.filter((r) => refusedAt(r) && inStretch(r)).length,
    refusedSince: theirs.filter((r) => refusedAt(r) && r.capturedAt > latest.capturedAt).length,
    disagreeing,
  }
}

/**
 * Round values for a chart's value axis covering [lo, hi]: the smallest step
 * of 1, 2 or 5 × 10^k that leaves at most five, so a narrow range still gets
 * three or more to read a point against. Rounding the step *up* to the next
 * round number instead left breathing (14–19) with one tick and an HRV of 24
 * under the lowest (KV-4, seen on screen). Here, not in the renderer, so the
 * caregiver's client draws the same axis.
 *
 * Three to five is the aim. When no step gives that, the most that still
 * gives three or more — six or seven — rather than two: a range where step 2
 * gave six jumped straight to step 5 and two ticks, which was the demo's own
 * pulse axis ([70, 75] where it had been [68 … 76]) and about one plausible
 * pulse baseline in twelve (review of #168).
 */
export function axisTicks(lo: number, hi: number, minStep = 0): number[] {
  if (!(hi > lo)) return [lo]
  // `minStep`: no finer than the values are quoted (KV-165).
  const mag = Math.max(minStep, 10 ** Math.floor(Math.log10((hi - lo) / 5)))
  const steps = [1, 2, 5, 10, 20].map((m) => m * mag)
  const count = (s: number): number => Math.floor(hi / s) - Math.ceil(lo / s) + 1
  const step =
    steps.find((s) => count(s) >= 3 && count(s) <= 5) ??
    [...steps].reverse().find((s) => count(s) >= 3) ??
    steps.find((s) => count(s) <= 5) ??
    20 * mag
  const ticks: number[] = []
  for (let i = Math.ceil(lo / step); i * step <= hi; i++) ticks.push(Number((i * step).toFixed(10)))
  return ticks
}

/**
 * Every reading is quoted in whole units (`readingText`), so an axis at 12.5
 * and 13.5 claims a precision no reading has — seen on a lone breathing
 * reading of 13 (KV-165).
 */
const TICK_STEP_MIN = 1
/**
 * The narrowest the value axis may be: three whole-unit ticks at least, so a
 * lone point, or a steady run with no usual yet, still has numbers to be read
 * against. A drawing constant, not a scoring one.
 */
const SPAN_MIN = 3

/** The value axis of a chart: its extent and the ticks drawn on it. */
export interface TrendScale {
  lo: number
  hi: number
  ticks: number[]
}

/**
 * How far up and down the chart reaches (KV-165).
 *
 * Scaled to the window's own points alone, a calm fortnight — pulse 71 to 74
 * around a usual of 72, where nothing fires until about 3 bpm out — filled the
 * plot top to bottom: a mountain range above a card saying "A normal day for
 * them". That is the amber-versus-red argument made in pixels. So the axis is
 * never narrower than the band, where the rules flag nothing:
 * a change is drawn as large as the rules find it, not as large as the window
 * happens to be. Before there is a usual, `narrowestRangeAround` the points'
 * own mean, so a building baseline is not drawn louder than a mature one: for
 * pulse and breathing the rules' smallest spread, about ±4%; for HRV, whose
 * rule is a fraction of the usual already, ±25%. HRV's range has no top, so it
 * reaches as far above the centre as below it.
 *
 * Null for a trend with no points, where there is nothing to scale: an HRV
 * never measured once gave an axis from -1.5 to 1.5 ms (review of #168). Said
 * here rather than left to the renderer's own check, since the caregiver's
 * client draws from this and inherits no such check.
 *
 * Here, not in the renderer, as `axisTicks` is: the caregiver's client draws
 * the same picture.
 */
export function trendScale(trend: Trend): TrendScale | null {
  if (trend.points.length === 0) return null
  const values = [...trend.points.map((p) => p.value), ...(trend.usual === null ? [] : [trend.usual])]
  const centre = trend.usual ?? values.reduce((sum, v) => sum + v, 0) / values.length
  const range = trend.usualRange ?? narrowestRangeAround(trend.metric, centre)
  const reach =
    range === null ? values : [...values, range.low, range.high ?? centre + (centre - range.low)]
  let lo = Math.min(...reach)
  let hi = Math.max(...reach)
  const pad = (hi - lo) * 0.15
  lo -= pad
  hi += pad
  if (hi - lo < SPAN_MIN) {
    const mid = (lo + hi) / 2
    lo = mid - SPAN_MIN / 2
    hi = mid + SPAN_MIN / 2
  }
  return { lo, hi, ticks: axisTicks(lo, hi, TICK_STEP_MIN) }
}

/**
 * The band's label: "pulse not flagged between 67 and 75 bpm", or for HRV
 * "HRV not flagged at 26 ms or above". Null with no band (review of #168).
 *
 * **Not "usual".** The line beside it already spends that word on the mean,
 * and spending it again on the span reads as a contradiction rather than a
 * distinction — the argument `NO_SPREAD_TO_REPORT` makes for the cards. And
 * for HRV it would be false: nothing fires above the band's floor, so an HRV
 * of 500 is inside it, and "usual" would claim evidence the app does not have.
 * "Not flagged" is exactly what the band is.
 *
 * **Rounded inward**, not by `readingText`: rounded to nearest, an edge lands
 * on the wrong side of the rule as often as the right one, and the demo's key
 * named 76 bpm as inside while a card said 76 was above usual. Inward, every
 * number it names is one no rule fires on; the drawn band may be a hair wider
 * than the words, never the other way.
 */
export function bandLabel(trend: Trend): string | null {
  const range = trend.usualRange
  if (range === null) return null
  const name = METRIC_NAME[trend.metric]
  const unit = READING_UNIT[trend.metric]
  const low = Math.ceil(range.low)
  return range.high === null
    ? `${name} not flagged at ${low} ${unit} or above`
    : `${name} not flagged between ${low} and ${Math.floor(range.high)} ${unit}`
}

const capitalise = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1)

/**
 * What the chart is of: "Pulse, bpm, over the last 12 check-ins.", or, when
 * some did not measure it, "HRV, ms: 3 readings over the last 14 check-ins."
 * Readings and check-ins are counted apart, since they differ whenever a
 * metric goes unmeasured, and "at the latest check-in" is said only when the
 * one reading is the latest's (review of #162). Named and unit'd as the card's
 * readings row names them.
 *
 * "The last" and "the latest" are said only while they are true of every
 * check-in, not just the usable ones: with a refusal in the stretch or after
 * it, the last 5 usable check-ins are not the last 5, and the note under the
 * title says the newest could not be used (second review of #162). The count
 * is then of the check-ins that could be used, and says so.
 */
export function trendTitle(trend: Trend): string {
  const n = trend.points.length
  const k = trend.checkIns
  const what = `${READING_LABEL[trend.metric]}, ${READING_UNIT[trend.metric]}`
  if (n === 1 && trend.points[0]?.latest === true) {
    return trend.refusedSince === 0
      ? `${what}, at the latest check-in.`
      : `${what}, at the latest check-in that could be used.`
  }
  const span =
    trend.refused === 0 && trend.refusedSince === 0
      ? `the last ${k} check-ins`
      : `${k} check-ins that could be used`
  if (n === k) return `${what}, over ${span}.`
  return `${what}: ${n} reading${n === 1 ? '' : 's'} over ${span}.`
}

/**
 * "their usual 72 bpm" — the line's own label, rounded by `readingText` as
 * every reading and every rule's quote is, so it quotes the number the card
 * beside it quotes. In the chart's unit, not the rules' prose one: the point
 * beside it reads "15 br/min", and a key saying "breaths/min" was the drift
 * the first review of #162 was about.
 */
export function usualLabel(trend: Trend): string | null {
  return trend.usual === null
    ? null
    : `their usual ${readingText(trend.usual)} ${READING_UNIT[trend.metric]}`
}

/**
 * The sentences under the chart, in the order a caregiver needs them.
 *
 * First whether the newest point is their newest check-in, then whether there
 * is a usual at all: a trend over a baseline still being
 * learned must say so on the chart (#17), and it is said per metric, since
 * HRV routinely has fewer readings than pulse. Then what the points are not:
 * the latest check-in when it did not measure this, seeded days, check-ins
 * that could not be used. No relative time words beyond "latest", which is
 * what the chart is drawn for (KV-93).
 */
/**
 * What the hover says of a day's other readings (KV-170), or null for a day of one: in
 * core, as every sentence the chart says is, so #42's client says the same.
 */
export function earlierThatDay(day: TrendDay, metric: ComparedMetric): string | null {
  if (day.earlier.length === 0) return null
  const values = day.earlier.map((p) => readingText(p.value)).join(', ')
  return `Earlier that day: ${values} ${READING_UNIT[metric]}`
}

/**
 * What the table says beside a reading on a day of several, for the one the line goes
 * through (review of #262).
 */
export const ON_THE_LINE = 'on the line'

export function trendNotes(trend: Trend): string[] {
  const name = METRIC_NAME[trend.metric]
  const notes: string[] = []
  // First, since the chart is read before the cards: its newest point is not
  // their newest check-in (review of #162).
  if (trend.refusedSince > 0) {
    // With nothing drawn there is no point to be the earlier one.
    const then = trend.points.length > 0 ? ', so the latest point here is an earlier one.' : '.'
    notes.push(
      trend.refusedSince === 1
        ? `The most recent check-in could not be used${then}`
        : `The ${trend.refusedSince} most recent check-ins could not be used${then}`,
    )
  }
  if (trend.usualWithheld !== null) {
    const why =
      trend.usualWithheld === 'not-all-here'
        ? 'this phone may not have every check-in the latest was compared with.'
        : 'the latest check-in was compared by a different version of the rules from the one ' +
          'in this app.'
    // Its card says nothing of a reading it did not take, which is said below (review of #322).
    const found = trend.latestMeasured ? ' Its card says what was found.' : ''
    notes.push(`No usual is drawn here: ${why}${found}`)
  } else if (trend.usual === null) {
    notes.push(
      `No usual for ${name} yet — ${trend.usualReadings} of the ${MIN_BASELINE_SESSIONS} ` +
        'readings needed, so there is no line to compare with.',
    )
  }
  if (!trend.latestMeasured) {
    notes.push(`${capitalise(name)} was not measured at the latest check-in.`)
  }
  // The line and band are the latest's; every other point was scored against
  // the check-ins before its own day. Seen on the demo: a day whose card said
  // "above usual" sat inside today's band (KV-165, on screen). Said only when a
  // day on this chart actually disagrees, with the count, like every note here
  // (review of #168). Considered and not taken: always saying it, as a sentence
  // learned once rather than one that comes and goes — but a standing caveat
  // on every mature chart says nothing about this one.
  if (trend.disagreeing > 0) {
    notes.push(
      trend.disagreeing === 1
        ? 'The line and band are as of the latest check-in. 1 other day was compared with the ' +
            'check-ins before it, and its card says otherwise.'
        : `The line and band are as of the latest check-in. ${trend.disagreeing} other days ` +
            'were compared with the check-ins before them, and their cards say otherwise.',
    )
  }
  // One point a day is drawn (KV-170): said, so a day of several readings is not
  // taken for a day of one, and so the reader knows where the rest are.
  if (trend.daysWithMore > 0) {
    notes.push(
      trend.daysWithMore === 1
        ? 'On 1 day here there was more than one check-in. The line goes through the ' +
            'latest of that day; the table lists every one.'
        : `On ${trend.daysWithMore} days here there was more than one check-in. The line ` +
            'goes through the latest of each day; the table lists every one.',
    )
  }
  // A date the chart shows may be a day out (KV-166): said with the count, as every
  // note here is.
  if (trend.unreadZonePoints > 0) {
    notes.push(
      trend.unreadZonePoints === 1
        ? '1 point here is dated in your time zone: the time zone it was taken in could ' +
            'not be read.'
        : `${trend.unreadZonePoints} points here are dated in your time zone: the time ` +
            'zone they were taken in could not be read.',
    )
  }
  // Only ever every point (KV-252): a person's records are picked by `recordsOf`, so a
  // seeded day is the demo's and the demo has no real check-in: the store refuses one
  // (review of #263). A count of some seeded among measured had no list that could
  // reach it, and a file the store did not write gets no note rather than a wrong one.
  // Against what is drawn, as `seededPoints` is: a seeded day of two readings is one
  // point (KV-170).
  if (trend.seededPoints > 0 && trend.seededPoints === trend.days.length) {
    notes.push('Every point here is seeded demo data, not measured.')
  }
  if (trend.refused > 0) {
    // A lone point has no stretch to speak of: the refusals were before it.
    const where =
      trend.points.length === 1 && trend.points[0]?.latest === true ? 'before it' : 'over this stretch'
    notes.push(
      trend.refused === 1
        ? `1 check-in ${where} could not be used, so it is not shown.`
        : `${trend.refused} check-ins ${where} could not be used, so they are not shown.`,
    )
  }
  return notes
}
