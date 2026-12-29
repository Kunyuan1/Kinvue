import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CARD_WAIT_MS } from '@kinvue/core/sync/card'
import { ROUTES } from '@kinvue/core/sync/protocol'
import { CARD_USED } from '@kinvue/core/sync/vectors'
import { createRelayServer } from '../../relay/server'
import { createRelayStore, type RelayStore } from '../../relay/store'
import { listening } from '../../relay/tests/helpers'
import { type DeviceSecrets, publicKeys, signCard, signEnding, signRequest, signVoidCard } from '../main/envelope-seal'
import { type CardAnswer, createCardClient, makeCard } from '../main/recovery-card'
import { createRelayClient, createRelayTransport, type RelayClient } from '../main/relay-client'
import { createCardUse } from '../main/use-card'
import { USE_CLOSE_URL, USE_END_URL, USE_FIND_URL } from '../main/use-card-page'

/** Using a recovery card (KV-342): each press, what the page then says, and what was asked. */

const RELAY = 'https://relay.example'
const CODE = CARD_USED.shown
const NOW = Date.UTC(2026, 11, 29, 15)

const text = (html: string): string =>
  html
    .replace(/<style>[\s\S]*?<\/style>/, '')
    .replace(/<title>.*?<\/title>/, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n)))
    .replace(/\s+/g, ' ')
const finds = (code: string, address: string): string =>
  `${USE_FIND_URL}?${new URLSearchParams({ code, address }).toString()}`

const viewer = (n: number) => ({ viewer: `v-${String(n)}`, enrolledAt: NOW, fetchedAt: null })
const standing = (viewers = 2, use: { at: number; endsAt: number } | null = null): CardAnswer => ({
  outcome: 'standing',
  standing: {
    card: 'k',
    use: use === null ? null : { ...use, signature: null },
    viewers: Array.from({ length: viewers }, (_, n) => viewer(n)),
  },
})

/** The steps, over a relay that answers as each test says. */
function setUp(now = () => NOW) {
  const r = {
    asked: [] as string[],
    found: standing() as CardAnswer | Promise<CardAnswer>,
    uses: standing(2, { at: NOW, endsAt: NOW + CARD_WAIT_MS }) as CardAnswer | Promise<CardAnswer>,
    pages: [] as string[],
    /** The next page saying this is not drawn. */
    failsToDraw: null as string | null,
  }
  const use = createCardUse({
    draw: () => {
      const page = text(use.page())
      if (r.failsToDraw !== null && page.includes(r.failsToDraw)) {
        r.failsToDraw = null
        return Promise.reject(new Error('not drawn'))
      }
      r.pages.push(page)
      return Promise.resolve()
    },
    connect: ({ address }) => ({
      standing: () => {
        r.asked.push(`standing ${address}`)
        return Promise.resolve(r.found)
      },
      use: () => {
        r.asked.push(`use ${address}`)
        return Promise.resolve(r.uses)
      },
    }),
    now,
  })
  return { r, use, says: () => text(use.page()), find: (code = CODE, address = RELAY) => use.pressed(finds(code, address)) }
}

