import { createHash, randomBytes } from 'node:crypto'
import sodium from 'libsodium-wrappers'
import {
  CARD_RANDOM_CHARS,
  cardCheckInput,
  cardCheckOf,
  cardEndingBytes,
  cardRandom,
  cardSeedInput,
  type CardStanding,
  cardUseBytes,
  checkCardStanding,
  readCard,
  showCard,
  type UseCard,
} from '@kinvue/core/sync/card'
import { REFUSED, requestBytes, ROUTES, type SignedRequest } from '@kinvue/core/sync/protocol'
import { createSignedRequests, errorOf, type RelayAnswer, type RelayClient } from './relay-client'

/**
 * The recovery card on a computer (KV-332): made at the check-in device, and used from any
 * computer the app is on by typing its code. What it is and what it signs is core's
 * (`core/sync/card.ts`); this holds the library, and asks the relay.
 *
 * - **The code is written nowhere but on paper.** `makeCard` hands it back once, to be printed,
 *   and no file has it: a copy on the check-in device would be a second way to its shares for
 *   whoever reads its files, and gone with it on the day it is needed. **It is in memory
 *   meanwhile**, as text, which cannot be overwritten: for as long as a `CardKey` or a way to ask
 *   `again` is held, and until it is collected after. Whoever could read this process's memory
 *   then has the card (review of #333), so a screen lets go of both as soon as it is done.
 * - **Handed back only once the relay has it.** A code the relay does not know ends nothing,
 *   and would be found out on that same day.
 * - **Used, it signs for everyone at once** and is not needed again: the relay holds the wait.
 *
 * Main process only, as the relay client is. `sharing.ts` makes one and `card-window.ts` shows it
 * (KV-340); `use-card.ts` uses one, typed into `use-card-window.ts` (KV-342).
 */

const sha256 = (text: string): Buffer => createHash('sha256').update(text, 'utf8').digest()

/** A card in hand: its public key, and what signs with it. */
export interface CardKey {
  key: string
  sign(text: string): Promise<string>
}

/**
 * The key a card's random characters make. The seed and the secret key are made for each use and
 * overwritten, which leaves fewer copies and not none: `random` is as good as either, and stays.
 */
async function keyOf(random: string): Promise<CardKey> {
  await sodium.ready
  const withPair = <T>(use: (pair: { publicKey: Uint8Array; privateKey: Uint8Array }) => T): T => {
    const seed = sha256(cardSeedInput(random))
    const pair = sodium.crypto_sign_seed_keypair(seed)
    try {
      return use(pair)
    } finally {
      seed.fill(0)
      sodium.memzero(pair.privateKey)
    }
  }
  const text64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url')
  return {
    key: withPair((pair) => text64(pair.publicKey)),
    sign: async (text) =>
      withPair((pair) =>
        text64(sodium.crypto_sign_detached(Buffer.from(text, 'utf8'), pair.privateKey)),
      ),
  }
}

/** The key of a card's code as typed, or null when it is no card's: mistyped, most likely. */
export async function cardKeyOf(typed: string): Promise<CardKey | null> {
  const code = readCard(typed)
  if (code === null || cardCheckOf(sha256(cardCheckInput(code.random))) !== code.check) return null
  return keyOf(code.random)
}

/**
 * How long a card the relay did not answer for is kept to be finished (reviews of #341): past an
 * outage, and past a night. The relay may have it, and the card before be void, so one let go
 * of early leaves a card nobody can use. Not for ever, as it is a code that ends every share;
 * though this process holds the device's own keys all along, which can do that and more.
 */
export const UNFINISHED_MS = 24 * 60 * 60 * 1000

export type MadeCard =
  /** The code to print, for the only time. The relay has its key, and any card before it is void. */
  | {
      outcome: 'made'
      code: string
      /** Its public key, and that of the one it took the place of: what the device keeps (KV-352). */
      key: string
      replaces: string | null
    }
  /** One is in use: it is cancelled first. */
  | { outcome: 'in-use'; key: string }
  /** Another is there than the one this was to replace, and stands: this one is no card. */
  | { outcome: 'changed'; key: string }
  /**
   * No answer, or none of the relay's own. It may have this card all the same, and any card
   * before it be void, so `again` asks with this same one, which the relay answers as it did
   * the first time: making another instead would lose a card nobody has the code of (review
   * of #333). Kept only here, so it goes with the app.
   */
  | { outcome: 'unreachable'; again: () => Promise<MadeCard> }
  | { outcome: 'refused'; status: number; key: string }

