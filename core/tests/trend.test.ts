import { describe, expect, it } from 'vitest'
import { BASELINE_WINDOW_SESSIONS, computeBaseline } from '@kinvue/core/baseline'
import { BASELINE_RULE_IDS, flaggedIn, scoreSession } from '@kinvue/core/scoring'
import {
  axisTicks,
  earlierThatDay,
  trendNotes,
  trendOf,
  trendScale,
  trendTitle,
  usualLabel,
  bandLabel,
} from '@kinvue/core/trend'
import type { SessionRecord } from '@kinvue/core/session/types'
import { DEMO_PERSON_ID, seedDemoHistory, withSeededVerdicts } from '@kinvue/core/seed/persona'
import { history, seededHistory, session } from './helpers'

/** Words that say when relative to now (KV-93); the chart is drawn for "the latest". */
const RELATIVE_TIME =
  /\b(today|tonight|tomorrow|yesterday|last night|this (morning|afternoon|evening|week)|right now|currently|earlier)\b/i

const P = 'test-person'
const latest = (over: Parameters<typeof session>[0] = {}): SessionRecord =>
  session({ id: 'latest', capturedAt: '2026-10-01T09:00:00.000Z', ...over })
const refused = (id: string, capturedAt: string): SessionRecord =>
  session({ id, capturedAt, vitals: { confidence: 0.2 } })

describe('trendOf: one metric over the baseline window (KV-4)', () => {
  it('draws the window the latest check-in was scored against, and marks it', () => {
    const prior = history(5, { pulseRateBpm: 70 })
    const trend = trendOf([...prior, latest({ vitals: { pulseRateBpm: 90 } })], P, 'pulse')
    expect(trend?.points.map((p) => p.id)).toEqual([...prior.map((p) => p.id), 'latest'])
    expect(trend?.points.filter((p) => p.latest).map((p) => p.id)).toEqual(['latest'])
    expect(trend?.points.at(-1)?.value).toBe(90)
  })

  it('draws the usual the scorer compared with, not a second opinion', () => {
    const prior = [72, 78, 69, 81, 75].map((pulse, i) =>
      session({ id: `p-${i}`, capturedAt: `2026-09-0${i + 1}T09:00:00.000Z`, vitals: { pulseRateBpm: pulse } }),
    )
    const now = latest({ vitals: { pulseRateBpm: 110 } })
    const trend = trendOf([...prior, now], P, 'pulse')
    expect(trend?.usual).toBe(computeBaseline(prior).pulseRateBpm?.mean)
    // The card's own rule quotes the same number the line is labelled with.
    const fired = scoreSession(now, prior).firedRules.find((r) => r.id === 'pulse-elevated')
    expect(fired?.explanation).toContain(`usual ${usualLabel(trend!)?.replace('their usual ', '')}.`)
  })

  it('holds the same window the baseline does, fourteen usable check-ins back', () => {
    const prior = history(BASELINE_WINDOW_SESSIONS + 6)
    const trend = trendOf([...prior, latest()], P, 'pulse')
    expect(trend?.points.length).toBe(BASELINE_WINDOW_SESSIONS + 1)
    expect(trend?.points[0]?.id).toBe(prior[6]?.id)
  })

  it('draws no usual where the card would not quote one, and says so on the chart (#17)', () => {
    // HRV measured twice before: pulse has a usual, HRV does not.
    const prior = history(5).map((r, i) => ({ ...r, vitals: { ...r.vitals, hrvRmssdMs: i < 2 ? 40 : null } }))
    const records = [...prior, latest()]
    expect(trendOf(records, P, 'pulse')?.usual).not.toBeNull()
    const hrv = trendOf(records, P, 'hrv')
    expect(hrv?.usual).toBeNull()
    expect(hrv?.usualReadings).toBe(2)
    expect(hrv && usualLabel(hrv)).toBeNull()
    expect(hrv && trendNotes(hrv)[0]).toBe(
      'No usual for HRV yet — 2 of the 3 readings needed, so there is no line to compare with.',
    )
    // Still learning altogether: nothing to compare with for any metric.
    expect(trendOf([...history(2), latest()], P, 'pulse')?.usual).toBeNull()
  })

  it('leaves off check-ins it could not use, and says how many', () => {
    const prior = history(4)
    const records = [
      refused('r-old', '2026-08-01T09:00:00.000Z'), // before the window: not counted
      ...prior,
      refused('r-1', '2026-09-02T12:00:00.000Z'),
      refused('r-2', '2026-09-30T09:00:00.000Z'),
      latest(),
    ]
    const trend = trendOf(records, P, 'pulse')
    expect(trend?.points.map((p) => p.id)).not.toContain('r-1')
    expect(trend?.refused).toBe(2)
    expect(trend && trendNotes(trend)).toContain(
      '2 check-ins over this stretch could not be used, so they are not shown.',
    )
    // A refused capture after the latest usable one is not "the latest".
    const after = trendOf([...records, refused('r-3', '2026-10-02T09:00:00.000Z')], P, 'pulse')
    expect(after?.points.at(-1)?.id).toBe('latest')
  })

  it('says when the latest check-in did not measure this metric, rather than drawing a zero', () => {
    const trend = trendOf([...history(5), latest({ vitals: { hrvRmssdMs: null } })], P, 'hrv')
    expect(trend?.latestMeasured).toBe(false)
    expect(trend?.points.some((p) => p.latest)).toBe(false)
    expect(trend?.points.every((p) => p.value > 0)).toBe(true)
    expect(trend && trendNotes(trend)).toContain('HRV was not measured at the latest check-in.')
  })

  it('reads seeded days as the demo’s, whoever they were written under (KV-252)', () => {
    // Seeded before KV-18 under a real person's id, as the file can still hold them:
    // not theirs, so not on their chart, and nothing on it is said to be seeded.
    const real = trendOf([...seededHistory(4), ...history(2), latest()], P, 'pulse')!
    expect(real.points.map((p) => p.id)).toEqual(['h-0', 'h-1', 'latest'])
    expect(real.seededPoints).toBe(0)
    expect(trendNotes(real).join(' ')).not.toMatch(/seeded/)
    // The demo's own: the same days as the file holds them and as the store lists them.
    const asStored = trendOf(seededHistory(6), DEMO_PERSON_ID, 'pulse')!
    const asListed = trendOf(
      seededHistory(6).map((r) => ({ ...r, personId: DEMO_PERSON_ID })),
      DEMO_PERSON_ID,
      'pulse',
    )!
    for (const demo of [asStored, asListed]) {
      expect(demo.points).toHaveLength(6)
      expect(demo.points.every((p) => p.seeded)).toBe(true)
      expect(demo.seededPoints).toBe(6)
      expect(trendNotes(demo)).toContain('Every point here is seeded demo data, not measured.')
    }
  })

  it('reads only this person, and nothing with no usable check-in', () => {
    const others = history(5).map((r) => ({ ...r, personId: 'someone-else' }))
    expect(trendOf(others, P, 'pulse')).toBeNull()
    expect(trendOf([refused('r', '2026-09-01T09:00:00.000Z')], P, 'pulse')).toBeNull()
    expect(trendOf([...others, latest()], P, 'pulse')?.points.map((p) => p.id)).toEqual(['latest'])
  })

  it('carries each point’s own zone, and none it does not have', () => {
    const zoned = latest({ timeZone: 'Europe/London' })
    expect(trendOf([zoned], P, 'pulse')?.points[0]?.timeZone).toBe('Europe/London')
    const { timeZone: _none, ...unzoned } = latest()
    expect(trendOf([unzoned], P, 'pulse')?.points[0]).not.toHaveProperty('timeZone')
  })
})

