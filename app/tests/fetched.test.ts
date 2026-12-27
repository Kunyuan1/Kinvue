import { describe, expect, it } from 'vitest'
import {
  DELIVERY_RETENTION_MS,
  MAX_DELIVERIES_KEPT_PER_VIEWER,
  REQUEST_WINDOW_MS,
} from '@kinvue/core/sync/protocol'
import { fetchedIn } from '../main/fetched'
import type { RelayAnswer } from '../main/relay-client'
import {
  FETCHED_CUT,
  FETCHED_MEANS,
  fetchedDays,
  fetchedLine,
  fetchedNotAsked,
  fetchedTitle,
} from '../shared/sharing'

/**
 * When each viewer's phone fetched check-ins, as read from the relay's answer (KV-311).
 * `device-pairing-relay.test.ts` reads it from the real relay's.
 */

const NOW = Date.UTC(2026, 11, 27, 12)
const HOUR = 60 * 60 * 1000
const ANA = Buffer.alloc(32, 1).toString('base64url')
const BEN = Buffer.alloc(32, 2).toString('base64url')

const answer = (viewers: unknown, status = 200): RelayAnswer => ({ status, body: { viewers } })
const of = (fetchedAt: unknown, viewer: unknown = ANA): Record<string, unknown> => ({
  viewer,
  fetchedAt,
  ackedThrough: 0,
  highestWaiting: null,
})

describe('reading the relay’s record', () => {
  it('gives each viewer’s times, in order, whatever order the relay’s clock left them in', () => {
    const read = fetchedIn(answer([of([NOW - HOUR, NOW - 3 * HOUR, NOW]), of([], BEN)]), NOW)
    expect(read?.get(ANA)?.times).toEqual([NOW - 3 * HOUR, NOW - HOUR, NOW])
    expect(read?.get(BEN)?.times).toEqual([])
  })

  it('never reads an acknowledgement as a fetch: a phone that says nothing still shows', () => {
    const quiet = { ...of([NOW - HOUR]), ackedThrough: 0, highestWaiting: 9 }
    expect(fetchedIn(answer([quiet]), NOW)?.get(ANA)?.times).toEqual([NOW - HOUR])
    const loud = { ...of([]), ackedThrough: 9 }
    expect(fetchedIn(answer([loud]), NOW)?.get(ANA)?.times).toEqual([])
  })

  it('leaves out times older than the window, so the 30 days it says are true', () => {
    const edge = NOW - DELIVERY_RETENTION_MS
    expect(fetchedIn(answer([of([edge, edge + 1])]), NOW)?.get(ANA)?.times).toEqual([edge + 1])
  })

  it('allows the two clocks the difference a signed request does, and no more', () => {
    const ahead = NOW + REQUEST_WINDOW_MS
    expect(fetchedIn(answer([of([ahead])]), NOW)?.get(ANA)?.times).toEqual([ahead])
    expect(fetchedIn(answer([of([ahead + 1])]), NOW)?.get(ANA)).toBeNull()
  })

  it.each([
    ['no answer', null],
    ['a refusal', answer([of([])], 401)],
    ['no viewers', { status: 200, body: {} }],
    ['no body', { status: 200, body: null }],
  ] as Array<[string, RelayAnswer | null]>)('says it cannot tell of anyone from %s', (_, given) => {
    expect(fetchedIn(given, NOW)).toBeNull()
  })

  it.each([
    ['no times', [{ viewer: ANA }]],
    ['times that are not a list', [of('yesterday')]],
    ['a time that is not a number', [of(['2026-12-27'])]],
    ['a time that is no whole number', [of([NOW - 0.5])]],
    ['a time before there were any', [of([-1])]],
    ['one bad time among good ones', [of([NOW - HOUR, null])]],
    ['two entries', [of([NOW]), of([])]],
    ['three entries', [of([NOW]), of([]), of([NOW])]],
    ['more times than the relay keeps', [of(Array.from({ length: MAX_DELIVERIES_KEPT_PER_VIEWER + 1 }, () => NOW))]],
  ] as Array<[string, unknown[]]>)(
    'says it cannot tell of a viewer with %s, never that they fetched nothing, and still tells of the rest (review of #312)',
    (_, theirs) => {
      const read = fetchedIn(answer([...theirs, of([NOW - HOUR], BEN)]), NOW)
      expect(read?.get(ANA)).toBeNull()
      expect(read?.get(BEN)?.times).toEqual([NOW - HOUR])
    },
  )

  it('leaves whoever an unreadable key was as not listed, and still tells of the rest', () => {
    const read = fetchedIn(answer([of([NOW], 'ana'), null, of([NOW], BEN)]), NOW)
    expect([...(read?.keys() ?? [])]).toEqual([BEN])
  })

  it('takes a list as long as the relay keeps as one that may have been cut', () => {
    const times = Array.from({ length: MAX_DELIVERIES_KEPT_PER_VIEWER }, (_, i) => NOW - i)
    const cut = (t: number[]) => fetchedIn(answer([of(t)]), NOW)?.get(ANA)?.mayBeCut
    expect(cut(times)).toBe(true)
    expect(cut(times.slice(1))).toBe(false)
    // Of the list as it came: one time past this computer's window hides none of that (review of #312).
    expect(cut([...times.slice(1), NOW - DELIVERY_RETENTION_MS])).toBe(true)
  })
})

describe('saying it', () => {
  // Local times, as the screen says them.
  const at = (day: number, hour: number): number => new Date(2026, 11, day, hour, 5).getTime()

  it('says the last time, no record in the window, and not known, each apart', () => {
    const last = fetchedLine('Ana', { times: [at(1, 8), at(26, 9)] })
    expect(last).toMatch(/^Ana's phone last fetched check-ins on .*26.* at .*05/)
    expect(fetchedLine('Ana', { times: [] })).toBe(
      "The relay has no record of Ana's phone fetching check-ins in the last 30 days.",
    )
    expect(fetchedLine('Ana', { times: null })).toMatch(/is not known\.$/)
  })

  it('lists every time, newest first, a line to a day', () => {
    const days = fetchedDays([at(24, 8), at(26, 9), at(26, 21)])
    expect(days).toHaveLength(2)
    expect(days[0]).toMatch(/26.*: .*:05.*, .*:05/)
    expect(days[1]).toMatch(/24/)
    expect(fetchedTitle('Ana', [1, 2, 3])).toContain('(3)')
  })

  it('never says anyone looked, and says what the times are not (#224, T1)', () => {
    const said = [
      FETCHED_MEANS,
      FETCHED_CUT,
      fetchedNotAsked('Ana'),
      fetchedTitle('Ana', [NOW]),
      ...[null, [], [NOW]].map((times) => fetchedLine('Ana', { times })),
    ]
    for (const s of said) expect(s).not.toMatch(/look|\bsaw\b|\bread\b|viewed|collected/i)
    expect(FETCHED_MEANS).toMatch(/do not show how often anyone opened the app/)
    expect(FETCHED_MEANS).toMatch(/already had/)
    expect(FETCHED_MEANS).toMatch(/a little off/)
    expect(FETCHED_MEANS).toMatch(/runs the relay, they could change what it says/)
    expect(FETCHED_CUT).toContain(String(MAX_DELIVERIES_KEPT_PER_VIEWER))
  })
})
