import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { createAskLimit, OUTBOX_ASKS, PAGE_ASKS } from '../main/ask-limit'
import { POLL_MS } from '@renderer/components/SharingSettings'

/** How often the relay may be asked, whatever the page does (KV-311, #36's T4). */

/** A limit over a clock that moves only when a turn waits, or a test moves it. */
function limited(burst: number, everyMs: number) {
  const clock = { at: 1000 }
  const waited: number[] = []
  const limit = createAskLimit(
    { burst, everyMs },
    () => clock.at,
    (ms) => {
      waited.push(ms)
      return Promise.resolve()
    },
  )
  return { clock, waited, turn: () => limit.turn() }
}

describe('a limit on asking', () => {
  it('lets a burst go at once, then one each interval, however many are asked together', async () => {
    const t = limited(3, 1000)
    for (let i = 0; i < 6; i++) await t.turn()
    expect(t.waited).toEqual([1000, 2000, 3000])
  })

  it('gives the burst back with time, and never more than the burst', async () => {
    const t = limited(3, 1000)
    for (let i = 0; i < 3; i++) await t.turn()
    t.clock.at += 1000
    await t.turn()
    expect(t.waited).toEqual([])
    await t.turn()
    expect(t.waited).toEqual([1000])
    // A day quiet is worth one burst, not a day of them.
    t.clock.at += 24 * 60 * 60 * 1000
    for (let i = 0; i < 4; i++) await t.turn()
    expect(t.waited).toEqual([1000, 1000])
  })

  it('never makes a pairing’s own polling wait', async () => {
    const t = limited(PAGE_ASKS.burst, PAGE_ASKS.everyMs)
    // An hour of polls, each of which can ask twice: the pairing, then the viewers.
    for (let at = 0; at < 60 * 60 * 1000; at += POLL_MS) {
      t.clock.at = at
      await t.turn()
      await t.turn()
    }
    expect(t.waited).toEqual([])
  })

  it('leaves a pairing no wait inside the time its stall allows, even polled as fast as it answers', async () => {
    // Its own limit is all that can make it wait. What one poll could wait there, with every
    // earlier one already answered, is one interval a request.
    const t = limited(PAGE_ASKS.burst, PAGE_ASKS.everyMs)
    for (let i = 0; i < 100; i++) {
      const before = t.waited.length
      await t.turn()
      t.clock.at += t.waited.slice(before).reduce((sum, ms) => sum + ms, 0)
    }
    expect(Math.max(...t.waited)).toBeLessThanOrEqual(PAGE_ASKS.everyMs)
  })

  it('bounds what a page asking without end can make of the relay', async () => {
    const t = limited(PAGE_ASKS.burst, PAGE_ASKS.everyMs)
    for (let i = 0; i < 1000; i++) await t.turn()
    expect(t.waited.at(-1)).toBe((1000 - PAGE_ASKS.burst) * PAGE_ASKS.everyMs)
  })

  it('lets a pass over several viewers’ full mailboxes go without waiting', () => {
    // 256 envelopes a mailbox, 64 a post: four posts each, and one read of where they stand.
    expect(OUTBOX_ASKS.burst).toBeGreaterThanOrEqual(1 + 4 * 8)
  })
})

describe('main', () => {
  const main = readFileSync(new URL('../main/index.ts', import.meta.url), 'utf8')

  it('holds each asker to a limit of its own, made once', () => {
    const made = /const limits: Record<Asker, AskLimit> = \{([^}]*)\};/.exec(main)?.[1] ?? ''
    expect(made.trim().split(/,\s*/).filter(Boolean)).toEqual([
      'page: createAskLimit(PAGE_ASKS)',
      'pairing: createAskLimit(PAGE_ASKS)',
      'removal: createAskLimit(PAGE_ASKS)',
      'outbox: createAskLimit(OUTBOX_ASKS)',
    ])
    expect(main.match(/createAskLimit\(/g)).toHaveLength(4)
    expect(main).toMatch(/turn: \(\) => limits\[asker\]\.turn\(\)/)
    // The one transport there is: none is made without a limit.
    expect(main.match(/createRelayTransport\(/g)).toHaveLength(1)
  })
})
