import { describe, expect, it } from 'vitest'
import {
  OLDER_RULES,
  present,
  presentAsSent,
  RULES_VERSION,
  scoreSession,
} from '@kinvue/core/scoring'
import { asRecord, toShared } from '@kinvue/core/share'
import type { Assessment, SessionRecord } from '@kinvue/core/session/types'
import { history, NOTHING, session } from './helpers'

/**
 * What a card says on a viewer's device, which has what it was sent and never scores it
 * again (KV-32, KV-318).
 */

const before = history(12)
const taken = (overrides: Parameters<typeof session>[0] = {}): SessionRecord => {
  const s = session({ id: 'today', capturedAt: '2026-09-20T09:00:00.000Z', ...overrides })
  return { ...s, assessment: scoreSession(s, before) }
}
/** The same check-in, as it arrives: through the share tables, then as the card takes it. */
const sent = (record: SessionRecord): SessionRecord => {
  const shared = toShared(record, { shareId: 'the-share', painNote: false })
  if (shared === null) throw new Error('not shared')
  return asRecord(shared)
}
const withAssessment = (record: SessionRecord, change: Partial<Assessment>): SessionRecord => ({
  ...record,
  assessment: { ...record.assessment!, ...change },
})

const FAST = { vitals: { pulseRateBpm: 110 } }

describe('a check-in as a viewer shows it (KV-318)', () => {
  it.each<[string, Parameters<typeof session>[0]]>([
    ['nothing notable', {}],
    ['a rule that fired', FAST],
    ['answers alone', { answers: { mood: 'low', sleep: 'poorly', skippedMeal: true } }],
    ['a reading nothing vouched for', { vitals: { confidence: null } }],
    ['nothing measured', { vitals: { pulseRateBpm: null, breathingRateBrpm: null, hrvRmssdMs: null } }],
    ['no reading, offline', { vitals: NOTHING, noReading: 'offline' }],
    ['no reading, too old', { vitals: NOTHING, noReading: 'expired' }],
  ])('says of %s what the check-in computer says', (_what, overrides) => {
    const record = taken(overrides)
    const there = present(record, before)
    expect(there?.drift).toBeNull()
    expect(presentAsSent(sent(record))).toEqual(there)
  })

  it.each(['offline', 'expired'] as const)('does not blame the camera for a day with no reading: %s (KV-347)', (noReading) => {
    const shown = presentAsSent(sent(taken({ vitals: NOTHING, noReading })))
    expect(shown?.label).toBe('Not enough to say')
    expect(shown?.summary).toMatch(noReading === 'offline' ? /was offline/ : /too long passed/i)
    expect(shown?.summary).not.toMatch(/camera (ran|did|reading)/)
    // A reading that is there is judged as itself, whatever a record says beside it.
    const read = presentAsSent(sent(taken({ vitals: { confidence: 0.2 }, noReading })))
    expect(read?.summary).toMatch(/not clear enough/)
  })

  it('falls back on the sentence without a reason for one it does not know (review of #349)', () => {
    for (const unknown of ['unplugged', 'toString']) {
      const record = taken({ vitals: NOTHING, noReading: unknown as 'offline' })
      expect(presentAsSent(sent(record))?.summary, unknown).toMatch(/^The camera ran but no reading/)
      expect(present(record, before)?.summary, unknown).toMatch(/^The camera ran but no reading/)
    }
  })

  it('never rescores: with none of the history, the verdict is the one that was sent', () => {
    const record = taken(FAST)
    expect(record.assessment?.firedRules.length).toBeGreaterThan(0)
    // Scored from what a viewer holds — nothing before it — it would say it is still learning.
    expect(scoreSession(sent(record), []).firedRules).toEqual([])
    const shown = presentAsSent(sent(record))
    expect(shown?.flag).toBe(record.assessment?.flag)
    expect(shown?.firedRules.map((r) => r.id)).toEqual(record.assessment?.firedRules.map((r) => r.id))
    expect(shown?.drift).toBeNull()
  })

  it('says when a verdict came from rules since changed, and not when only words were', () => {
    const { rulesVersion: _, ...unsaid } = taken().assessment!
    expect(presentAsSent(sent({ ...taken(), assessment: unsaid }))?.drift).toBe(OLDER_RULES)
    expect(presentAsSent(sent(withAssessment(taken(), { rulesVersion: 1 })))?.drift).toBeNull()
  })

  it('leaves the words of one scored by newer rules as they came', () => {
    const newer = withAssessment(taken(FAST), {
      rulesVersion: RULES_VERSION + 1,
      summary: 'A summary this version would not write.',
      firedRules: [
        { ...taken(FAST).assessment!.firedRules[0]!, explanation: 'An explanation of 110, newly put.' },
      ],
    })
    const shown = presentAsSent(sent(newer))
    expect(shown?.summary).toBe('A summary this version would not write.')
    expect(shown?.firedRules[0]?.explanation).toBe('An explanation of 110, newly put.')
  })

  it('still says of one scored by newer rules what was never compared, from the counts sent', () => {
    const newer = withAssessment(taken(), {
      rulesVersion: RULES_VERSION + 1,
      flag: 'elevated',
      uncomparedMetrics: [{ metric: 'pulse', readings: 2, needed: 3, mean: 72 }],
    })
    expect(presentAsSent(sent(newer))?.uncomparedNote).toMatch(/Pulse was measured .* not compared/)
  })

  it('does not call the rules that scored it that morning old, or its own today’s', () => {
    // The phone was updated first: the check-in computer's current rules are what gave this.
    expect(OLDER_RULES).not.toMatch(/today|earlier version/i)
  })

  it('has nothing to say of one never scored, and never makes a reading of one withheld', () => {
    expect(presentAsSent(sent(session()))).toBeNull()
    expect(sent(session({ vitals: { hrvSdnnMs: 41 } })).vitals.hrvSdnnMs).toBeNull()
  })
})