describe('finding the card', () => {
  it.each([
    ['', RELAY, 'Type the code on the card.', 'code'],
    [CODE.replace('4', '5'), RELAY, 'something in it is mistyped', 'code'],
    [CODE, ' ', "Type the relay's address on the card.", 'address'],
    [CODE, 'relay.example', '', 'address'],
    [CODE, 'http://relay.example', '', 'address'],
  ])('asks no relay with %o at %o, keeps what was typed, and points at the field', async (code, address, words, field) => {
    const { r, use, says, find } = setUp()
    expect(await find(code, address)).toBe('stays')
    expect(r.asked).toEqual([])
    expect(says()).toContain(words)
    expect(use.page()).toContain('role="alert"')
    const wrong = /<input id="(\w+)"[^>]*aria-invalid="true" autofocus>/.exec(use.page())
    expect(wrong?.[1]).toBe(field)
    if (code !== '') expect(use.page()).toContain(`value="${code}"`)
  })

  it('takes the code in lower case and without its dashes, and the address with its slash', async () => {
    const { r, says, find } = setUp()
    await find(` ${CODE.toLowerCase().replace(/-/g, ' ')} `, ` ${RELAY}/ `)
    expect(r.asked).toEqual([`standing ${RELAY}`])
    expect(r.pages[0]).toContain('Asking the relay…')
    expect(says()).toContain('2 phones can see the check-ins')
  })

  it.each<[CardAnswer, RegExp]>([
    [{ outcome: 'not-known' }, /does not know this card.*replaced by a newer one or cancelled/],
    [{ outcome: 'clock' }, /clock and the relay's differ too much/],
    [{ outcome: 'unreachable' }, /The relay did not answer/],
    [{ outcome: 'refused', status: 404 }, /was not the relay, or refused \(status 404\)/],
  ])('goes back to what was typed, saying why, with %o', async (answer, words) => {
    const { r, use, says, find } = setUp()
    r.found = answer
    await find()
    expect(says()).toMatch(words)
    expect(use.page()).toContain(`value="${CODE}"`)
    // Nothing found, so nothing to use.
    await use.pressed(USE_END_URL)
    expect(r.asked).toEqual([`standing ${RELAY}`])
  })

  it('uses nothing by finding, and holds the code on no page after', async () => {
    const { r, use, find } = setUp()
    await find()
    expect(r.asked).toEqual([`standing ${RELAY}`])
    expect(use.page()).not.toContain(CODE.slice(0, 9))
  })

  it('says a card used already is, and one whose 72 hours are over has ended sharing', async () => {
    const at = NOW - 1000
    const { r, use, says, find } = setUp()
    r.found = standing(2, { at, endsAt: at + CARD_WAIT_MS })
    await find()
    expect(says()).toContain('The card has been used')
    // It has nothing more to do.
    await use.pressed(USE_END_URL)
    expect(r.asked).toEqual([`standing ${RELAY}`])

    const later = setUp(() => at + CARD_WAIT_MS)
    later.r.found = standing(0, { at, endsAt: at + CARD_WAIT_MS })
    await later.find()
    expect(later.says()).toContain('Sharing has ended')
    expect(later.says()).not.toContain('can cancel')
  })
})

describe('using it', () => {
  it('uses it once, says when sharing ends, and lets go of the card', async () => {
    const { r, use, says, find } = setUp()
    await find()
    await use.pressed(USE_END_URL)
    expect(r.asked).toEqual([`standing ${RELAY}`, `use ${RELAY}`])
    expect(r.pages.at(-2)).toContain('Using the card…')
    expect(says()).toContain('The card has been used')
    await use.pressed(USE_END_URL)
    expect(r.asked).toHaveLength(2)
  })

  it('does nothing before a card is found', async () => {
    const { r, use, says } = setUp()
    await use.pressed(USE_END_URL)
    expect(r.asked).toEqual([])
    expect(says()).toContain('Recovery code')
  })

  it.each<[string, () => CardAnswer | Promise<CardAnswer>]>([
    ['no answer', () => ({ outcome: 'unreachable' })],
    ['a proxy’s 502', () => ({ outcome: 'refused', status: 502 })],
    ['a failure here', () => Promise.reject(new Error('no'))],
  ])('says it is not known with %s, never that it failed, and asks again', async (_what, lost) => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { r, use, says, find } = setUp()
    await find()
    r.uses = lost()
    await use.pressed(USE_END_URL)
    expect(says()).toContain('Not known whether the card was used')
    expect(says()).not.toContain('was not used, and nothing has changed')
    // Refused outright now, the first may still have been taken.
    r.uses = { outcome: 'refused', status: 400 }
    await use.pressed(USE_END_URL)
    expect(says()).toContain('Not known whether the card was used')
    r.uses = standing(2, { at: NOW, endsAt: NOW + CARD_WAIT_MS })
    await use.pressed(USE_END_URL)
    expect(says()).toContain('The card has been used')
    vi.restoreAllMocks()
  })

  it.each<[CardAnswer, RegExp]>([
    [{ outcome: 'clock' }, /clock.*The card was not used, and nothing has changed/],
    [{ outcome: 'refused', status: 422 }, /The relay refused.*The card was not used, and nothing has changed/],
  ])('says it was not used with %o, and can be pressed again', async (answer, words) => {
    const { r, use, says, find } = setUp()
    await find()
    r.uses = answer
    await use.pressed(USE_END_URL)
    expect(says()).toMatch(words)
    expect(says()).toContain('2 phones can see the check-ins')
    await use.pressed(USE_END_URL)
    expect(r.asked).toHaveLength(3)
  })

  it('starts over when the card was replaced or cancelled since it was found', async () => {
    const { r, use, says, find } = setUp()
    await find()
    r.uses = { outcome: 'not-known' }
    await use.pressed(USE_END_URL)
    expect(says()).toMatch(/does not know this card.*The card was not used/)
    expect(use.page()).toContain(`value="${RELAY}"`)
    await use.pressed(USE_END_URL)
    expect(r.asked).toHaveLength(2)
  })
})

