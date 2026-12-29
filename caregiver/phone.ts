import { NAME_PROBLEM } from '@kinvue/core/session/people'
import { createCheckInStore, type Shown, shownIn, type Trouble, whoseOf } from './check-ins'
import { oneAtATime, type Phone } from './keeping'
import { createViewerPairing, type ViewerPairing } from './pairing'
import { countdownSaid, type Received, receiveOnce } from './receive'
import { createViewerRelay } from './relay-client'
import { createShareStore } from './shares'

/**
 * The caregiver's client, without its screens (KV-315, #42): pairing, receiving, and
 * reading back what is held, over the storage and the `fetch` the shell hands it (#179).
 * What a screen asks for is asked here, and nothing here carries a share's keys.
 *
 * **Sharing that has ended is marked before anything is deleted** (KV-31). The mark takes the
 * share's keys in the same write, the one its check-ins are sealed under among them, so from
 * then on no copy of them can be read. An app killed before the file is gone removes it the
 * next time the share is asked about, by a screen reading it included.
 *
 * **It has ended when the check-in device signed that it did** (KV-317), or a recovery card it
 * vouched for did (KV-332), never because the relay says so. Said without that signature,
 * everything stays, and whether to go on holding it is the caregiver's to say
 * (`stopFollowing`).
 */

/** A share, as a screen lists it. */
export interface ShareListed {
  id: string
  /** What the caregiver calls this person, or null until they have said (KV-318). */
  name: string | null
  /** When this phone was paired, to tell two unnamed ones apart. Null once ended (KV-31). */
  pairedAt: string | null
  /** Sharing has ended: this is all that is said of it (KV-31). */
  ended: boolean
}

/** What a share holds. An ended one holds nothing. */
export type ShareShown =
  | { ended: true }
  | ({ ended: false; trouble: Trouble | null } & Shown)

/** `NAME_PROBLEM`'s speaks of a computer, where people pick themselves from a list. */
const TAKEN = 'You already follow someone by that name. Try another, such as a surname.'

export interface CaregiverClient {
  pairing: ViewerPairing
  shares(): Promise<ShareListed[]>
  /** Names who a share is from, on this phone only. Refused, in words, for what is no name. */
  rename(share: string, typed: string): Promise<{ ok: true } | { ok: false; words: string }>
  /** Fetches, checks, keeps and acknowledges for one share; deletes what it holds if ended. */
  receive(share: string): Promise<Received>
  /** What is held for one share. Asks nobody. */
  read(share: string): Promise<ShareShown>
  /**
   * The caregiver has been told that a recovery card's countdown was called off (KV-336), so it
   * is not said again. Asks nobody.
   */
  toldCalledOff(share: string): Promise<void>
  /** Takes an ended share off the list, once the caregiver has been told. */
  forget(share: string): Promise<void>
  /**
   * Whether the relay has said this share ended, with nothing to show for it, and has not
   * handed over a mailbox since (KV-317). No answer, or a refusal, takes nothing back. Known
   * only while the app runs: the relay is asked again as soon as it is opened.
   */
  saidEnded(share: string): boolean
  /**
   * The caregiver's own choice to hold nothing more of a share: its keys, its check-ins and
   * its place in the list all go. Only for one that `saidEnded`, or that ended: the check-in
   * device is not told, and would go on listing them and sending to a phone that left a share
   * still live (review of #324). Asks nobody.
   */
  stopFollowing(share: string): Promise<void>
}

export function createCaregiverClient(options: {
  phone: Phone
  fetch?: typeof fetch
  now?: () => number
  /** See `relayAddress`. Left out, https alone. */
  thisMachine?: boolean
}): CaregiverClient {
  const { phone } = options
  const now = options.now ?? Date.now
  const shares = createShareStore(phone.secrets)
  const store = createCheckInStore(phone.files)
  /** One queue a share, so a relay that does not answer holds up only its own. */
  const queues = new Map<string, ReturnType<typeof oneAtATime>>()
  const inTurn = <T>(share: string, work: () => Promise<T>): Promise<T> => {
    const queue = queues.get(share) ?? oneAtATime()
    queues.set(share, queue)
    return queue(work)
  }
  /** The shares `saidEnded` is true of. */
  const unsigned = new Set<string>()
  const found = async (id: string) => {
    const share = await shares.get(id)
    if (share === null) throw new Error('This phone has no such share.')
    return share
  }

  /** Off the phone and off the list. The check-ins first: after it, nothing names them. */
  const takeOff = async (id: string): Promise<void> => {
    await store.remove(id)
    await shares.forget(id)
    queues.delete(id)
    unsigned.delete(id)
  }

  return {
    pairing: createViewerPairing({
      secrets: phone.secrets,
      shares,
      fetch: options.fetch,
      now,
      thisMachine: options.thisMachine,
    }),
    shares: async () =>
      (await shares.list()).map((s) => ({
        id: s.id,
        name: s.name,
        pairedAt: s.ended ? null : s.pairedAt,
        ended: s.ended,
      })),
    rename: async (id, typed) => {
      const problem = await shares.rename(id, typed)
      if (problem === null) return { ok: true }
      return { ok: false, words: problem === 'taken' ? TAKEN : NAME_PROBLEM[problem] }
    },
    receive: (id) =>
      inTurn(id, async () => {
        const share = await found(id)
        if (!share.ended) {
          const relay = createViewerRelay({
            address: share.address,
            secrets: share.secrets,
            fetch: options.fetch,
            now,
            thisMachine: options.thisMachine,
          })
          const received = await receiveOnce({
            share,
            relay,
            store,
            heardOfCards: (cards) => shares.heardOfCards(id, cards),
            now,
          })
          if (received.kind === 'ended-unconfirmed') unsigned.add(id)
          if (received.kind === 'received') unsigned.delete(id)
          if (received.kind !== 'ended') return received
          await shares.end(id)
        }
        await store.remove(id)
        return { kind: 'ended' }
      }),
    read: (id) =>
      inTurn(id, async () => {
        const share = await found(id)
        if (share.ended) {
          // Left by an app killed before it deleted them (T12, review of #316). That it ended
          // is said either way: a removal that fails is tried again the next time.
          await store.remove(id).catch(() => undefined)
          return { ended: true }
        }
        const held = await store.load(await whoseOf(share))
        return { ended: false, trouble: held.trouble, ...shownIn(held) }
      }),
    toldCalledOff: (id) =>
      inTurn(id, async () => {
        const share = await found(id)
        if (share.ended || countdownSaid(share, now()).calledOff !== true) return
        await shares.heardOfCards(id, { voidCards: share.voidCards, countdown: null })
      }),
    forget: (id) =>
      inTurn(id, async () => {
        const share = await found(id)
        if (!share.ended) throw new Error('Only a share that has ended is taken off the list.')
        await takeOff(id)
      }),
    saidEnded: (id) => unsigned.has(id),
    stopFollowing: (id) =>
      inTurn(id, async () => {
        const { ended } = await found(id)
        if (!ended && !unsigned.has(id)) {
          throw new Error('Only a share the relay says has ended is left from here.')
        }
        // Marked first, as when it ends, so an app killed here never shows them again.
        if (!ended) await shares.end(id)
        await takeOff(id)
      }),
  }
}
