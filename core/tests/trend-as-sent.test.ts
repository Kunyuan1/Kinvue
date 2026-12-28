import { describe, expect, it } from 'vitest'
import { asRecord, shareSet, toShared } from '@kinvue/core/share'
import { RULES_VERSION, scoreSession } from '@kinvue/core/scoring'
import type { SessionRecord } from '@kinvue/core/session/types'
import { trendAsSent, trendNotes, trendOf } from '@kinvue/core/trend'
import { history, seededHistory, session } from './helpers'

/** The chart on a viewer's device, which holds what it was sent and no more (KV-321). */
const P = 'test-person'
const V = { shareId: P, painNote: false }

/** `records` as the check-in device keeps them: each scored against the ones before it. */
function scored(records: SessionRecord[]): SessionRecord[] {
  return records.map((r, i) => ({ ...r, assessment: scoreSession(r, records.slice(0, i)) }))
}
/** Pulse that moves a little from day to day, so the usual depends on which days are held. */
const days = (n: number): SessionRecord[] =>
  history(n).map((r, i) => ({ ...r, vitals: { ...r.vitals, pulseRateBpm: 70 + ((i * 7) % 5) } }))
const sent = (records: readonly SessionRecord[]): SessionRecord[] =>
  records.map((r) => asRecord(toShared(r, V)!))
const withLatest = (records: SessionRecord[], over: Partial<NonNullable<SessionRecord['assessment']>>): SessionRecord[] =>
  records.map((r, i) =>
    i === records.length - 1 ? { ...r, assessment: { ...r.assessment!, ...over } } : r,
  )

/** A verdict whose rules went by names this app does not have. */
const renamed = (r: SessionRecord): NonNullable<SessionRecord['assessment']> => ({
  ...r.assessment!,
  firedRules: r.assessment!.firedRules.map((rule) => ({ ...rule, id: `once-${rule.id}` })),
})

