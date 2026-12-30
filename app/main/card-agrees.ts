import { cardUseBytes, type CardStanding } from '@kinvue/core/sync/card'
import type { CardsKept, ViewerStore } from './device-viewers'
import { signatureHolds } from './envelope-seal'
import { cardStandingOf, UNFINISHED_MS } from './recovery-card'
import { endedByCard, type RelayAnswer, type RelayClient } from './relay-client'

/**
 * Telling the relay again which recovery card is good (KV-352, #45), beside who has access
 * (`relay-agrees.ts`). A relay restored from an older backup may not know the card in the
 * person's hand, which would be found out on the day it is needed, or may have back one that was
 * replaced or called off (T21), its 72 hours running again with it.
 *
 * - **One this device knows to be void is taken away**, in use or not. On this device's own
 *   record alone, never the relay's word: that is what stops a relay having a good card made void
 *   (review of #339).
 * - **The one made last is given back** when the relay has none, at the address it was printed
 *   with: at another, the paper would send whoever holds it to the wrong relay.
 * - **A card this device knows nothing of is left alone**: one made before it kept a record, or
 *   it may be this device whose record is the older one.
 * - **A use the relay forgot cannot be put back**, as only the card signs one: it is said.
 * - **One it was being asked to take** when this computer last wrote (second review of #354) is
 *   settled by what the relay has. Until it is, the one before may be void, and is not given back.
 */

export interface CardAgreed {
  /** Whether the relay had forgotten something it was known to have. */
  forgot: boolean
  /** To be asked again soon: something may not have been done, or could not be asked. */
  unfinished: boolean
  /**
   * The card in the person's hand, as far as is known: it works, whether it does is not known, or
   * there is nothing to say of one, there being none, or it being in use, which the dashboard says.
   */
  card: 'works' | 'unsure' | null
  /** One no longer good was in use there again, and is not now. */
  calledOff: boolean
  /** The relay forgot that the card was used. */
  useLost: boolean
}

type Cards = Pick<ViewerStore, 'cards'>

/** Whether anything is known here of a card. */
export const anyCard = ({ current, making, void: gone }: CardsKept): boolean =>
  current !== null || making !== null || gone.length > 0

/** Whether the card made last is still the same one: neither replaced nor called off since, nor being. */
const sameCard = (a: CardsKept, b: CardsKept | null): boolean =>
  b !== null && a.current?.key === b.current?.key && a.making?.key === b.making?.key

/**
 * Notes the use of the card made last, once the card's own signature shows it: what tells a relay
 * that has forgotten a use from one where there was none.
 */
export async function noteUse(viewers: Cards, { card, use }: CardStanding): Promise<void> {
  const current = viewers.cards.now()?.current ?? null
  if (use === null || use.signature === null || card === null) return
  if (current === null || current.key !== card || current.usedAt === use.at) return
  if (await signatureHolds(card, cardUseBytes(use.at), use.signature)) await viewers.cards.used(card, use.at)
}

/**
 * What the relay has of the card once it was told again. `before` is what this device kept of its
 * cards **before** the relay was asked anything: one made or called off since is not acted on, and
 * the next pass sees it. Throws nothing, and waits for nothing to be written, as `agreeing` does.
 */
export async function agreeCard(steps: {
  client: RelayClient
  viewers: Cards
  before: CardsKept | null
  now: number
  failed: (err: unknown) => void
}): Promise<CardAgreed> {
  const { client, viewers, before, now, failed } = steps
  const said: CardAgreed = { forgot: false, unfinished: false, card: 'unsure', calledOff: false, useLost: false }
  // Nothing to go by: not asked, and not said to be good or none.
  if (before === null || !anyCard(before)) return said

  /** Whether `answer` says that it was done; otherwise told, and asked again if it may yet be. */
  const done = (answer: RelayAnswer | null, asked: string): boolean => {
    if (answer?.status === 204) return true
    // The 72 hours ran out since it was asked: it forgot nothing (review of #354).
    if (endedByCard(answer)) {
      said.card = null
      return false
    }
    // Made or called off here meanwhile, which is why the relay would not: nothing went wrong.
    if (!sameCard(before, viewers.cards.now())) return false
    const how = answer === null ? 'did not answer' : `answered ${String(answer.status)}`
    failed(new Error(`The relay has forgotten which recovery card is good, and ${how} when ${asked}.`))
    if (answer === null || answer.status >= 500) said.unfinished = true
    return false
  }

  try {
    const answer = await client.card()
    if (endedByCard(answer)) return { ...said, card: null }
    const standing = cardStandingOf(answer)
    if (standing === null) return { ...said, unfinished: answer === null || answer.status >= 500 }
    let { card, use } = standing

    // It holds none of its own of these, so it is as if it had heard: one it has again later, it
    // forgot. Another relay not holding one says nothing (second review of #354).
    for (const { key, address, told } of before.void) {
      if (!told && key !== card && address === client.address) {
        void viewers.cards.voided(key, address, true).catch(failed)
      }
    }

    const old = before.void.find((v) => v.key === card)
    if (old !== undefined) {
      if (!done(await client.dropCard(old.key), 'asked to take an old one away')) return said
      // Called off with no answer, it was never known to have heard: no restore.
      if (old.told) {
        said.forgot = true
        said.calledOff = use !== null
      } else void viewers.cards.voided(old.key, client.address, true).catch(failed)
      card = null
      use = null
    }

    const { current, making } = before
    if (making !== null) {
      if (!sameCard(before, viewers.cards.now())) return said
      if (card === making.key) {
        void viewers.cards.settled(making.key, 'made').catch(failed)
        return { ...said, card: use === null ? 'works' : null }
      }
      if (making.address !== client.address) return said
      if (before.void.some((v) => v.key === making.replaces)) {
        // The relay had that one until it was called off or taken away, so it never took this. The
        // one made last, if any, is given back next time.
        said.unfinished = current !== null
        void viewers.cards.settled(making.key, 'not-made').catch(failed)
      } else if (card !== making.replaces) {
        // It had one or the other, and which was good last cannot be told.
        said.forgot = true
        void viewers.cards.settled(making.key, 'unknown').catch(failed)
      } else if (now - making.at > UNFINISHED_MS) {
        // Not taken, and nobody can finish it now.
        void viewers.cards.settled(making.key, 'not-made').catch(failed)
      }
      return said
    }
    if (current === null) return { ...said, card: card === null ? null : 'unsure' }
    if (current.address !== client.address) return said
    if (card === null) {
      if (!sameCard(before, viewers.cards.now())) return said
      if (!done(await client.setCard(current.key, null), 'given it again')) return said
      said.forgot = true
      card = current.key
    }
    if (card !== current.key) return said
    if (use !== null) {
      void noteUse(viewers, standing).catch(failed)
      return { ...said, card: null }
    }
    if (current.usedAt !== null) {
      said.forgot = true
      said.useLost = true
      // Said once.
      void viewers.cards.used(current.key, null).catch(failed)
    }
    return { ...said, card: 'works' }
  } catch (err) {
    failed(err)
    return said
  }
}
