import { checkName, NAME_PROBLEM } from '@kinvue/core/session/people'
import { createCheckInStore, type Shown, shownIn, type Trouble, whoseOf } from './check-ins'
import { oneAtATime, type Phone } from './keeping'
import { createViewerPairing, type ViewerPairing } from './pairing'
import { type Received, receiveOnce } from './receive'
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
 */

/** A share, as a screen lists it. */
export interface ShareListed {
  id: string
  /** What the caregiver calls this person, or null until they have said (KV-318). */
  name: string | null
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
  /** Takes an ended share off the list, once the caregiver has been told. */
  forget(share: string): Promise<void>
}

export function createCaregiverClient(options: {
  phone: Phone
  fetch?: typeof fetch
  now?: () => number
}): CaregiverClient {
  const { phone, now } = options
  const shares = createShareStore(phone.secrets)
  const store = createCheckInStore(phone.files)
  /** One queue a share, so a relay that does not answer holds up only its own. */
  const queues = new Map<string, ReturnType<typeof oneAtATime>>()
  const inTurn = <T>(share: string, work: () => Promise<T>): Promise<T> => {
    const queue = queues.get(share) ?? oneAtATime()
    queues.set(share, queue)
    return queue(work)
  }
  const found = async (id: string) => {
    const share = await shares.get(id)
    if (share === null) throw new Error('This phone has no such share.')
    return share
  }

  return {
    pairing: createViewerPairing({ secrets: phone.secrets, shares, fetch: options.fetch, now }),
    shares: async () => (await shares.list()).map(({ id, name, ended }) => ({ id, name, ended })),
    rename: async (id, typed) => {
      // Against the others this phone follows: two of one name could not be told apart.
      const others = (await shares.list()).filter((s) => s.id !== id && !s.ended)
      const held = checkName(typed, others)
      if (!held.ok) return { ok: false, words: held.problem === 'taken' ? TAKEN : NAME_PROBLEM[held.problem] }
      await shares.rename(id, held.name)
      return { ok: true }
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
          })
          const received = await receiveOnce({ share, relay, store })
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
    forget: (id) =>
      inTurn(id, async () => {
        const share = await found(id)
        if (!share.ended) throw new Error('Only a share that has ended is taken off the list.')
        // The check-ins first: once the share is off the list, nothing names them.
        await store.remove(id)
        await shares.forget(id)
        queues.delete(id)
      }),
  }
}
