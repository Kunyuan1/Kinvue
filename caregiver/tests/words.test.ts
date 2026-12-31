import { describe, expect, it } from 'vitest'
import { REQUEST_WINDOW_MS } from '@kinvue/core/sync/protocol'
import type { SharedRecord } from '@kinvue/core/share'
import type { Aside, Trouble } from '../check-ins'
import { NewerKeptError } from '../keeping'
import type { Received } from '../receive'
import { cardStage } from '../screens/card-stage'
import {
  answerWords,
  asideWords,
  atAGlance,
  betweenWords,
  byDay,
  called,
  calledOffWords,
  dayWords,
  gapSince,
  gapWords,
  inUseWords,
  latestDay,
  lostWords,
  notToday,
  startWords,
  storageWords,
  troubleWords,
} from '../screens/words'

/** What the phone says when it is not simply a check-in (KV-318). */

const TROUBLES: Trouble['what'][] = ['missing', 'unopened', 'unsigned', 'misplaced', 'changed']
const ANSWERS: Received[] = [
  { kind: 'unreachable' },
  { kind: 'not-known' },
  { kind: 'clock' },
  { kind: 'refused', status: 500 },
  { kind: 'ended-unconfirmed' },
]

describe('what is said when something is wrong', () => {
  it('has different words for each way a delivery stops, each saying newer may be missing', () => {
    const said = TROUBLES.map((what) => troubleWords({ stream: 4, what }))
    expect(new Set(said).size).toBe(TROUBLES.length)
    for (const words of said) expect(words).toContain('may not be the latest there is')
  })

  it('has different words for each answer that is not check-ins, each saying what is shown is older', () => {
    const said = ANSWERS.map((a) => answerWords(a) ?? '')
    expect(new Set(said).size).toBe(ANSWERS.length)
    for (const words of said) {
      expect(words).toMatch(/what this phone already had|No newer check-ins come while/)
    }
  })

  it('has the check-in computer opened before anyone pairs again, when the relay does not know the phone (KV-364)', () => {
    const words = answerWords({ kind: 'not-known' }) ?? ''
    expect(words.indexOf('opened at their check-in computer')).toBeGreaterThan(0)
    expect(words.indexOf('paired again')).toBeGreaterThan(words.indexOf('opened at their check-in computer'))
  })

  it('says which it is when something answers, and to check this phone when nothing does (review of #366)', () => {
    const [since, now] = [Date.parse('2026-09-12T12:00:00Z'), Date.parse('2026-09-20T12:00:00Z')]
    for (const answer of [null, { kind: 'unreachable' }] as const) {
      const words = lostWords(since, now, answer).join(' ')
      expect(words).toContain('check first that its internet connection works')
      expect(words).not.toContain('does answer')
    }
    for (const answer of [{ kind: 'not-known' }, { kind: 'refused', status: 404 }] as const) {
      const words = lostWords(since, now, answer).join(' ')
      expect(words).toContain('it is not that this phone is offline')
      expect(words).not.toContain('check first')
    }
  })

  it('gives the year only when that was another one (review of #366)', () => {
    const since = Date.parse('2026-12-28T12:00:00Z')
    expect(lostWords(since, Date.parse('2027-01-04T12:00:00Z'), null)[0]).toContain('2026')
    expect(lostWords(since, Date.parse('2026-12-31T12:00:00Z'), null)[0]).not.toContain('2026')
  })

  it('says nothing of a delivery that went well, or was only not acknowledged yet', () => {
    for (const ack of ['done', 'owed'] as const) {
      expect(answerWords({ kind: 'received', added: 1, trouble: null, ack })).toBeNull()
    }
    expect(answerWords({ kind: 'ended' })).toBeNull()
    expect(answerWords({ kind: 'received', added: 0, trouble: null, ack: 'refused' })).toContain('may say')
  })

  it('gives an ending nobody signed no cause, and nobody to ask about it (KV-31, KV-317)', () => {
    const words = answerWords({ kind: 'ended-unconfirmed' }) ?? ''
    expect(words).toContain('it has deleted nothing')
    // Said with nothing held too, and only of now (review of #324).
    expect(words).not.toMatch(/below|already had|are coming/)
    expect(words).not.toMatch(/tell |ask (them|whoever)|removed you|because/i)
  })

  it('counts what is held aside by what can be done about it', () => {
    const of = (...kinds: Aside['kind'][]): string[] =>
      asideWords(kinds.map((kind, i) => ({ stream: i + 1, why: 'its own', kind })))
    expect(of()).toEqual([])
    expect(of('newer', 'unreadable')).toEqual([
      '1 message is not shown here: reading it needs a newer version of this app.',
      '1 message is not shown here: it could not be read.',
    ])
    expect(of('newer', 'newer', 'unreadable', 'unreadable')).toEqual([
      '2 messages are not shown here: reading them needs a newer version of this app.',
      '2 messages are not shown here: they could not be read.',
    ])
    expect(of('differs')[0]).toContain('The first is the one shown')
  })

  it('sends a caregiver to an update only for what one would open', () => {
    expect(storageWords(new NewerKeptError('It', 2))).toContain('Update the app')
    expect(storageWords(new Error('disk'))).toContain('Nothing has been removed')
  })

  it('names no condition, raises no alarm, and does not explain itself in our words', () => {
    const all = [
      ...TROUBLES.map((what) => troubleWords({ stream: 4, what })),
      ...ANSWERS.map((a) => answerWords(a) ?? ''),
    ].join(' ')
    expect(all).not.toMatch(/emergency|urgent|danger|envelope|stream|signature|mailbox|\b4\d\d\b/i)
  })
})