describe('what the chart says (KV-4)', () => {
  it('names what is plotted, the count and the unit', () => {
    const trend = trendOf([...history(5), latest()], P, 'breathing')
    expect(trend && trendTitle(trend)).toBe('Breathing, br/min, over the last 6 check-ins.')
    // The key names the unit the points beside it are labelled in.
    expect(trend && usualLabel(trend)).toMatch(/^their usual \d+ br\/min$/)
    const one = trendOf([latest()], P, 'pulse')
    expect(one && trendTitle(one)).toBe('Pulse, bpm, at the latest check-in.')
  })

  it('says nothing relative to now', () => {
    const records = [...seededHistory(3), refused('r', '2026-09-01T12:00:00.000Z'), ...history(1), latest({ vitals: { hrvRmssdMs: null } })]
    for (const metric of ['pulse', 'breathing', 'hrv'] as const) {
      const trend = trendOf(records, P, metric)
      expect(trend).not.toBeNull()
      if (trend === null) continue
      for (const line of [trendTitle(trend), usualLabel(trend) ?? '', ...trendNotes(trend)]) {
        expect(line).not.toMatch(RELATIVE_TIME)
      }
    }
  })
})

describe('axisTicks: round values to read a point against (KV-4)', () => {
  it('gives a narrow range three or more ticks — the two seen on screen with one or two', () => {
    // Breathing 14–19 around a usual of 15, padded as the chart pads it.
    expect(axisTicks(13.25, 19.75)).toEqual([14, 16, 18])
    // HRV 24–38 around 34: 24 now sits beside a tick, not under the lowest.
    expect(axisTicks(21.9, 40.1)).toEqual([25, 30, 35, 40])
  })

  it('never gives fewer than three on the demo pulse axis, which once had two (review of #168)', () => {
    const demo = withSeededVerdicts(seedDemoHistory(undefined, new Date('2026-09-30T12:00:00.000Z')))
    const { ticks } = trendScale(trendOf(demo, DEMO_PERSON_ID, 'pulse')!)!
    expect(ticks.length).toBeGreaterThanOrEqual(3)
    // The axis that once came out [70, 75]: six at step 2 beats two at step 5.
    expect(axisTicks(65.51, 76.86, 1)).toEqual([66, 68, 70, 72, 74, 76])
  })

  it('gives at least three whole-number ticks, and at most seven, across plausible pulse baselines', () => {
    // The sweep that found one baseline in twelve on two ticks.
    for (let mean = 55; mean <= 100; mean += 0.7) {
      for (let sd = 1.2; sd <= 5; sd += 0.13) {
        const lo = mean - 2 * sd - 1.5
        const hi = mean + 2 * sd + 1.5
        const n = axisTicks(lo, hi, 1).length
        expect(n >= 3 && n <= 7, `${lo.toFixed(2)}–${hi.toFixed(2)}: ${n}`).toBe(true)
      }
    }
  })

  it('never gives more than five, at any scale', () => {
    for (const [lo, hi] of [[0, 1], [60, 110], [0.2, 0.9], [0, 1000], [71.5, 72.5]] as const) {
      const ticks = axisTicks(lo, hi)
      expect(ticks.length, `${lo}–${hi}`).toBeGreaterThanOrEqual(2)
      expect(ticks.length, `${lo}–${hi}`).toBeLessThanOrEqual(5)
      for (const t of ticks) expect(t >= lo && t <= hi, `${t} in ${lo}–${hi}`).toBe(true)
    }
  })

  it('keeps decimal ticks clean', () => {
    expect(axisTicks(0.2, 0.9)).toEqual([0.2, 0.4, 0.6, 0.8])
  })

  it('does not loop on an empty range', () => {
    expect(axisTicks(5, 5)).toEqual([5])
  })
})