/**
 * A new card, vouched for by the check-in device and given to the relay (`setCard`), in the place
 * of the one with the key `replaces`, or of none. That is whoever asks for it to say, from the
 * standing the person was shown, and not looked up here: `again` pressed after a later card was
 * made, or a screen left open since, would find that one and void it (review of #333).
 *
 * `asking` is told its key each time before the relay is asked, and by failing keeps it from being:
 * the device writes there what it is about to do (KV-352, second review of #354).
 */
export async function makeCard(
  relay: RelayClient,
  replaces: string | null,
  asking: (key: string) => Promise<void> = () => Promise.resolve(),
): Promise<MadeCard> {
  const random = cardRandom(randomBytes(CARD_RANDOM_CHARS))
  const { key } = await keyOf(random)
  const code = showCard(random, cardCheckOf(sha256(cardCheckInput(random))))
  const give = async (): Promise<MadeCard> => {
    await asking(key)
    const answer = await relay.setCard(key, replaces)
    // A 5xx is as good as none: a proxy gives one for an answer that was lost behind it.
    if (answer === null || answer.status >= 500) return { outcome: 'unreachable', again: give }
    if (answer.status === 204) return { outcome: 'made', code, key, replaces }
    const said = answer.status === 409 ? errorOf(answer.body) : null
    if (said === REFUSED.cardInUse) return { outcome: 'in-use', key }
    if (said === REFUSED.cardChanged) return { outcome: 'changed', key }
    return { outcome: 'refused', status: answer.status, key }
  }
  return give()
}

/** GET /v1/card's answer, read; null when it is not one. */
export const cardStandingOf = (answer: RelayAnswer | null): CardStanding | null =>
  answer !== null && answer.status === 200 && checkCardStanding(answer.body) === null
    ? (answer.body as CardStanding)
    : null

/** What a card comes to at the relay it was typed for. */
export type CardAnswer =
  | { outcome: 'standing'; standing: CardStanding }
  /** The relay does not know it: another was made since, or it was cancelled, or another relay's. */
  | { outcome: 'not-known' }
  /** This computer's clock and the relay's differ too much. */
  | { outcome: 'clock' }
  | { outcome: 'unreachable' }
  | { outcome: 'refused'; status: number }

export interface CardClient {
  /** Who has access, and whether the card has been used. Changes nothing. */
  standing(): Promise<CardAnswer>
  /** Uses it: every share ends in `CARD_WAIT_MS`. Used already, it answers with that use. */
  use(): Promise<CardAnswer>
}

/** How often `use` signs again for someone let in between its two requests. */
const USE_TRIES = 3

/** What asks the relay at `address` with the card in hand. Throws for an address that is not one. */
export function createCardClient(options: {
  address: string
  card: CardKey
  fetch?: typeof fetch
  now?: () => number
  timeoutMs?: number
}): CardClient {
  const { card } = options
  const now = options.now ?? Date.now
  const { request } = createSignedRequests({
    ...options,
    key: async () => card.key,
    sign: (asked: SignedRequest) => card.sign(requestBytes(asked)),
  })

  const read = (answer: RelayAnswer | null): CardAnswer => {
    if (answer === null) return { outcome: 'unreachable' }
    const standing = cardStandingOf(answer)
    if (standing !== null) return { outcome: 'standing', standing }
    const said = answer.status === 401 ? errorOf(answer.body) : null
    if (said === REFUSED.notEnrolled) return { outcome: 'not-known' }
    if (said === REFUSED.clock) return { outcome: 'clock' }
    return { outcome: 'refused', status: answer.status }
  }
  const standing = async (): Promise<CardAnswer> => read(await request('GET', ROUTES.card))

  return {
    standing,
    async use() {
      for (let tries = 1; ; tries += 1) {
        const found = await standing()
        if (found.outcome !== 'standing' || found.standing.use !== null) return found
        const at = now()
        const endings: Record<string, string> = {}
        for (const { viewer } of found.standing.viewers) {
          endings[viewer] = await card.sign(cardEndingBytes(viewer, at))
        }
        const body: UseCard = { at, signature: await card.sign(cardUseBytes(at)), endings }
        const answer = await request('POST', ROUTES.cardUse, body)
        const missed = answer?.status === 409 && errorOf(answer.body) === REFUSED.cardMissed
        if (!missed || tries === USE_TRIES) return read(answer)
      }
    },
  }
}
