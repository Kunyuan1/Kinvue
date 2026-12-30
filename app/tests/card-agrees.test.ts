import { generateKeyPairSync, sign } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { CARD_WAIT_MS, cardUseBytes, type CardStanding } from '@kinvue/core/sync/card'
import { REFUSED } from '@kinvue/core/sync/protocol'
import { agreeCard, type CardAgreed, noteUse } from '../main/card-agrees'
import type { CardsKept } from '../main/device-viewers'
import { UNFINISHED_MS } from '../main/recovery-card'
import type { RelayAnswer, RelayClient } from '../main/relay-client'

/**
 * Telling a relay again which recovery card is good (KV-352): each way it can go, against a relay
 * stood in for. `caregiver/tests/restored-relay.test.ts` has a real one, its file put back.
 */

const ADDRESS = 'https://relay.example'
const key = (n: number): string => Buffer.alloc(32, n).toString('base64url')
const [GOOD, OLD, OTHER] = [key(1), key(2), key(3)]
const NONE: CardsKept = { current: null, making: null, void: [] }
const good = (usedAt: number | null = null, address = ADDRESS): CardsKept => ({
  current: { key: GOOD, address, usedAt },
  making: null,
  void: [],
})
const old = (told = true, current: CardsKept['current'] = null): CardsKept => ({
  current,
  making: null,
  void: [{ key: OLD, address: ADDRESS, told }],
})
const NOW = 1_000_000_000
const USE = { at: 5, endsAt: 5 + CARD_WAIT_MS, signature: null }
const DONE: RelayAnswer = { status: 204, body: null }
const FAILED: RelayAnswer = { status: 503, body: null }

/** The relay with `card`, and how it answers each ask; and what this device kept and wrote. */
function stand(kept: CardsKept | null, card: string | null, use: CardStanding['use'] = null) {
  const s = {
    kept,
    standing: { status: 200, body: { card, use, viewers: [] } } as RelayAnswer | null,
    drops: DONE as RelayAnswer | null,
    sets: DONE as RelayAnswer | null,
    asked: [] as string[],
    wrote: [] as string[],
    failures: [] as string[],
    /** Run as the relay is asked, before it answers. */
    onAsk: (_what: string): void => undefined,
  }
  const asks = (what: string, answer: () => RelayAnswer | null) => {
    s.asked.push(what)
    s.onAsk(what)
    return Promise.resolve(answer())
  }
  const client = {
    address: ADDRESS,
    card: () => asks('card', () => s.standing),
    dropCard: (k: string) => asks(`drop ${k}`, () => s.drops),
    setCard: (k: string, replaces: string | null) => asks(`set ${k} for ${String(replaces)}`, () => s.sets),
  } as unknown as RelayClient
  const viewers = {
    cards: {
      now: () => s.kept,
      making: () => Promise.reject(new Error('none is made here')),
      made: () => Promise.reject(new Error('none is made here')),
      settled: (k: string, came: string) => {
        s.wrote.push(`${came} ${k}`)
        return Promise.resolve()
      },
      voided: (k: string, address: string, told: boolean) => {
        s.wrote.push(`void ${k} ${String(told)}${address === ADDRESS ? '' : ` at ${address}`}`)
        return Promise.resolve()
      },
      used: (k: string, at: number | null) => {
        s.wrote.push(`used ${k} ${String(at)}`)
        return Promise.resolve()
      },
    },
  }
  const run = (): Promise<CardAgreed> =>
    agreeCard({ client, viewers, before: kept, now: NOW, failed: (err) => void s.failures.push(String(err)) })
  return { s, viewers, run }
}
const SAID: CardAgreed = { forgot: false, unfinished: false, card: 'unsure', calledOff: false, useLost: false }