describe('what the chart spans, and says about it (review of #162)', () => {
  const day = (d: number, over: Parameters<typeof session>[0] = {}): SessionRecord =>
    session({ id: `d-${d}`, capturedAt: new Date(Date.UTC(2026, 8, d, 9)).toISOString(), ...over })

  it('counts refusals over the stretch drawn, not the window behind it (finding 2)', () => {
    // 14 usable check-ins Sep 1–14, HRV on Sep 13–14 only; refusals Sep 2 and 3.
    const usable = Array.from({ length: 14 }, (_, i) =>
      day(i + 1, { vitals: { hrvRmssdMs: i >= 12 ? 40 : null } }),
    )
    const records = [
      ...usable,
      refused('r-2', '2026-09-02T12:00:00.000Z'),
      refused('r-3', '2026-09-03T12:00:00.000Z'),
      latest({ vitals: { hrvRmssdMs: 38 } }),
    ]
    const hrv = trendOf(records, P, 'hrv')
    expect(hrv?.points[0]?.capturedAt.slice(0, 10)).toBe('2026-09-13')
    expect(hrv?.refused).toBe(0)
    // On Pulse, where Sep 1 is drawn, the same two are in the stretch.
    expect(trendOf(records, P, 'pulse')?.refused).toBe(2)
  })

  it('counts readings and check-ins apart, and never claims the latest for an older reading (finding 3)', () => {
    // Three usable check-ins, HRV on the first only; the latest measured none.
    const records = [
      day(1, { vitals: { hrvRmssdMs: 40 } }),
      day(2, { vitals: { hrvRmssdMs: null } }),
      day(3, { vitals: { hrvRmssdMs: null } }),
      latest({ vitals: { hrvRmssdMs: null } }),
    ]
    const hrv = trendOf(records, P, 'hrv')
    expect(hrv && trendTitle(hrv)).toBe('HRV, ms: 1 reading over the last 4 check-ins.')
    expect(hrv && trendNotes(hrv)).toContain('HRV was not measured at the latest check-in.')
    // Fourteen check-ins, HRV on three of them.
    const sparse = Array.from({ length: 13 }, (_, i) =>
      day(i + 1, { vitals: { hrvRmssdMs: i >= 11 ? 40 : null } }),
    )
    // Consecutive readings: as many readings as check-ins, so said once.
    const three = trendOf([...sparse, latest()], P, 'hrv')
    expect(three && trendTitle(three)).toBe('HRV, ms, over the last 3 check-ins.')
    const wide = [...sparse.map((r, i) => (i === 0 ? { ...r, vitals: { ...r.vitals, hrvRmssdMs: 40 } } : r)), latest()]
    const spanned = trendOf(wide, P, 'hrv')
    expect(spanned && trendTitle(spanned)).toBe('HRV, ms: 4 readings over the last 14 check-ins.')
  })

  it('says, under a lone first point, that the check-ins before it could not be used (finding 4)', () => {
    const records = [
      refused('r-28', '2026-09-28T09:00:00.000Z'),
      refused('r-29', '2026-09-29T09:00:00.000Z'),
      refused('r-30', '2026-09-30T09:00:00.000Z'),
      latest(),
    ]
    const trend = trendOf(records, P, 'pulse')
    expect(trend?.refused).toBe(3)
    expect(trend && trendNotes(trend)).toContain(
      '3 check-ins before it could not be used, so they are not shown.',
    )
    expect(trend && trendTitle(trend)).toBe('Pulse, bpm, at the latest check-in.')
  })

  it('says first when the newest check-in could not be used (design B)', () => {
    const records = [...history(4), latest(), refused('r-new', '2026-10-02T09:00:00.000Z')]
    const trend = trendOf(records, P, 'pulse')
    expect(trend?.refusedSince).toBe(1)
    expect(trend && trendNotes(trend)[0]).toBe(
      'The most recent check-in could not be used, so the latest point here is an earlier one.',
    )
    const two = trendOf([...records, refused('r-newer', '2026-10-03T09:00:00.000Z')], P, 'pulse')
    expect(two && trendNotes(two)[0]).toMatch(/^The 2 most recent check-ins could not be used/)
    // And not counted as "over this stretch" too.
    expect(two?.refused).toBe(0)
  })

  it('says "latest" and "the last" only while no check-in in or after the stretch was refused (second review of #162)', () => {
    // Refused Sep 28, usable Oct 1, refused Oct 2: the one point is not the latest check-in.
    const lone = trendOf(
      [refused('r-28', '2026-09-28T09:00:00.000Z'), latest(), refused('r-new', '2026-10-02T09:00:00.000Z')],
      P,
      'pulse',
    )
    expect(lone && trendTitle(lone)).toBe('Pulse, bpm, at the latest check-in that could be used.')
    expect(lone && trendNotes(lone)[0]).toMatch(/^The most recent check-in could not be used/)

    // Five usable, two refused among them: not "the last 5".
    const five = [...history(4), latest()]
    const within = trendOf(
      [...five, refused('r-2', '2026-09-02T12:00:00.000Z'), refused('r-3', '2026-09-03T12:00:00.000Z')],
      P,
      'pulse',
    )
    expect(within && trendTitle(within)).toBe('Pulse, bpm, over 5 check-ins that could be used.')
    const after = trendOf([...five, refused('r-new', '2026-10-02T09:00:00.000Z')], P, 'pulse')
    expect(after && trendTitle(after)).toBe('Pulse, bpm, over 5 check-ins that could be used.')
    // Readings counted apart still read the same way.
    const sparse = trendOf(
      [...history(3), day(4, { vitals: { pulseRateBpm: null } }), latest(), refused('r-new', '2026-10-02T09:00:00.000Z')],
      P,
      'pulse',
    )
    expect(sparse && trendTitle(sparse)).toBe('Pulse, bpm: 4 readings over 5 check-ins that could be used.')
    // Nothing refused: unchanged.
    expect(trendTitle(trendOf(five, P, 'pulse')!)).toBe('Pulse, bpm, over the last 5 check-ins.')
  })
})