describe('when a step goes wrong (review of #343)', () => {
  beforeEach(() => void vi.spyOn(console, 'error').mockImplementation(() => undefined))
  afterEach(() => void vi.restoreAllMocks())

  it('goes back to what was typed when finding fails, with nothing used', async () => {
    const { r, use, says, find } = setUp()
    r.found = Promise.reject(new Error('no'))
    expect(await find()).toBe('stays')
    expect(says()).toContain('Something went wrong on this computer. Looking for a card does not use it.')
    expect(says()).not.toContain('was not used')
    expect(use.page()).toContain(`value="${CODE}"`)
    expect(r.pages.at(-1)).not.toContain('Asking the relay')
    r.found = standing()
    await find()
    expect(says()).toContain('2 phones can see')
    // What is logged has no code in it.
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(CODE.slice(0, 9))
  })

  it('says a card was used though the page that says so first failed to draw', async () => {
    const { r, use, says, find } = setUp()
    await find()
    r.failsToDraw = 'The card has been used'
    await use.pressed(USE_END_URL)
    expect(r.pages.at(-1)).toContain('The card has been used')
    expect(says()).toContain('The card has been used')
  })

  it('says it is not known when it fails as the card is being used', async () => {
    const { r, use, says, find } = setUp()
    await find()
    r.failsToDraw = 'Using the card…'
    await use.pressed(USE_END_URL)
    expect(says()).toContain('Not known whether the card was used')
    await use.pressed(USE_END_URL)
    expect(says()).toContain('The card has been used')
  })

  it('never says it was not used once a try went unanswered, even when the relay no longer knows it', async () => {
    const { r, use, says, find } = setUp()
    await find()
    r.uses = { outcome: 'unreachable' }
    await use.pressed(USE_END_URL)
    // Taken, then cancelled at the check-in computer, which made another.
    r.uses = { outcome: 'not-known' }
    await use.pressed(USE_END_URL)
    expect(says()).toContain('The relay does not know this card.')
    expect(says()).not.toMatch(/was not used|nothing has changed/)
  })
})