describe('telling the relay again which recovery card is good (KV-352)', () => {
  it('asks nothing with no card known, or none that can be told', async () => {
    for (const kept of [NONE, null]) {
      const { s, run } = stand(kept, OTHER)
      expect(await run()).toEqual(SAID)
      expect(s.asked).toEqual([])
    }
  })

  it('leaves alone the relay that has it', async () => {
    const { s, run } = stand(good(), GOOD)
    expect(await run()).toEqual({ ...SAID, card: 'works' })
    expect(s.asked).toEqual(['card'])
    expect(s.wrote).toEqual([])
  })

  it('gives it back to one with none', async () => {
    const { s, run } = stand(good(), null)
    expect(await run()).toEqual({ ...SAID, card: 'works', forgot: true })
    expect(s.asked).toEqual(['card', `set ${GOOD} for null`])
  })

  it('takes a void one away first, in use or not, then gives back the one made last', async () => {
    for (const use of [null, USE]) {
      const { s, run } = stand(old(true, good().current), OLD, use)
      expect(await run()).toEqual({ ...SAID, card: 'works', forgot: true, calledOff: use !== null })
      expect(s.asked).toEqual(['card', `drop ${OLD}`, `set ${GOOD} for null`])
    }
  })

  it('says there is no card, once a void one is taken away and none was made since', async () => {
    const { run } = stand(old(), OLD)
    expect(await run()).toEqual({ ...SAID, card: null, forgot: true })
    expect(await stand(old(), null).run()).toEqual({ ...SAID, card: null })
  })

  it('takes one called off with no answer for one never told, not for a restore', async () => {
    const { s, run } = stand(old(false), OLD, USE)
    expect(await run()).toEqual({ ...SAID, card: null })
    expect(s.wrote).toEqual([`void ${OLD} true`])
  })

  // Review of #354: left as unheard, one a backup brought back later was dropped with nothing said.
  it('takes one the relay does not have for one it has heard of, with nothing more asked', async () => {
    for (const card of [null, OTHER]) {
      const { s, run } = stand(old(false), card)
      expect(await run()).toMatchObject({ forgot: false, calledOff: false })
      expect(s.asked).toEqual(['card'])
      expect(s.wrote).toEqual([`void ${OLD} true`])
    }
    const known = stand(old(true), null)
    await known.run()
    expect(known.s.wrote).toEqual([])
    const silent = stand(old(false), null)
    silent.s.standing = null
    await silent.run()
    expect(silent.s.wrote).toEqual([])
  })

  // Second review of #354: a new relay, which never had it, would have settled a cancel for the old.
  it('takes nothing for heard from a relay the card was never for', async () => {
    const elsewhere = { ...NONE, void: [{ key: OLD, address: 'https://before.example', told: false }] }
    const { s, run } = stand(elsewhere, null)
    expect(await run()).toMatchObject({ forgot: false })
    expect(s.wrote).toEqual([])
    // Moved with what it had, it does have it: taken away, and heard there.
    const moved = stand(elsewhere, OLD)
    expect(await moved.run()).toMatchObject({ forgot: false })
    expect(moved.s.asked).toEqual(['card', `drop ${OLD}`])
    expect(moved.s.wrote).toEqual([`void ${OLD} true`])
  })

  // Second review of #354: closed before the answer was written, the app went by the card before.
  describe('one it was being asked to take when this computer last wrote', () => {
    const making = (more: Partial<NonNullable<CardsKept['making']>> = {}, gone: CardsKept['void'] = []): CardsKept => ({
      ...good(),
      making: { key: OTHER, address: ADDRESS, replaces: GOOD, at: NOW - UNFINISHED_MS, ...more },
      void: gone,
    })

    it('is made, when the relay has it', async () => {
      for (const [use, card] of [[null, 'works'], [USE, null]] as const) {
        const { s, run } = stand(making(), OTHER, use)
        expect(await run()).toEqual({ ...SAID, card })
        expect(s.wrote).toEqual([`made ${OTHER}`])
        expect(s.asked).toEqual(['card'])
      }
    })

    it('is not made, when it has the one before and nobody can finish it any more', async () => {
      const could = stand(making(), GOOD)
      expect(await could.run()).toEqual(SAID)
      expect(could.s.wrote).toEqual([])
      const gone = stand(making({ at: NOW - UNFINISHED_MS - 1 }), GOOD)
      expect(await gone.run()).toEqual(SAID)
      expect(gone.s.wrote).toEqual([`not-made ${OTHER}`])
    })

    it('has the one before it given back to no relay that has neither', async () => {
      for (const card of [null, key(4)]) {
        const { s, run } = stand(making(), card)
        expect(await run()).toEqual({ ...SAID, forgot: true })
        expect(s.asked).toEqual(['card'])
        expect(s.wrote).toEqual([`unknown ${OTHER}`])
      }
    })

    it('was never taken, when the one before was called off or taken away since', async () => {
      const gone = [{ key: OLD, address: ADDRESS, told: true }]
      const { s, run } = stand(making({ replaces: OLD }, gone), null)
      expect(await run()).toEqual({ ...SAID, unfinished: true })
      expect(s.wrote).toEqual([`not-made ${OTHER}`])
      const none = stand({ ...making({ replaces: OLD }, gone), current: null }, null)
      expect(await none.run()).toEqual(SAID)
    })

    it('is settled by no other relay, and not once something else was done here', async () => {
      const other = stand(making({ address: 'https://before.example' }), null)
      expect(await other.run()).toEqual(SAID)
      const meanwhile = stand(making(), null)
      meanwhile.s.onAsk = () => (meanwhile.s.kept = good())
      expect(await meanwhile.run()).toEqual(SAID)
      expect([...other.s.wrote, ...meanwhile.s.wrote]).toEqual([])
    })
  })

  it('never touches a card it knows nothing of, in use or not', async () => {
    for (const kept of [good(), old()]) {
      for (const use of [null, USE]) {
        const { s, run } = stand(kept, OTHER, use)
        expect(await run()).toEqual(SAID)
        expect(s.asked).toEqual(['card'])
      }
    }
  })

  it('gives it to no relay but the one printed on it', async () => {
    const { s, run } = stand(good(null, 'https://before.example'), null)
    expect(await run()).toEqual(SAID)
    expect(s.asked).toEqual(['card'])
  })

  it('says once that the relay forgot a use, and nothing while the card is in use', async () => {
    const lost = stand(good(5), GOOD)
    expect(await lost.run()).toEqual({ ...SAID, card: 'works', forgot: true, useLost: true })
    expect(lost.s.wrote).toEqual([`used ${GOOD} null`])
    expect(await stand(good(5), GOOD, USE).run()).toEqual({ ...SAID, card: null })
    // The relay from before the card, too: given back, and its use not.
    expect(await stand(good(5), null).run()).toMatchObject({ card: 'works', forgot: true, useLost: true })
  })

  it('is to be asked again with no answer, or a failure, and not after a refusal', async () => {
    for (const answer of [null, FAILED]) {
      const asking = stand(good(), null)
      asking.s.standing = answer
      expect(await asking.run()).toEqual({ ...SAID, unfinished: true })
      const giving = stand(good(), null)
      giving.s.sets = answer
      expect(await giving.run()).toEqual({ ...SAID, unfinished: true })
      expect(giving.s.failures).toHaveLength(1)
      const dropping = stand(old(true, good().current), OLD, USE)
      dropping.s.drops = answer
      expect(await dropping.run()).toEqual({ ...SAID, unfinished: true })
      expect(dropping.s.asked).toEqual(['card', `drop ${OLD}`])
    }
    const refused = stand(good(), null)
    refused.s.sets = { status: 409, body: { error: REFUSED.cardChanged } }
    expect(await refused.run()).toEqual(SAID)
    expect(refused.s.failures).toHaveLength(1)
  })

  it('has nothing to say of a card once one ended every share', async () => {
    const { s, run } = stand(good(), null)
    s.standing = { status: 410, body: { error: REFUSED.retired } }
    expect(await run()).toEqual({ ...SAID, card: null })
    expect(s.asked).toEqual(['card'])
  })

  it('forgot nothing when the 72 hours run out as it is told (review of #354)', async () => {
    const ended: RelayAnswer = { status: 410, body: { error: REFUSED.retired } }
    const dropping = stand(old(true, good().current), OLD, USE)
    dropping.s.drops = ended
    const giving = stand(good(), null)
    giving.s.sets = ended
    for (const { s, run } of [dropping, giving]) {
      expect(await run()).toEqual({ ...SAID, card: null })
      expect(s.asked).toHaveLength(2)
      expect(s.failures).toEqual([])
    }
  })

  it('acts on nothing made or called off here meanwhile', async () => {
    // Made as the relay was asked: the one before it is not given back over it.
    const asking = stand(good(), null)
    asking.s.onAsk = () => (asking.s.kept = { current: { key: OTHER, address: ADDRESS, usedAt: null }, making: null, void: [{ key: GOOD, address: ADDRESS, told: true }] })
    expect(await asking.run()).toEqual(SAID)
    expect(asking.s.asked).toEqual(['card'])
    // As the void one was taken away.
    const dropping = stand(old(true, good().current), OLD)
    dropping.s.onAsk = (what) => {
      if (what.startsWith('drop')) dropping.s.kept = { ...NONE, void: [OLD, GOOD].map((key) => ({ key, address: ADDRESS, told: true })) }
    }
    expect(await dropping.run()).toMatchObject({ card: 'unsure', forgot: true })
    expect(dropping.s.asked).toEqual(['card', `drop ${OLD}`])
    // As it was given back, which the relay then refused: nothing went wrong.
    const giving = stand(good(), null)
    giving.s.sets = { status: 409, body: { error: REFUSED.cardChanged } }
    giving.s.onAsk = (what) => {
      if (what.startsWith('set')) giving.s.kept = NONE
    }
    expect(await giving.run()).toEqual(SAID)
    expect(giving.s.failures).toEqual([])
  })

  it('throws nothing when it cannot be asked, as with the keys locked', async () => {
    const { s, run } = stand(good(), null)
    s.onAsk = () => {
      throw new Error('locked')
    }
    expect(await run()).toEqual(SAID)
    expect(s.failures).toEqual(['Error: locked'])
  })
})