describe('the latest day, where the person is', () => {
  const at = (capturedAt: string, timeZone: string) => ({ capturedAt, timeZone })
  const TOKYO = 'Asia/Tokyo'

  it('is every check-in of the last day one was taken, newest first', () => {
    // 23:30 and 00:30 in Tokyo: one UTC day, and two of the person's.
    const [late, early, noon] = [
      at('2026-12-25T14:30:00.000Z', TOKYO),
      at('2026-12-25T15:30:00.000Z', TOKYO),
      at('2026-12-26T03:00:00.000Z', TOKYO),
    ]
    expect(latestDay([late, early, noon])).toEqual([noon, early])
    expect(latestDay([])).toEqual([])
  })

  it('says a card is not from today by the person’s day, never this phone’s', () => {
    const taken = at('2026-12-26T03:00:00.000Z', TOKYO)
    // The 26th still, in Tokyo; then the 27th there, and still the 26th in UTC.
    expect(notToday(taken, Date.parse('2026-12-26T14:59:00Z'))).toBeNull()
    expect(notToday(taken, Date.parse('2026-12-26T15:01:00Z'))).toMatch(/no check-in from today.*26/)
  })

  it('says nothing of a check-in dated after today: that clock is wrong, not the day', () => {
    expect(notToday(at('2026-12-28T03:00:00.000Z', TOKYO), Date.parse('2026-12-26T03:00:00Z'))).toBeNull()
  })
})

describe('whether to say it has been longer than usual (KV-346)', () => {
  const DAY = 86_400_000
  const LAST = Date.parse('2026-12-20T12:00:00Z')
  const checkIns = Array.from(
    { length: 8 },
    (_, i) => ({ capturedAt: new Date(LAST - (7 - i) * DAY).toISOString(), timeZone: 'UTC' }) as SharedRecord,
  )
  const held = { ended: false, trouble: null, checkIns, aside: [], deleted: { count: 0, latest: false } } as const
  const received: Received = { kind: 'received', added: 0, trouble: null, ack: 'owed' }
  const sure = { held: { ...held, aside: [] }, answer: { was: received, at: LAST + 3 * DAY }, failed: null }

  it('is as of when the relay answered, never of a day this phone has not asked about', () => {
    expect(gapSince(sure)).toMatchObject({ days: 3, usual: 1, within: 7, of: 7 })
    expect(gapSince({ ...sure, answer: { was: received, at: LAST + DAY } })).toBeNull()
    expect(gapSince({ ...sure, answer: null })).toBeNull()
  })

  it('is not while there may be check-ins this phone does not have', () => {
    for (const was of ANSWERS) expect(gapSince({ ...sure, answer: { was, at: LAST + 3 * DAY } })).toBeNull()
    expect(gapSince({ ...sure, failed: 'busy' })).toBeNull()
    for (const what of TROUBLES) {
      expect(gapSince({ ...sure, held: { ...sure.held, trouble: { stream: 9, what } } })).toBeNull()
    }
    const aside = (kind: Aside['kind']) => ({ ...sure, held: { ...sure.held, aside: [{ stream: 9, why: 'its own', kind }] } })
    expect(gapSince(aside('newer'))).toBeNull()
    expect(gapSince(aside('unreadable'))).toBeNull()
    // A second copy is of one this phone does have.
    expect(gapSince(aside('differs'))).not.toBeNull()
  })

  it('is not when the last to come was deleted since: they did check in', () => {
    const deleted = (latest: boolean) => ({ ...sure, held: { ...sure.held, deleted: { count: 1, latest } } })
    expect(gapSince(deleted(true))).toBeNull()
    expect(gapSince(deleted(false))).not.toBeNull()
  })

  it('names no cause, blames nobody, and raises no alarm', () => {
    const gap = gapSince(sure)
    if (gap === null) throw new Error('no gap')
    const words = gapWords(gap, LAST + 3 * DAY).join(' ')
    expect(words).not.toMatch(/miss|skip|forg|\blate\b|should|overdue|worr|urgent|emergency|check on/i)
    expect(words).toContain('There may have been none, or')
    // One deleted before it was sent is neither of the causes it could name, so a computer that
    // is off is an example and not the only other; and that one was deleted is not hinted at.
    expect(words).toContain('or there may be one that was not sent, as when')
    expect(words).not.toMatch(/delet|remov/i)
  })

  it('counts the days from now, though it was decided when the relay answered', () => {
    const gap = gapSince(sure)
    if (gap === null) throw new Error('no gap')
    const [first] = gapWords(gap, LAST + 5 * DAY)
    expect(first).toContain(`since ${dayWords(gap.last, LAST + 5 * DAY)}, 5 days ago`)
    // A clock set back since does not take back days that had gone by.
    expect(gapWords(gap, LAST - DAY)[0]).toContain('3 days ago')
  })
})

