import type { CardSaid, CaregiverClient, ShareShown } from '../phone'
import type { Received } from '../receive'
import { storageWords } from './words'

/**
 * How often a shown share asks the relay for more. The check-in computer sends within
 * moments of a check-in, so this is how late one can be seen by someone watching. Asking
 * hands nothing over when nothing is new, so it leaves no time in the person's list of when
 * this phone fetched (KV-311).
 */
export const ASK_EVERY_MS = 5 * 60 * 1000

/** What is held of one share, and what asking for more came to. */
export interface ShareState {
  /** Null until it has been read. */
  held: ShareShown | null
  answer: { was: Received; at: number } | null
  /** The relay says it has ended, unsigned (`CaregiverClient.saidEnded`): not for one answer. */
  saidEnded: boolean
  /** That a recovery card is in use, or was called off; null when there is nothing to say of one. */
  card: CardSaid | null
  /** Since when the relay has been no use (`CaregiverClient.lostSince`), once that is about a week. */
  lostSince: number | null
  /** The phone's own storage failing, in words. */
  failed: string | null
  asking: boolean
}

/**
 * Every share's state, above the screens that draw them (review of #322): going from the
 * list to a history and back finds what was there, where a state kept in each screen was read
 * and asked for again. One ask runs for a share at a time, whichever screen it came from.
 */
export interface ShareStates {
  of(share: string): ShareState
  subscribe(changed: () => void): () => void
  /** Reads what is held, unless it has been. */
  open(share: string): void
  ask(share: string): Promise<void>
  /** Reads again since when the relay has been no use, once leaving was refused (review of #366). */
  lookAgain: (share: string) => Promise<void>
  /** The caregiver has closed that a card was called off. Rejects when that could not be kept. */
  toldCalledOff(share: string): Promise<void>
  /** How long until this share is next to be asked after: 0 or less when it is due. */
  dueIn(share: string): number
  /** How long until a recovery card's countdown runs out, or null when none is running. */
  cardDueIn(share: string): number | null
}

const NOTHING_YET: ShareState = {
  held: null,
  answer: null,
  saidEnded: false,
  card: null,
  lostSince: null,
  failed: null,
  asking: false,
}

export function createShareStates(client: CaregiverClient, now: () => number): ShareStates {
  const states = new Map<string, ShareState>()
  /** The ask running for each, which another joins: two would end each other's "Asking…". */
  const running = new Map<string, Promise<void>>()
  /** By a clock that nobody can set back. */
  const askedAt = new Map<string, number>()
  const listeners = new Set<() => void>()

  const of = (share: string): ShareState => states.get(share) ?? NOTHING_YET
  const set = (share: string, change: Partial<ShareState>): void => {
    states.set(share, { ...of(share), ...change })
    for (const changed of listeners) changed()
  }

  /** Drawn as soon as it is read, so nothing read before it was closed is drawn after. */
  const readCard = async (share: string): Promise<void> => {
    set(share, { card: await client.card(share) })
  }
  /** What was known stays when this cannot be read: `stopFollowing` looks again before it does anything. */
  const readLost = async (share: string): Promise<void> => {
    try {
      set(share, { lostSince: await client.lostSince(share) })
    } catch (e) {
      console.error('Could not read how long the relay has been no use.', e)
    }
  }

  const askOnce = async (share: string): Promise<void> => {
    askedAt.set(share, performance.now())
    set(share, { asking: true })
    const change: Partial<ShareState> = { failed: null, asking: false }
    try {
      const was = await client.receive(share)
      set(share, { answer: { was, at: now() }, saidEnded: client.saidEnded(share) })
    } catch (e) {
      console.error('Could not receive check-ins.', e)
      change.failed = storageWords(e)
    }
    await readLost(share)
    // By itself: said also when the check-ins will not open, or the relay did not answer.
    try {
      await readCard(share)
    } catch (e) {
      console.error('Could not read what is known of a recovery card.', e)
      // The first to fail is what is said (review of #345): the later ones may say less of it.
      change.failed ??= storageWords(e)
    }
    // Read whatever became of asking: what is held is shown beside what went wrong.
    try {
      change.held = await client.read(share)
    } catch (e) {
      console.error('Could not read what is held.', e)
      change.failed ??= storageWords(e)
    }
    set(share, change)
  }

  return {
    of,
    subscribe(changed) {
      listeners.add(changed)
      return () => void listeners.delete(changed)
    },
    open(share) {
      if (of(share).held !== null) return
      // As below: `ask` says when it cannot be read.
      readCard(share).catch(() => undefined)
      void readLost(share)
      void client
        .read(share)
        .then((held) => {
          if (of(share).held === null) set(share, { held })
        })
        // Said by `ask`, which reads it again.
        .catch(() => undefined)
    },
    ask(share) {
      const already = running.get(share)
      if (already !== undefined) return already
      const asked = askOnce(share).finally(() => running.delete(share))
      running.set(share, asked)
      return asked
    },
    lookAgain: readLost,
    async toldCalledOff(share) {
      await client.toldCalledOff(share)
      // It is closed, whatever becomes of reading it again (review of #345): the next ask does.
      await readCard(share).catch((e: unknown) => {
        console.error('Could not read what is known of a recovery card.', e)
        set(share, { card: null })
      })
    },
    dueIn(share) {
      const last = askedAt.get(share)
      return last === undefined ? 0 : last + ASK_EVERY_MS - performance.now()
    },
    cardDueIn(share) {
      const { card } = of(share)
      if (card?.kind !== 'in-use') return null
      const left = card.endsAt - now()
      return left > 0 ? left : null
    },
  }
}