describe('how far the chart reaches, and the not-flagged band on it (KV-165)', () => {
  const pulses = (values: number[]): SessionRecord[] =>
    values.map((pulse, i) =>
      session({ id: `p-${i}`, capturedAt: new Date(Date.UTC(2026, 8, i + 1, 9)).toISOString(), vitals: { pulseRateBpm: pulse } }),
    )

  it('draws a calm fortnight calm: the readings do not fill the plot', () => {
    // 71–74 around a usual of 72, where nothing fires: once a mountain range.
    const trend = trendOf([...pulses([71, 72, 73, 72, 74, 71, 73]), latest({ vitals: { pulseRateBpm: 72 } })], P, 'pulse')!
    expect(trend.usualRange).not.toBeNull()
    const { lo, hi } = trendScale(trend)!
    const values = trend.points.map((p) => p.value)
    expect((Math.max(...values) - Math.min(...values)) / (hi - lo)).toBeLessThan(0.5)
  })

  it('always reaches their whole usual range, so a point outside it is drawn outside it', () => {
    const trend = trendOf([...pulses([72, 78, 69, 81, 75]), latest({ vitals: { pulseRateBpm: 95 } })], P, 'pulse')!
    const { low, high } = trend.usualRange!
    const { lo, hi } = trendScale(trend)!
    expect(lo).toBeLessThanOrEqual(low)
    expect(hi).toBeGreaterThanOrEqual(high!)
    expect(95).toBeGreaterThan(high!)
    expect(bandLabel(trend)).toMatch(/^pulse not flagged between \d+ and \d+ bpm$/)
  })

  it('draws no range without a usual, and still does not shout while it is learning', () => {
    const trend = trendOf([...pulses([71, 74]), latest({ vitals: { pulseRateBpm: 72 } })], P, 'pulse')!
    expect(trend.usual).toBeNull()
    expect(trend.usualRange).toBeNull()
    expect(bandLabel(trend)).toBeNull()
    const { lo, hi } = trendScale(trend)!
    expect(3 / (hi - lo)).toBeLessThan(0.6)
  })

  it('never ticks finer than the whole units readings are quoted in', () => {
    // A lone breathing reading of 13 drew 12.5 and 13.5 (seen testing #167).
    const trend = trendOf([latest({ vitals: { breathingRateBrpm: 13 } })], P, 'breathing')!
    const { ticks } = trendScale(trend)!
    expect(ticks.length).toBeGreaterThanOrEqual(3)
    for (const t of ticks) expect(Number.isInteger(t), `${t}`).toBe(true)
  })

  it('gives HRV a range with no top, reaching as far above the usual as below', () => {
    const trend = trendOf([...history(5), latest()], P, 'hrv')!
    const range = trend.usualRange!
    expect(range.high).toBeNull()
    expect(bandLabel(trend)).toMatch(/^HRV not flagged at \d+ ms or above$/)
    const { hi } = trendScale(trend)!
    expect(hi).toBeGreaterThanOrEqual(trend.usual! + (trend.usual! - range.low))
  })

  it('counts the days whose own card disagrees with the band, as their verdicts say (seen on the demo)', () => {
    // The seeded demo: a day whose own card said "above usual" sits inside the
    // band the latest check-in was compared with, since the spread has grown.
    // Counted here from the verdicts themselves, independently of `trendOf`.
    const demo = withSeededVerdicts(seedDemoHistory(undefined, new Date('2026-09-30T12:00:00.000Z')))
    const trend = trendOf(demo, DEMO_PERSON_ID, 'pulse')!
    const band = trend.usualRange!
    const fromVerdicts = trend.points.filter((p) => {
      if (p.latest) return false
      const record = demo.find((r) => r.id === p.id)!
      const flaggedThen =
        record.assessment?.firedRules.some((f) => f.id === 'pulse-elevated' || f.id === 'pulse-low') === true
      return flaggedThen !== flaggedIn(band, p.value)
    }).length
    expect(fromVerdicts).toBeGreaterThan(0)
    expect(trend.disagreeing).toBe(fromVerdicts)
    expect(trendNotes(trend)).toContain(
      fromVerdicts === 1
        ? 'The line and band are as of the latest check-in. 1 other day was compared with the ' +
            'check-ins before it, and its card says otherwise.'
        : `The line and band are as of the latest check-in. ${fromVerdicts} other days ` +
            'were compared with the check-ins before them, and their cards say otherwise.',
    )
  })

  it('goes by what a card says, whatever has been deleted since (review of #322)', () => {
    const pulses = [70, 71, 69, 90, 91, 70, 71, 78, 70, 71]
    const records: SessionRecord[] = []
    for (const [i, r] of history(10).entries()) {
      const record = { ...r, vitals: { ...r.vitals, pulseRateBpm: pulses[i]! } }
      records.push({ ...record, assessment: scoreSession(record, records) })
    }
    // 78 was inside a usual the two high days had widened; without them it would not be.
    expect(records[7]!.assessment!.firedRules).toEqual([])
    const left = records.filter((_, i) => i !== 3 && i !== 4)
    expect(scoreSession(records[7]!, left.slice(0, 5)).firedRules.map((f) => f.id)).toContain('pulse-elevated')
    const trend = trendOf(left, P, 'pulse')!
    const fromCards = left.slice(0, -1).filter(
      (r) =>
        r.assessment!.firedRules.some((f) => f.id === 'pulse-elevated' || f.id === 'pulse-low') !==
        flaggedIn(trend.usualRange!, r.vitals.pulseRateBpm!),
    ).length
    expect(trend.disagreeing).toBe(fromCards)
  })

  it('says nothing of the kind when no card on the chart disagrees (review of #168)', () => {
    // A steady history: every day inside its own range and today's alike.
    const steady = trendOf([...history(6), latest()], P, 'pulse')!
    expect(steady.usualRange).not.toBeNull()
    expect(steady.disagreeing).toBe(0)
    expect(trendNotes(steady).some((n) => n.startsWith('The line and band'))).toBe(false)
  })

  it('says nothing of the kind over a lone point, or with no band', () => {
    const lone = trendOf([latest()], P, 'pulse')!
    const learning = trendOf([...history(1), latest()], P, 'pulse')!
    for (const t of [lone, learning]) {
      expect(trendNotes(t).some((n) => n.startsWith('The line and band'))).toBe(false)
    }
  })

  it('names only numbers no rule fires on, rounded inward (review of #168)', () => {
    // On the demo, rounded to nearest, the key named 76 bpm, 13 and 17 br/min and
    // 25 ms — each of which fires a rule against the same history.
    const COMPARISON = new Set<string>(BASELINE_RULE_IDS)
    const demo = withSeededVerdicts(seedDemoHistory(undefined, new Date('2026-09-30T12:00:00.000Z')))
    const latest = [...demo].sort((a, b) => a.capturedAt.localeCompare(b.capturedAt)).at(-1)!
    const before = demo.filter((r) => r.capturedAt < latest.capturedAt)
    const field = { pulse: 'pulseRateBpm', breathing: 'breathingRateBrpm', hrv: 'hrvRmssdMs' } as const
    for (const metric of ['pulse', 'breathing', 'hrv'] as const) {
      const trend = trendOf(demo, DEMO_PERSON_ID, metric)!
      const label = bandLabel(trend)!
      const named = (label.match(/\d+/g) ?? []).map(Number)
      expect(named.length, label).toBe(trend.usualRange!.high === null ? 1 : 2)
      for (const value of named) {
        const probe = { ...session({ vitals: { [field[metric]]: value } }), personId: DEMO_PERSON_ID }
        const fired = scoreSession(probe, before).firedRules.filter((r) => COMPARISON.has(r.id))
        expect(fired.map((r) => r.id), `${label}: ${value}`).toEqual([])
        // And inside what is drawn.
        expect(value).toBeGreaterThanOrEqual(trend.usualRange!.low)
        if (trend.usualRange!.high !== null) expect(value).toBeLessThanOrEqual(trend.usualRange!.high)
      }
      expect(label).not.toMatch(/usual/)
    }
  })

  it('has no scale for a metric with no points, rather than an axis below zero (review of #168)', () => {
    const trend = trendOf([...history(3, { hrvRmssdMs: null }), latest({ vitals: { hrvRmssdMs: null } })], P, 'hrv')!
    expect(trend.points).toEqual([])
    expect(trendScale(trend)).toBeNull()
  })
})

