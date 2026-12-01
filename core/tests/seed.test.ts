import { describe, expect, it } from 'vitest'
import { MIN_BASELINE_SESSIONS, computeBaseline } from '@kinvue/core/baseline'
import {
  ELEVATED_SEVERITY_THRESHOLD,
  presentAll,
  RULES_VERSION,
  scoreSession,
  totalSeverity,
  unusableReason,
} from '@kinvue/core/scoring'
import {
  DEMO_DAY_CEILING,
  DEMO_PERSON_ID,
  seedDemoHistory,
  withSeededVerdicts,
} from '@kinvue/core/seed/persona'
import type { Assessment } from '@kinvue/core/session/types'
import { asAskedNow } from '@kinvue/core/session/answers'
import { RECORD_FORMAT } from '@kinvue/core/session/format'
import { session } from './helpers'

/**
 * The demo persona's invented fortnight (KV-8), as the dashboard shows it:
 * stored without verdicts, and given the current scorer's verdict when shown
 * (KV-103). These tests read what `withSeededVerdicts` hands the dashboard, not
 * a sweep of their own (KV-14).
 *
 * `persona.ts` used to claim "nothing here should trip a rule". It does — see
 * the test below — and nothing checked, so a seed or weights change could have
 * produced a demo full of fired rules, discovered in front of an audience
 * rather than in CI.
 */
const AT = new Date('2026-09-20T09:00:00.000Z')

/**
 * What the worst day in the demo sums to today: day 8, `pulse-elevated`
 * (0.2668 at z ≈ 2.37) and `poor-sleep` (0.05), against
 * ELEVATED_SEVERITY_THRESHOLD 0.6 — a margin of 0.2832. This is the one place
 * that number lives; `persona.ts` points here rather than restating it.
 *
 * Until KV-101 day 8 was `not-eaten` + `pulse-elevated` at 0.5668, a margin of
 * 0.0332 that fell out of the seed and was smaller than `poor-sleep` itself.
 * That day now reaches DEMO_DAY_CEILING and is drawn again. The margin is no
 * longer luck: no seeded day can start above the ceiling, and the test after
 * next checks that across seeds, not only this one.
 */
const WORST_DAY_TODAY = 0.3168

/**
 * The default fortnight as every install that seeded the demo holds it,
 * frozen: the draw as of KV-101, which KV-9 did not move. See the test that
 * reads it for why it must not be regenerated.
 */
const INSTALLED = {
  pulse: [70, 71, 68, 73, 69, 69, 71, 71, 74, 72, 75, 72],
  breathing: [15, 16, 15, 15, 14, 14, 16, 16, 15, 16, 14, 14],
  hrv: [30, 32, 34, 33, 36, 33, 35, 35, 34, 34, 34, 38],
  answers: (
    [
      ['well', 'good', false, false],
      ['ok', 'ok', false, false],
      ['poorly', 'good', true, false],
      ['ok', 'ok', true, false],
      ['well', 'good', true, false],
      ['well', 'good', true, false],
      ['ok', 'low', true, false],
      ['well', 'good', true, false],
      ['poorly', 'good', true, false],
      ['poorly', 'low', true, false],
      ['well', 'good', true, false],
      ['well', 'low', true, false],
    ] as const
  ).map(([sleep, mood, eatenToday, painReported]) => ({ sleep, mood, eatenToday, painReported })),
}

/**
 * The fortnight the app actually seeds: `demo:seed` calls `seedDemoHistory()`
 * with no length, so neither does this.
 */
const seeded = seedDemoHistory(undefined, AT)

/**
 * Each seeded day with the verdict the dashboard renders for it. The dashboard
 * gets it through `presentAll` (KV-138 review); the first test below pins that
 * the two agree, so these read what it renders.
 */
const shown = withSeededVerdicts(seeded)

// A plain map: a day with no verdict fails the first test below, by name,
// rather than stopping the file from loading and taking every other test with it.
const scored = shown.map((s, i) => ({
  day: i,
  assessment: s.assessment,
  severity: s.assessment === undefined ? 0 : totalSeverity(s.assessment),
}))
type ScoredDay = (typeof scored)[number]

const ruleIds = (d: ScoredDay): string =>
  d.assessment?.firedRules.map((r) => r.id).join(', ') ?? '(no verdict)'

describe('the seeded verdicts the dashboard renders', () => {
  it('are the ones presentAll gives each card, with no drift', () => {
    const cards = presentAll(seeded)
    for (const day of shown) {
      const card = cards.get(day.id)
      expect(card?.flag).toBe(day.assessment?.flag)
      expect(card?.summary).toBe(day.assessment?.summary)
      expect(card?.firedRules).toEqual(day.assessment?.firedRules)
      expect(card?.drift).toBeNull()
    }
  })
})

