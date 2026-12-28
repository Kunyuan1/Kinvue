import { describe, expect, it } from 'vitest'
import type { Aside, Trouble } from '../check-ins'
import { NewerKeptError } from '../keeping'
import type { Received } from '../receive'
import { answerWords, asideWords, latestDay, notToday, storageWords, troubleWords } from '../screens/words'

/** What the phone says when it is not simply a check-in (KV-318). */

const TROUBLES: Trouble['what'][] = ['missing', 'unopened', 'unsigned', 'misplaced', 'changed']
const ANSWERS: Received[] = [
  { kind: 'unreachable' },
  { kind: 'not-known' },
  { kind: 'clock' },
  { kind: 'refused', status: 500 },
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
    for (const words of said) expect(words).toContain('what this phone already had')
  })

  it('says nothing of a delivery that went well, or was only not acknowledged yet', () => {
    for (const ack of ['done', 'owed'] as const) {
      expect(answerWords({ kind: 'received', added: 1, trouble: null, ack })).toBeNull()
    }
    expect(answerWords({ kind: 'ended' })).toBeNull()
    expect(answerWords({ kind: 'received', added: 0, trouble: null, ack: 'refused' })).toContain('may say')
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
    expect(notToday(taken, Date.parse('2026-12-26T15:01:00Z'))).toMatch(/No check-in from today.*26/)
  })

  it('says nothing of a check-in dated after today: that clock is wrong, not the day', () => {
    expect(notToday(at('2026-12-28T03:00:00.000Z', TOKYO), Date.parse('2026-12-26T03:00:00Z'))).toBeNull()
  })
})