describe('a point whose zone could not be read (KV-166)', () => {
  it('counts it, and says it is dated in the reader\u2019s zone', () => {
    const records = [
      ...history(3),
      session({ id: 'blank', capturedAt: '2026-09-20T09:00:00.000Z', timeZone: '' }),
      latest({ timeZone: 'Mars/Olympus_Mons' }),
    ]
    const trend = trendOf(records, P, 'pulse')!
    expect(trend.unreadZonePoints).toBe(2)
    expect(trendNotes(trend)).toContain(
      '2 points here are dated in your time zone: the time zone they were taken in could not be read.',
    )
    const one = trendOf([...history(3), latest({ timeZone: '' })], P, 'pulse')!
    expect(trendNotes(one)).toContain(
      '1 point here is dated in your time zone: the time zone it was taken in could not be read.',
    )
  })

  it('says nothing for a point with no zone, from before zones were kept', () => {
    const trend = trendOf([...history(3), latest({ timeZone: undefined })], P, 'pulse')!
    expect(trend.unreadZonePoints).toBe(0)
    expect(trendNotes(trend).join(' ')).not.toMatch(/could not be read/)
  })
})

describe('one point a day on the chart (KV-170)', () => {
  /** A check-in in London at `time` on `day` of September, with this pulse. */
  const at = (id: string, day: number, time: string, pulse: number): SessionRecord =>
    session({
      id,
      capturedAt: `2026-09-${String(day).padStart(2, '0')}T${time}:00.000Z`,
      timeZone: 'Europe/London',
      vitals: { pulseRateBpm: pulse },
    })
  // Three on the 21st, two on the 22nd, one on the 30th: the owner's own history, smaller.
  const records = [
    ...history(3),
    at('a', 21, '08:00', 70),
    at('b', 21, '08:10', 85),
    at('c', 21, '19:00', 72),
    at('d', 22, '07:00', 90),
    at('e', 22, '07:05', 74),
    latest({ capturedAt: '2026-09-30T09:00:00.000Z', timeZone: 'Europe/London' }),
  ]

  it('draws each day through its latest reading, and keeps the rest of the day beside it', () => {
    const trend = trendOf(records, P, 'pulse')!
    const drawn = trend.days.map((d) => d.point.id)
    expect(drawn.slice(-3)).toEqual(['c', 'e', 'latest'])
    const [twentyFirst, twentySecond, thirtieth] = trend.days.slice(-3)
    expect(twentyFirst!.earlier.map((p) => p.id)).toEqual(['a', 'b'])
    expect(twentySecond!.earlier.map((p) => p.id)).toEqual(['d'])
    expect(thirtieth!.earlier).toEqual([])
    expect(trend.daysWithMore).toBe(2)
  })

  it('still counts and lists every reading: the usual, the title and the table are of all of them', () => {
    const trend = trendOf(records, P, 'pulse')!
    expect(trend.points.map((p) => p.id).slice(-6)).toEqual(['a', 'b', 'c', 'd', 'e', 'latest'])
    expect(trendTitle(trend)).toBe('Pulse, bpm, over the last 9 check-ins.')
  })

  it('keeps a gap between days a gap, and never merges a point with no local day', () => {
    // The three from history() have no zone: each is a day of its own, whatever its date.
    const trend = trendOf(records, P, 'pulse')!
    expect(trend.days).toHaveLength(6)
    expect(trend.days.slice(0, 3).every((d) => d.earlier.length === 0)).toBe(true)
    // Two readings an hour apart, each with a zone this device cannot read: two days.
    const unreadable = trendOf(
      [at('x', 21, '08:00', 70), { ...latest(), capturedAt: '2026-09-21T09:00:00.000Z', timeZone: '' }]
        .map((r) => ({ ...r, timeZone: '' })),
      P,
      'pulse',
    )!
    expect(unreadable.days).toHaveLength(2)
  })

  it('says so under the chart, with the count', () => {
    expect(trendNotes(trendOf(records, P, 'pulse')!)).toContain(
      'On 2 days here there was more than one check-in. The line goes through the latest of ' +
        'each day; the table lists every one.',
    )
    const one = trendOf(records.filter((r) => r.id !== 'd'), P, 'pulse')!
    expect(trendNotes(one)).toContain(
      'On 1 day here there was more than one check-in. The line goes through the latest of ' +
        'that day; the table lists every one.',
    )
    const none = trendOf([...history(3), latest()], P, 'pulse')!
    expect(trendNotes(none).join(' ')).not.toMatch(/more than one check-in/)
  })
})