describe('the history’s days (KV-321)', () => {
  const taken = (capturedAt: string, timeZone?: string) => ({ capturedAt, ...(timeZone === undefined ? {} : { timeZone }) })
  const NOW = Date.parse('2026-12-27T12:00:00Z')

  it('puts each check-in under the day it was where it was taken, newest first', () => {
    // The first two are one evening in New York, across midnight UTC.
    const [a, b, c] = [
      taken('2026-12-20T23:00:00Z', 'America/New_York'),
      taken('2026-12-21T01:00:00Z', 'America/New_York'),
      taken('2026-12-24T15:00:00Z', 'America/New_York'),
    ]
    const days = byDay([a, b, c])
    expect(days.map((d) => d.checkIns)).toEqual([[c], [b, a]])
    expect(betweenWords(days[0]!, days[1])).toBe('No check-in is shown here for the 3 days between.')
    expect(betweenWords(days[1]!, undefined)).toBeNull()
  })

  it('says nothing of days that adjoin, or whose dates are not known', () => {
    const between = (x: string, y: string, zone?: string) => {
      const [later, earlier] = byDay([taken(x, zone), taken(y, zone)])
      return betweenWords(later!, earlier)
    }
    expect(between('2026-12-20T12:00:00Z', '2026-12-21T12:00:00Z', 'UTC')).toBeNull()
    expect(between('2026-12-20T12:00:00Z', '2026-12-22T12:00:00Z', 'UTC')).toMatch(/for the day between/)
    expect(between('2026-12-10T12:00:00Z', '2026-12-22T12:00:00Z')).toBeNull()
    // Neither missed, nor late, nor a reason for either (#44).
    expect(between('2026-12-10T12:00:00Z', '2026-12-22T12:00:00Z', 'UTC')).not.toMatch(/miss|skip|late|fail/i)
  })

  it('gives the year only of a day that is not this year’s', () => {
    expect(dayWords(taken('2026-12-20T12:00:00Z', 'UTC'), NOW)).not.toContain('2026')
    expect(dayWords(taken('2025-12-20T12:00:00Z', 'UTC'), NOW)).toContain('2025')
  })

  it('says where what is shown starts, and that it may not be all there is', () => {
    const words = startWords(taken('2026-12-08T12:00:00Z', 'UTC'), NOW)
    expect(words).toMatch(/earliest check-in shown here .*8.*may hold earlier ones/)
    // One held aside may be earlier still, and was shared (review of #322).
    expect(words).not.toContain('shared')
  })

  it('never puts one whose day is not known in another’s, as the chart does not (review of #322)', () => {
    for (const zone of [undefined, 'Mars/Olympus']) {
      expect(byDay([taken('2026-12-20T12:00:00Z', zone), taken('2026-12-20T12:05:00Z', zone)])).toHaveLength(2)
    }
  })

  it('says whose zone a date is in when its own could not be read (review of #322)', () => {
    expect(dayWords(taken('2026-12-20T12:00:00Z', 'Mars/Olympus'), NOW)).toMatch(/20.* \(your time zone\)$/)
    // Nothing better is knowable of one with no zone, so nothing is said (KV-166).
    expect(dayWords(taken('2026-12-20T12:00:00Z'), NOW)).not.toContain('time zone')
    expect(dayWords(taken('2026-12-20T12:00:00Z', 'UTC'), NOW)).not.toContain('time zone')
  })

  it('tells two nobody has named apart in one line', () => {
    const share = { id: 'a', name: null, ended: false }
    expect(called({ ...share, pairedAt: '2026-12-18T12:00:00Z' })).toMatch(/Someone you follow, paired .*18/)
    // On one day, too (review of #322).
    expect(called({ ...share, pairedAt: '2026-12-18T12:00:00Z' })).not.toBe(
      called({ ...share, pairedAt: '2026-12-18T12:07:00Z' }),
    )
    expect(called({ ...share, pairedAt: null })).toBe('Someone you follow')
    expect(called({ ...share, name: 'Mum', pairedAt: '2026-12-18T12:00:00Z' })).toBe('Mum')
  })
})

