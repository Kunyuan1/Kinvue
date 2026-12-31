import { NAME_PROBLEM } from '@kinvue/core/session/people'
import { createCheckInStore, type Shown, shownIn, type Trouble, whoseOf } from './check-ins'
import { oneAtATime, type Phone } from './keeping'
import { type Lost, lostAgain, lostSince } from './lost'
import { createViewerPairing, type ViewerPairing } from './pairing'
import { type Received, receiveOnce } from './receive'
import { createViewerRelay } from './relay-client'
import { type Cards, createShareStore, type LiveShare } from './shares'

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
 * (`stopFollowing`). So is a share whose relay has been no use for a week (KV-364), which nobody
 * may ever sign the end of.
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
  /** Or the caregiver stopped following, here only, and it could not all be deleted then. */
  left?: true
}

/** What a share holds. An ended one holds nothing. */
export type ShareShown =
  | { ended: true; left?: true }
  | ({ ended: false; trouble: Trouble | null } & Shown)

/** What there is to tell the caregiver of the household's recovery card (KV-344). */
export type CardSaid =
  /**
   * One is in use, and every share from that computer ends then (KV-332). Checked as an ending
   * is. Said even if the relay stops saying it, and past that time while the share still
   * stands: only the check-in device can call it off (KV-336), and nothing signed says it has.
   */
  | { kind: 'in-use'; endsAt: number }
  /** That was said here, and the check-in device has signed that it is called off (KV-336). */
  | { kind: 'called-off' }

function cardSaid({ voidCards, countdown }: Cards): CardSaid | null {
  if (countdown === null) return null
  if (voidCards.includes(countdown.card)) return { kind: 'called-off' }
  return { kind: 'in-use', endsAt: countdown.endsAt }
}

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
   * What to say of a recovery card, or null: kept with the share's keys, so it is known with no
   * answer from the relay, and while the check-ins do not open. Asks nobody.
   */
  card(share: string): Promise<CardSaid | null>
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
   * its place in the list all go. Only for one that `saidEnded`, or that ended, or whose relay
   * has long been no use (`lostSince`): the check-in device is not told, and would go on listing
   * them and sending to a phone that left a share still live (review of #324). Asks nobody.
   *
   * False, and nothing deleted, when it is none of those by now: the relay may have answered
   * while this waited its turn (review of #366).
   */
  stopFollowing(share: string): Promise<boolean>
  /**
   * Since when the relay has been no use to this phone, once that is about a week (KV-364,
   * `lost.ts`), or null. Kept with the share, so it is known after a restart. Asks nobody.
   */
  lostSince(share: string): Promise<number | null>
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
  /**
   * What is known of a lost relay but could not be written. It goes before what is kept: a share
   * that receives would otherwise go on being offered to be deleted (review of #366).
   */
  const unwritten = new Map<string, Lost | null>()
  const lostOf = ({ id, lost }: LiveShare): Lost | null => {
    const known = unwritten.get(id)
    return known === undefined ? lost : known
  }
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
    unwritten.delete(id)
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
        ...(s.ended && s.left ? { left: s.left } : {}),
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
            relayLost: async (lost) => {
              const known = lost ? lostAgain(lostOf(share), now()) : null
              if (known === share.lost) return void unwritten.delete(id)
              // Tried again at the next ask, and hides no answer.
              unwritten.set(id, known)
              await shares.relayLost(id, known).then(
                () => unwritten.delete(id),
                () => undefined,
              )
            },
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
          return { ended: true, ...(share.left ? { left: share.left } : {}) }
        }
        const held = await store.load(await whoseOf(share))
        return { ended: false, trouble: held.trouble, ...shownIn(held) }
      }),
    card: (id) =>
      inTurn(id, async () => {
        const share = await found(id)
        return share.ended ? null : cardSaid(share)
      }),
    toldCalledOff: (id) =>
      inTurn(id, async () => {
        const share = await found(id)
        if (share.ended || cardSaid(share)?.kind !== 'called-off') return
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
        const share = await found(id)
        if (!share.ended && !unsigned.has(id) && lostSince(lostOf(share)) === null) return false
        // Marked first, as when it ends, so an app killed here never shows them again.
        if (!share.ended) await shares.end(id, true)
        await takeOff(id)
        return true
      }),
    // Not in its turn, which an ask that hangs would hold up: `stopFollowing` looks again in its own.
    lostSince: async (id) => {
      const share = await found(id)
      return share.ended ? null : lostSince(lostOf(share))
    },
  }
}