describe('noting that the card was used', () => {
  const pair = generateKeyPairSync('ed25519')
  const CARD = pair.publicKey.export({ format: 'jwk' }).x ?? ''
  const signature = sign(null, Buffer.from(cardUseBytes(5), 'utf8'), pair.privateKey).toString('base64url')
  const used = (more: Partial<NonNullable<CardStanding['use']>> = {}): CardStanding => ({
    card: CARD,
    use: { at: 5, endsAt: 5 + CARD_WAIT_MS, signature, ...more },
    viewers: [],
  })
  const having = (usedAt: number | null = null): CardsKept => ({ current: { key: CARD, address: ADDRESS, usedAt }, making: null, void: [] })

  it('by the card’s own signature, once, and never on the relay’s word', async () => {
    const { s, viewers } = stand(having(), null)
    await noteUse(viewers, used({ signature: null }))
    await noteUse(viewers, used({ at: 6 }))
    await noteUse(viewers, { card: CARD, use: null, viewers: [] })
    expect(s.wrote).toEqual([])
    await noteUse(viewers, used())
    expect(s.wrote).toEqual([`used ${CARD} 5`])
    s.kept = having(5)
    await noteUse(viewers, used())
    expect(s.wrote).toHaveLength(1)
  })

  it('and of no card but the one made last', async () => {
    const { s, viewers } = stand(good(), null)
    await noteUse(viewers, used())
    expect(s.wrote).toEqual([])
  })
})