describe('a recovery card (KV-344)', () => {
  const ENDS = new Date(2027, 0, 1, 15, 40).getTime()

  it('says when sharing ends, what this phone does then, and who alone can call it off', () => {
    const words = inUseWords(ENDS, 'to-come').join(' ')
    expect(words).toContain('is set to end on')
    expect(words).toContain(new Date(ENDS).toLocaleDateString(undefined, { day: 'numeric', month: 'long' }))
    expect(words).toContain(new Date(ENDS).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }))
    expect(words).toContain('this phone deletes the check-ins')
    expect(words).toContain('Only their check-in computer can call it off')
  })

  it('never says it ended, or was called off, once the time has only passed', () => {
    for (const stage of ['due', 'unsettled'] as const) {
      const words = inUseWords(ENDS, stage).join(' ')
      expect(words).toContain('was set to end on')
      expect(words).not.toMatch(/is set to end|has ended\.$/)
    }
    expect(inUseWords(ENDS, 'unsettled').join(' ')).toContain('could not check that it ended')
  })

  it('finds nothing wrong until the relay has answered since the end, by its own clock too (review of #345)', () => {
    const stage = (now: number, kind?: 'received' | 'ended-unconfirmed' | 'unreachable', at = now) =>
      cardStage(ENDS, {
        answer:
          kind === undefined
            ? null
            : { at, was: kind === 'received' ? { kind, added: 0, trouble: null, ack: 'done' } : { kind } },
      }, now)
    const sure = ENDS + REQUEST_WINDOW_MS
    expect(stage(ENDS - 1, 'received')).toBe('to-come')
    // Opened days after, and not asked yet; or what is known came before the end.
    expect(stage(sure + 86_400_000)).toBe('due')
    expect(stage(sure + 86_400_000, 'received', ENDS - 1)).toBe('due')
    // The relay's clock may be that far behind this phone's.
    expect(stage(sure - 1, 'received')).toBe('due')
    // No signal says nothing about the ending.
    expect(stage(sure, 'unreachable')).toBe('due')
    expect(stage(sure, 'received')).toBe('unsettled')
    expect(stage(sure, 'ended-unconfirmed')).toBe('unsettled')
    expect(inUseWords(ENDS, 'due').join(' ')).not.toMatch(/could not|tell whoever/)
  })

  it('guesses at nobody, and is no alarm about the person', () => {
    for (const words of [
      ...inUseWords(ENDS, 'to-come'),
      ...inUseWords(ENDS, 'due'),
      ...inUseWords(ENDS, 'unsettled'),
      ...calledOffWords,
    ]) {
      expect(words).not.toMatch(/lost|stolen|removed you|urgent|emergency|warning|!/i)
    }
  })

  it('is on the one line there is for each person, whatever else is, until sharing has ended', () => {
    const nothing = { held: null, answer: null, failed: null, card: null }
    const inUse = { kind: 'in-use', endsAt: ENDS } as const
    const day = new Date(ENDS).toLocaleDateString(undefined, { day: 'numeric', month: 'long' })
    expect(atAGlance(nothing, 0)).toBe('Being read')
    expect(atAGlance({ ...nothing, failed: 'x', card: inUse }, ENDS - 1)).toBe(
      `Could not be read. Sharing is set to end on ${day}`,
    )
    expect(atAGlance({ ...nothing, card: inUse }, ENDS)).toBe(`Being read. Sharing was set to end on ${day}`)
    expect(atAGlance({ ...nothing, card: { kind: 'called-off' } }, 0)).toBe(
      'Being read. Sharing is no longer set to end, with a message to close',
    )
    expect(atAGlance({ ...nothing, held: { ended: true }, card: inUse }, 0)).toBe('Sharing has ended')
    expect(atAGlance({ ...nothing, held: { ended: true, left: true } }, 0)).toBe('No longer followed here')
  })
})