/**
 * The worst day among those whose flag the severity sum actually decides. A
 * day behind a baseline under MIN_BASELINE_SESSIONS is `insufficient-signal`
 * whatever it sums to, so the threshold says nothing about it.
 */
function worstDecidedDay(): ScoredDay {
  const decided = scored.filter(
    (d) => (d.assessment?.baselineSessions ?? 0) >= MIN_BASELINE_SESSIONS,
  )
  const [first, ...rest] = decided
  if (first === undefined) throw new Error('no seeded day has a mature baseline behind it')
  return rest.reduce((a, b) => (b.severity > a.severity ? b : a), first)
}

describe('the seeded demo history', () => {
  it('shows every day with the verdict a real check-in on it would get', () => {
    // KV-103: seeded records carry no verdict, and the dashboard rendered all
    // twelve as "Not enough to say". Each is now scored as it is shown, against
    // the days before it and never itself — the rule `submit` follows.
    shown.forEach((s, i) => {
      expect(s.assessment, `day ${i}`).toEqual(scoreSession(seeded[i]!, seeded.slice(0, i)))
    })
  })

  it('stores no verdict, so none can go stale', () => {
    // A seeded verdict is a view of the current rules, not a fact about a day.
    // Stored, it would keep showing the old scorer after a weight moved.
    for (const s of seeded) expect(s.assessment, s.id).toBeUndefined()
  })

  it('replaces a verdict a seeded record already carries, and leaves real ones alone', () => {
    // An install seeded before KV-103 has no verdicts; one seeded by a build
    // that stored them could have stale ones. Either way the current scorer
    // decides. A real check-in's stored verdict is history and is never redone.
    const stale = seeded.map((s) => ({ ...s, assessment: { ...shown[0]!.assessment! } }))
    const real = session({ id: 'real', capturedAt: '2026-09-21T09:00:00.000Z' })
    real.assessment = { ...shown[0]!.assessment!, summary: 'stored when it was scored' }

    const out = withSeededVerdicts([...stale, real])

    expect(out.slice(0, -1).map((s) => s.assessment)).toEqual(shown.map((s) => s.assessment))
    expect(out.at(-1)).toBe(real)
  })

  it('keeps the order it was given', () => {
    // The dashboard reverses what it is handed; scoring sorts by time internally.
    const reversed = [...seeded].reverse()
    expect(withSeededVerdicts(reversed).map((s) => s.id)).toEqual(reversed.map((s) => s.id))
  })

  it('never scores a day as elevated', () => {
    // The property the demo actually needs, and the one `persona.ts` now
    // claims. The stronger reading of the old comment — that no rule fires at
    // all — is false. Four rules fire across the fortnight: `skipped-meal` (the
    // 1-in-10 `skippedMeal` draw), `low-mood` (MOOD's `low`), `poor-sleep`
    // (SLEEP's `poorly`, shown but barely weighed — KV-91), and
    // `pulse-elevated`, from the vitals jitter alone clearing `Z_FIRES_AT`
    // against a short, steady baseline. Rules firing is what makes the demo
    // look like a person rather than a flat line; a day reading `elevated` is
    // what would make it look like an emergency.
    for (const d of scored) {
      expect(
        d.assessment?.flag,
        `day ${d.day} summed to ${d.severity.toFixed(4)}; rules [${ruleIds(d)}]`,
      ).not.toBe('elevated')
    }
  })

  it('sits exactly as far from the threshold as WORST_DAY_TODAY records', () => {
    // Asserting only "not elevated" would pass at 0.599, and that is not what
    // the ticket is protecting — the risk is a *quiet* drift into a demo that
    // looks alarming.
    //
    // This records the margin rather than endorsing it. It is thin, and
    // widening it means changing the seeded answer weights — a change to what
    // the demo shows, which wants its own decision (#101). It is pinned both
    // ways: narrower is the drift this exists to catch, and wider without
    // updating WORST_DAY_TODAY would leave this file describing a demo that
    // no longer exists, which is how the comment KV-14 replaced went wrong.
    const worst = worstDecidedDay()
    expect(
      worst.severity,
      `day ${worst.day} now sums to ${worst.severity.toFixed(4)}, a margin of ` +
        `${(ELEVATED_SEVERITY_THRESHOLD - worst.severity).toFixed(4)} against ` +
        `${ELEVATED_SEVERITY_THRESHOLD}; rules [${ruleIds(worst)}]. If that is ` +
        `intended, update WORST_DAY_TODAY`,
    ).toBeCloseTo(WORST_DAY_TODAY, 4)
  })

  it("keeps the fortnight installs already hold out of amber under today's rules", () => {
    // Every other test here regenerates the fortnight, and generation redraws
    // under the current scorer — so it cannot see a change that would turn a
    // fortnight *already stored* amber. That is the threat DEMO_DAY_CEILING's
    // margin was sized for, and the margin covers a weight change, not a new
    // rule (KV-9 review: a new rule adds at least 0.2 when it fires, and 9.6%
    // of fortnights seeded before KV-9 under other seeds would go amber).
    //
    // No install holds another seed: `demo:seed` and `demo:reseed` (KV-113)
    // always call `seedDemoHistory()` with every default. So this is the fortnight to
    // protect, frozen as written below. When "draws exactly this fortnight"
    // changes, do NOT update these literals — stores still hold this one. Add
    // the new draw beside it instead.
    const installed = seeded.map((record, i) => ({
      ...record,
      vitals: {
        ...record.vitals,
        pulseRateBpm: INSTALLED.pulse[i] ?? null,
        breathingRateBrpm: INSTALLED.breathing[i] ?? null,
        hrvRmssdMs: INSTALLED.hrv[i] ?? null,
      },
      answers: INSTALLED.answers[i] ?? record.answers,
    }))
    expect(installed).toHaveLength(INSTALLED.pulse.length)

    withSeededVerdicts(installed).forEach(({ assessment }, day) => {
      expect(assessment, `day ${day}`).toBeDefined()
      expect(
        assessment?.flag,
        `day ${day} of the installed fortnight now sums to ` +
          `${assessment === undefined ? '?' : totalSeverity(assessment).toFixed(4)}; ` +
          `rules [${assessment?.firedRules.map((r) => r.id).join(', ') ?? ''}]`,
      ).not.toBe('elevated')
    })

    // As the store lists it since KV-16 (review of #167): the same answers a
    // fresh seed draws, so two installs agree about a person who does not
    // exist, and no demo card is left saying "Had not eaten yet".
    const listed = installed.map(asAskedNow)
    expect(listed.map((r) => r.answers)).toEqual(seeded.map((r) => r.answers))
    for (const { assessment } of withSeededVerdicts(listed)) {
      expect(assessment?.flag).not.toBe('elevated')
      expect(assessment?.firedRules.map((r) => r.id)).not.toContain('not-eaten')
    }
  })

  it('keeps every day under the ceiling for any seed, not only this one', () => {
    // KV-101: across 2000 seeds, 18.4% of fortnights used to show an elevated
    // day; this seed was one of the lucky ones. The redraw makes it structural,
    // so this checks it where luck would show — other seeds — with the verdicts
    // the dashboard would render.
    for (let seed = 1; seed <= 200; seed++) {
      const days = withSeededVerdicts(seedDemoHistory(undefined, AT, seed))
      days.forEach(({ assessment }, i) => {
        // A day with no verdict would read as 0 and "not elevated", and the
        // ticket's whole guarantee would pass unchecked. Require one first.
        const where = `seed ${seed}, day ${i}`
        expect(assessment, where).toBeDefined()
        if (assessment === undefined) return
        expect(totalSeverity(assessment), where).toBeLessThan(DEMO_DAY_CEILING)
        expect(assessment.flag, where).not.toBe('elevated')
      })
    }
  })

  it('produces a capture the scorer is willing to use, every day', () => {
    // What makes the demo work at all: a seeded day that failed the capture
    // gate would be dropped from its own baseline (KV-72) and show "not enough
    // to say" on a card built to demonstrate a comparison.
    for (const s of seeded) {
      expect(unusableReason(s.vitals), s.id).toBeNull()
    }
  })

  it('is still learning their normal on the first three days only', () => {
    // The history exists so the dashboard can be shown with a baseline behind
    // it, and the floor matters as much as the ceiling: every day spent below
    // MIN_BASELINE_SESSIONS is a "Still learning their normal" card. Pinned by
    // day rather than derived from the constant, so that raising the constant
    // — or shortening the default fortnight — fails here instead of quietly
    // greying out more of the demo.
    const learning = scored.filter((d) => d.assessment?.flag === 'insufficient-signal')
    expect(learning.map((d) => d.day)).toEqual([0, 1, 2])

    const baseline = computeBaseline(seeded.slice(0, -1))
    expect(baseline.seededSessions).toBe(baseline.sessions)
    expect(baseline.pulseRateBpm).not.toBeNull()
  })

  it('is identical on every run', () => {
    // The mulberry32 PRNG exists for exactly this. Two installs, or one
    // install re-seeded, must not disagree about Margaret's fortnight.
    expect(seedDemoHistory(undefined, AT)).toEqual(seeded)
  })

  it('does not depend on the day it happens to be generated', () => {
    // Only the dates move with `endingAt`; the readings and answers are drawn
    // from the seed, and the zone is the host's. A demo shown in January must
    // be the same person as one shown in September.
    const JAN = new Date('2027-01-05T09:00:00.000Z')
    const january = seedDemoHistory(undefined, JAN)

    expect(january.map((s) => s.vitals)).toEqual(seeded.map((s) => s.vitals))
    expect(january.map((s) => s.answers)).toEqual(seeded.map((s) => s.answers))
    expect(january.map((s) => s.timeZone)).toEqual(seeded.map((s) => s.timeZone))
    expect(january.map((s) => s.capturedAt)).not.toEqual(seeded.map((s) => s.capturedAt))
    // The verdict is the one thing computed rather than drawn. A rule that ever
    // reads the date would make January's Margaret a different person. Its
    // `baselineSpan` (KV-154) records dates, so it is compared as whole days
    // from each run's own seeding day: the dates move, which day of the
    // fortnight they fall on must not (review of #158). Days, not milliseconds:
    // the seed lays days out at 09:15 host-local, so a run either side of a
    // daylight-saving change is an hour apart in UTC and the same day.
    const verdict = (endingAt: Date) => (s: { assessment?: Assessment }) => {
      if (s.assessment === undefined) return undefined
      const { baselineSpan: span, ...rest } = s.assessment
      const offset = (iso: string) =>
        Math.round((Date.parse(iso) - endingAt.getTime()) / 86_400_000)
      return { ...rest, span: span && { from: offset(span.from), to: offset(span.to) } }
    }
    expect(withSeededVerdicts(january).map(verdict(JAN))).toEqual(shown.map(verdict(AT)))
    // Two runs share any off-by-one in the window, so pin where the last day's
    // usual falls outright. The twelve days run from 12 days before the
    // seeding day to the day before it; the last one's usual is the eleven
    // before it, 12 days back to 2.
    expect(shown.length).toBe(12)
    expect(verdict(AT)(shown[shown.length - 1] ?? {})?.span).toEqual({ from: -12, to: -2 })
  })

  it('draws exactly this fortnight', () => {
    // Every other determinism test compares the generator with another run of
    // itself, so they agree whatever it consumes. These are literals: anything
    // that starts drawing from the PRNG — scoring included — moves them. A seed
    // change fails here too, deliberately; update the literals with it.
    expect(seeded.map((s) => s.vitals.pulseRateBpm)).toEqual([
      70, 71, 68, 73, 69, 69, 71, 71, 74, 72, 75, 72,
    ])
    expect(seeded.map((s) => s.vitals.breathingRateBrpm)).toEqual([
      15, 16, 15, 15, 14, 14, 16, 16, 15, 16, 14, 14,
    ])
    expect(seeded.map((s) => s.vitals.hrvRmssdMs)).toEqual([
      30, 32, 34, 33, 36, 33, 35, 35, 34, 34, 34, 38,
    ])
    expect(
      seeded.map(({ answers: a }) =>
        [a.sleep, a.mood, a.skippedMeal === true ? 'skipped-meal' : 'ate', a.painReported ? 'pain' : '']
          .filter(Boolean)
          .join(' '),
      ),
    ).toEqual([
      'well good skipped-meal',
      'ok ok skipped-meal',
      'poorly good ate',
      'ok ok ate',
      'well good ate',
      'well good ate',
      'ok low ate',
      'well good ate',
      'poorly good ate',
      'poorly low ate',
      'well good ate',
      'well low ate',
    ])
  })

  it('marks every record as seeded and as the demo person', () => {
    // KV-8's disclosure rests on this: `seeded: true` is what the dashboard
    // labels and what `computeBaseline` counts for KV-53.
    for (const s of seeded) {
      expect(s.seeded, s.id).toBe(true)
      expect(s.personId, s.id).toBe(DEMO_PERSON_ID)
    }
  })

  it('writes the format written now, and is shown with the rules in use now (KV-30)', () => {
    for (const s of seeded) expect(s.format, s.id).toBe(RECORD_FORMAT)
    for (const s of withSeededVerdicts(seeded)) {
      expect(s.assessment?.rulesVersion, s.id).toBe(RULES_VERSION)
    }
  })
})