describe('what a day is, when the chart counts and marks them (review of #262)', () => {
  /** A check-in at `capturedAt` in `timeZone`, with this pulse. */
  const reading = (id: string, capturedAt: string, timeZone: string, pulse: number, seeded = false) =>
    session({ id, capturedAt, timeZone, ...(seeded ? { seeded: true } : {}), vitals: { pulseRateBpm: pulse } })

  it('counts other days by the point drawn, so a retake hidden inside a day is never one', () => {
    // The seeded demo has days whose own card disagrees with the band. Hide one of them
    // behind a calm retake on the same day: it is no longer on the line, and no longer
    // counted, while a reading still counts toward the usual.
    const demo = withSeededVerdicts(seedDemoHistory(undefined, new Date('2026-09-30T12:00:00.000Z')))
    const before = trendOf(demo, DEMO_PERSON_ID, 'pulse')!
    const band = before.usualRange!
    const disagrees = before.days.slice(0, -1).find(({ point }) => {
      const record = demo.find((r) => r.id === point.id)!
      const flaggedThen =
        record.assessment?.firedRules.some((f) => f.id === 'pulse-elevated' || f.id === 'pulse-low') === true
      return flaggedThen !== flaggedIn(band, point.value)
    })!
    expect(disagrees).toBeDefined()
    const hidden = demo.find((r) => r.id === disagrees.point.id)!
    const retake: SessionRecord = {
      ...hidden,
      id: 'calm-retake',
      capturedAt: new Date(Date.parse(hidden.capturedAt) + 60_000).toISOString(),
      vitals: { ...hidden.vitals, pulseRateBpm: Math.round(before.usual!) },
    }
    const after = trendOf([...demo, retake], DEMO_PERSON_ID, 'pulse')!
    const day = after.days.find((d) => d.point.id === 'calm-retake')!
    expect(day.earlier.map((p) => p.id)).toEqual([hidden.id])
    // Counted from the drawn points alone, independently of how `trendOf` counts.
    const counted = after.days.slice(0, -1).filter(({ point }) => {
      if (point.id === 'calm-retake') return false
      const record = demo.find((r) => r.id === point.id)!
      const flaggedThen =
        record.assessment?.firedRules.some((f) => f.id === 'pulse-elevated' || f.id === 'pulse-low') === true
      return flaggedThen !== flaggedIn(after.usualRange!, point.value)
    }).length
    expect(after.disagreeing).toBe(counted)
  })

  it('says every point is seeded only when every point drawn is (review of #263)', () => {
    // A measured reading among the demo's days: the store refuses one, but a file it did
    // not write could hold it. The note must not then say every point is seeded.
    const records = [
      ...seededHistory(4),
      session({ id: 'measured', capturedAt: '2026-09-20T09:00:00.000Z', timeZone: 'Europe/London' }),
    ].map((r) => ({ ...r, personId: DEMO_PERSON_ID }))
    const trend = trendOf(records, DEMO_PERSON_ID, 'pulse')!
    expect(trend.days).toHaveLength(5)
    expect(trend.seededPoints).toBe(4)
    expect(trendNotes(trend).join(' ')).not.toMatch(/Every point here is seeded/)
  })

  it('counts seeded points over what is drawn, and still says every one is seeded (KV-252)', () => {
    // The demo's, with two readings on one day: one is drawn, so one is counted, and
    // every point drawn is still seeded, though fewer are drawn than were read.
    const records = [
      reading('s1', '2026-09-21T07:00:00.000Z', 'Europe/London', 70, true),
      reading('s2', '2026-09-21T09:00:00.000Z', 'Europe/London', 72, true),
      reading('s3', '2026-09-22T09:00:00.000Z', 'Europe/London', 71, true),
    ].map((r) => ({ ...r, personId: DEMO_PERSON_ID }))
    const trend = trendOf(records, DEMO_PERSON_ID, 'pulse')!
    expect(trend.points).toHaveLength(3)
    expect(trend.days).toHaveLength(2)
    expect(trend.seededPoints).toBe(2)
    expect(trendNotes(trend)).toContain('Every point here is seeded demo data, not measured.')
  })

  it('takes a day as a run of the same local date, so a trip west is three days, in order', () => {
    // Tokyo on the 22nd, Los Angeles on the 21st, Los Angeles on the 22nd, in that order.
    const records = [
      ...history(3),
      reading('tokyo', '2026-09-22T01:00:00.000Z', 'Asia/Tokyo', 70),
      reading('la-21', '2026-09-22T05:00:00.000Z', 'America/Los_Angeles', 71),
      reading('la-22', '2026-09-22T09:00:00.000Z', 'America/Los_Angeles', 72),
      latest({ timeZone: 'America/Los_Angeles' }),
    ]
    const trend = trendOf(records, P, 'pulse')!
    expect(trend.days.map((d) => d.point.id).slice(-4)).toEqual(['tokyo', 'la-21', 'la-22', 'latest'])
  })

  it('places each day at the time of its point, so a gap between days stays a gap', () => {
    const records = [
      ...history(3),
      reading('a', '2026-09-21T08:00:00.000Z', 'Europe/London', 70),
      reading('b', '2026-09-21T19:00:00.000Z', 'Europe/London', 72),
      latest({ timeZone: 'Europe/London' }),
    ]
    const trend = trendOf(records, P, 'pulse')!
    const [lastDay, latestDay] = trend.days.slice(-2)
    // The drawn point keeps its own time: ten days apart, not one step apart.
    expect(Date.parse(latestDay!.point.capturedAt) - Date.parse(lastDay!.point.capturedAt)).toBe(
      Date.parse('2026-10-01T09:00:00.000Z') - Date.parse('2026-09-21T19:00:00.000Z'),
    )
  })

  it('never merges readings whose zone this device cannot read, empty or unknown', () => {
    for (const zone of ['', 'Mars/Olympus_Mons']) {
      const records = [
        reading('x', '2026-09-21T08:00:00.000Z', zone, 70),
        { ...latest(), capturedAt: '2026-09-21T09:00:00.000Z', timeZone: zone },
      ]
      expect(trendOf(records, P, 'pulse')!.days, zone).toHaveLength(2)
    }
  })

  it('says what the hover says of a day\u2019s other readings, and nothing for a day of one', () => {
    const records = [
      ...history(3),
      reading('a', '2026-09-21T08:00:00.000Z', 'Europe/London', 70),
      reading('b', '2026-09-21T08:10:00.000Z', 'Europe/London', 85),
      reading('c', '2026-09-21T19:00:00.000Z', 'Europe/London', 72),
      latest({ timeZone: 'Europe/London' }),
    ]
    const trend = trendOf(records, P, 'pulse')!
    const day = trend.days.find((d) => d.point.id === 'c')!
    expect(earlierThatDay(day, 'pulse')).toBe('Earlier that day: 70, 85 bpm')
    expect(earlierThatDay(trend.days.at(-1)!, 'pulse')).toBeNull()
  })
})