describe('the window', () => {
  it('closes by its button, even while the relay is asked', async () => {
    const { r, use, find } = setUp()
    r.found = new Promise(() => undefined)
    void find()
    expect(await use.pressed(USE_CLOSE_URL)).toBe('close')
  })

  it('takes one press at a time', async () => {
    const { r, use, find } = setUp()
    await find()
    let answer = (_: CardAnswer): void => undefined
    r.uses = new Promise((resolve) => (answer = resolve))
    const first = use.pressed(USE_END_URL)
    expect(await use.pressed(USE_END_URL)).toBe('stays')
    answer(standing(2, { at: NOW, endsAt: NOW + CARD_WAIT_MS }))
    await first
    expect(r.asked).toEqual([`standing ${RELAY}`, `use ${RELAY}`])
  })

  it('draws nothing once gone while the card is being used, which still goes ahead', async () => {
    const { r, use, find } = setUp()
    await find()
    let answer = (_: CardAnswer): void => undefined
    r.uses = new Promise((resolve) => (answer = resolve))
    const using = use.pressed(USE_END_URL)
    await vi.waitFor(() => expect(r.asked).toHaveLength(2))
    use.closed()
    const drawn = r.pages.length
    answer(standing(2, { at: NOW, endsAt: NOW + CARD_WAIT_MS }))
    expect(await using).toBe('stays')
    expect(r.pages).toHaveLength(drawn)
  })

  it('draws nothing once gone, and holds neither the card nor what was typed', async () => {
    const { r, use, find } = setUp()
    let answer = (_: CardAnswer): void => undefined
    r.found = new Promise((resolve) => (answer = resolve))
    const finding = find()
    await vi.waitFor(() => expect(r.asked).toHaveLength(1))
    use.closed()
    const drawn = r.pages.length
    answer(standing())
    await finding
    await use.pressed(USE_END_URL)
    expect(r.pages).toHaveLength(drawn)
    expect(r.asked).toEqual([`standing ${RELAY}`])
    expect(use.page()).not.toContain(CODE)
  })
})

describe('against the relay', () => {
  let dir: string
  let store: RelayStore
  let server: Server
  let address: string
  let clock: number
  let device: RelayClient
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kinvue-use-'))
    store = createRelayStore(join(dir, 'relay.json'))
    clock = Date.now()
    server = createRelayServer({ store, now: () => clock })
    address = await listening(server)
    const fresh = (): DeviceSecrets => ({
      signSeed: new Uint8Array(randomBytes(32)),
      receiveSecret: new Uint8Array(randomBytes(32)),
    })
    const secrets = fresh()
    device = createRelayClient(
      createRelayTransport({
        address,
        signer: {
          keys: () => publicKeys(secrets),
          sign: (request) => signRequest(secrets, request),
          signEnding: (v) => signEnding(secrets, v),
          signCard: (card) => signCard(secrets, card),
          signVoidCard: (card) => signVoidCard(secrets, card),
        },
        now: () => clock,
        fetch,
      }),
    )
    await device.enrol(await store.issueToken(clock))
    const ana = await publicKeys(fresh())
    await store.enrolViewer(ana.key, ana.receiveKey, clock)
  })
  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve))
    await rm(dir, { recursive: true, force: true })
  })

  it('finds a card this computer never made, uses it though the answer is lost, and sees it end', async () => {
    const card = await makeCard(device, null)
    if (card.outcome !== 'made') throw new Error(card.outcome)
    let lose = true
    const use = createCardUse({
      draw: () => Promise.resolve(),
      now: () => clock,
      connect: (options) =>
        createCardClient({
          ...options,
          now: () => clock,
          fetch: async (input, init) => {
            const answer = await fetch(input, init)
            if (lose && new URL(String(input)).pathname === ROUTES.cardUse) throw new TypeError('network')
            return answer
          },
        }),
    })
    await use.pressed(finds(card.code, address))
    expect(text(use.page())).toContain('1 phone can see the check-ins')
    expect((await store.cardStanding(clock)).use).toBeNull()
    await use.pressed(USE_END_URL)
    expect(text(use.page())).toContain('Not known whether')
    lose = false
    await use.pressed(USE_END_URL)
    expect(text(use.page())).toContain('The card has been used')
    expect((await store.cardStanding(clock)).use?.at).toBe(clock)
    clock += CARD_WAIT_MS
    await use.pressed(finds(card.code, address))
    expect(text(use.page())).toContain('Sharing has ended')
  })
})