describe('trendAsSent (KV-321)', () => {
  it('is the check-in device’s own chart for a viewer just approved', () => {
    const all = scored(days(30))
    const held = shareSet(all, P, V).map(asRecord)
    expect(held.length).toBeLessThan(all.length)
    for (const metric of ['pulse', 'breathing', 'hrv'] as const) {
      const here = trendAsSent(held, P, metric)
      const there = trendOf(all, P, metric)
      expect(here?.usual).not.toBeNull()
      expect(here).toEqual(there)
    }
  })

  it.each<[string, (r: SessionRecord[]) => SessionRecord[]]>([
    ['one behind the usual is not held', (r) => r.filter((_, i) => i !== 25)],
    ['the first behind it is not held, with fewer than the window', (r) => r.slice(18)],
    // The span is as it was, and only the count can tell.
    ['one between the first and last behind it is not held', (r) => r.slice(-10).filter((_, i) => i !== 4).map((x, i, all) =>
      i === all.length - 1 ? { ...x, assessment: { ...x.assessment!, baselineSessions: 9, baselineSpan: { from: all[0]!.capturedAt, to: all.at(-2)!.capturedAt } } } : x,
    )],
    ['the last behind it was another', (r) => withLatest(r, { baselineSpan: { ...r.at(-1)!.assessment!.baselineSpan!, to: '2026-01-01T00:00:00.000Z' } })],
    ['the latest card does not say what it was compared with', (r) => withLatest(r, { baselineSpan: undefined })],
    ['the latest has no verdict', (r) => r.map((x, i) => (i === r.length - 1 ? { ...x, assessment: undefined } : x))],
  ])('draws no usual when %s, and says why', (_, change) => {
    const held = change(sent(scored(days(30))))
    const trend = trendAsSent(held, P, 'pulse')!
    expect(trend).toMatchObject({ usual: null, usualRange: null, usualWithheld: 'not-all-here', disagreeing: 0 })
    expect(trend.points.length).toBeGreaterThan(1)
    const notes = trendNotes(trend).join(' ')
    expect(notes).toContain('may not have every check-in')
    // Not that they have no usual yet: their check-in computer may well have one.
    expect(notes).not.toContain('yet')
  })

  it('draws none beside a card compared with seeded days, which never leave', () => {
    const all = scored([...seededHistory(10).map((r) => ({ ...r, personId: P })), session({ id: 'real', capturedAt: '2026-09-20T09:00:00.000Z' })])
    const real = all.at(-1)!
    const card = { ...real, assessment: { ...real.assessment!, baselineSessions: 10, baselineSeededSessions: 10 } }
    expect(trendAsSent(sent([card]), P, 'pulse')).toMatchObject({ usual: null, usualWithheld: 'not-all-here' })
  })

  it.each([undefined, RULES_VERSION + 1])('draws none when rules version %s compared it', (rulesVersion) => {
    const held = withLatest(sent(scored(days(10))), { rulesVersion })
    const trend = trendAsSent(held, P, 'pulse')!
    expect(trend).toMatchObject({ usual: null, usualRange: null, usualWithheld: 'other-rules' })
    expect(trendNotes(trend).join(' ')).toContain('different version of the rules')
  })

  it('says there is no usual yet when their check-in computer has none either', () => {
    const trend = trendAsSent(sent(scored(days(3))), P, 'pulse')!
    expect(trend).toMatchObject({ usual: null, usualWithheld: null, usualReadings: 2 })
    expect(trendNotes(trend).join(' ')).toContain('No usual for pulse yet — 2 of the 3')
  })

  it('takes what an earlier day was found to be from its card, not from the few held before it', () => {
    // Day 16 is the first one held: worked out here, nothing came before it and nothing fired.
    const all = scored(
      days(30).map((r, i) => (i === 16 ? { ...r, vitals: { ...r.vitals, pulseRateBpm: 110 } } : r)),
    )
    const held = sent(all.slice(15))
    expect(all[16]!.assessment!.firedRules.map((r) => r.id)).toContain('pulse-elevated')
    expect(trendAsSent(held, P, 'pulse')!.disagreeing).toBe(trendOf(all, P, 'pulse')!.disagreeing)
    // The same readings, and a card that says something else of them.
    const quiet = held.map((r, i) => (i === 1 ? { ...r, assessment: { ...r.assessment!, firedRules: [] } } : r))
    expect(trendAsSent(quiet, P, 'pulse')!.disagreeing).toBe(trendAsSent(held, P, 'pulse')!.disagreeing + 1)
  })

  it.each<[string, (r: SessionRecord) => SessionRecord]>([
    ['with no verdict', ({ assessment: _, ...r }) => r],
    ['scored by rules newer than this app', (r) => ({ ...r, assessment: { ...renamed(r), rulesVersion: RULES_VERSION + 1 } })],
    ['scored before rules had versions', (r) => ({ ...r, assessment: { ...renamed(r), rulesVersion: undefined } })],
  ])('does not say what a card %s says (review of #322)', (_, change) => {
    const all = scored(
      days(30).map((r, i) => (i === 20 ? { ...r, vitals: { ...r.vitals, pulseRateBpm: 110 } } : r)),
    )
    // Well outside the band, and its card said so: no disagreement until the card cannot be read.
    expect(all[20]!.assessment!.firedRules.map((r) => r.id)).toContain('pulse-elevated')
    const agreed = trendAsSent(sent(all), P, 'pulse')!
    const changed = trendAsSent(sent(all).map((r, i) => (i === 20 ? change(r) : r)), P, 'pulse')!
    expect(changed.usualRange).toEqual(agreed.usualRange)
    expect(changed.disagreeing).toBe(agreed.disagreeing)
  })

  it('says it is the rules, of a card from before they had versions and kept no span (review of #322)', () => {
    const held = withLatest(sent(scored(days(10))), { rulesVersion: undefined, baselineSpan: undefined })
    expect(trendAsSent(held, P, 'pulse')!.usualWithheld).toBe('other-rules')
  })

  it('sends nobody to a card for a reading it does not have (review of #322)', () => {
    const all = days(10).map((r, i) => (i === 9 ? { ...r, vitals: { ...r.vitals, hrvRmssdMs: null } } : r))
    const held = withLatest(sent(scored(all)), { rulesVersion: RULES_VERSION + 1 })
    const notes = trendNotes(trendAsSent(held, P, 'hrv')!).join(' ')
    expect(notes).toContain('No usual is drawn here')
    expect(notes).toContain('HRV was not measured at the latest check-in')
    expect(notes).not.toContain('Its card')
    expect(trendNotes(trendAsSent(held, P, 'pulse')!).join(' ')).toContain('Its card says what was found')
  })
})
