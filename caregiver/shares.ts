import { checkName, type NameProblem } from '@kinvue/core/session/people'
import { isKey, isObject, isPairingValue, type Keys } from '@kinvue/core/sync/protocol'
import type { Secrets } from './crypto'
import { type Keeping, oneAtATime, readKept, UnreadableKeptError } from './keeping'
import { type Lost, lostOf } from './lost'
import { type CardInUse, relayAddress } from './relay-client'

/**
 * Who this phone receives check-ins from (KV-315): one share for each person who approved
 * it, with the relay it comes through, the check-in device's keys as the pairing's code
 * covered them, and this phone's own secrets for it.
 *
 * **One item in the phone's secure storage**, so a share and its keys are kept, or ended,
 * in one write: there is no moment when the app holds one without the other. The key its
 * check-ins are sealed under goes in that write too, so once a share has ended no copy of
 * their file can be read, one in a backup of the phone included (T12). The device's
 * keys are public, and are here because everything shown rests on them: they are what a
 * forged check-in is refused by (T13).
 */

/** A share this phone receives. */
export interface LiveShare {
  /** The phone's own name for it, made at pairing. Sent to nobody. */
  id: string
  ended: false
  /**
   * What the caregiver calls this person, typed on this phone and sent to nobody (KV-318).
   * The check-in device does not send a name (KV-32). Null until one is given.
   */
  name: string | null
  /**
   * When both people said yes, to tell apart two nobody has named yet (review of #319). Gone
   * when the share ends, which says no date (KV-31).
   */
  pairedAt: string | null
  /** The relay's address, as an origin. */
  address: string
  /** The check-in device's keys, from the pairing whose code the caregiver compared. */
  device: Keys
  secrets: Secrets
  /**
   * What this share's check-ins are sealed under in the app's files (`check-ins.ts`). Kept
   * here and nowhere else, so ending the share is what makes them unreadable.
   */
  filesKey: string
  /**
   * The recovery cards the check-in device has signed as void, by key (KV-336). Kept with the
   * keys, so nothing one signed is taken again even when the check-ins do not open.
   */
  voidCards: string[]
  /**
   * The last recovery card this phone was shown in use, and when it was to end the share
   * (KV-332), or null. Kept so that its being called off can be said, after a restart too.
   */
  countdown: CardInUse | null
  /** That the relay has been no use of late (KV-364), or null while it is. */
  lost: Lost | null
}

/** What a share knows of the household's recovery cards. */
export type Cards = Pick<LiveShare, 'voidCards' | 'countdown'>

/**
 * A share that has ended: that it did, and the name this caregiver had given, to say whose —
 * no keys, no address, no date (KV-31). Kept so the app can say so until the caregiver has seen it.
 */
export interface EndedShare {
  id: string
  ended: true
  name: string | null
  /**
   * The caregiver stopped following (KV-317, KV-364), which was cut short of taking it off the
   * list: nothing says that sharing ended, and it may not have (review of #366).
   */
  left?: true
}

export type Share = LiveShare | EndedShare

export interface ShareStore {
  list(): Promise<Share[]>
  get(id: string): Promise<Share | null>
  /** Keeps a new share. One already kept under its id is left as it is. */
  add(share: LiveShare): Promise<void>
  /**
   * Names who a share is from, on this phone, or says why not. Checked against the others it
   * follows in the turn that saves it (review of #319), so two saved at once cannot both be
   * "Mum". One that has ended does not hold its name: that person may be paired with again.
   */
  rename(id: string, typed: string): Promise<NameProblem | null>
  /** Keeps what a share now knows of the recovery cards. Nothing, for one that has ended. */
  heardOfCards(id: string, cards: Cards): Promise<void>
  /** Keeps how long the relay has been no use. Nothing, for one that has ended. */
  relayLost(id: string, lost: Lost | null): Promise<void>
  /**
   * Ends a share here: its keys go in the same write that says so. `left` when the caregiver
   * stopped following, which is no word that sharing ended (review of #366).
   */
  end(id: string, left?: true): Promise<void>
  /** Takes an ended share off the list, once the caregiver has been told. */
  forget(id: string): Promise<void>
}

const NAME = 'shares'
/**
 * The list's shape. 2 since KV-336, which keeps what each share knows of recovery cards: a build
 * from before would read it as its own and write it back without them, so it has to refuse it
 * (review of #339). A 1 is read as one that knows of none (`shareOf`). Not 3 for `lost` (KV-364):
 * a build that drops it only has it counted again, so going back to one and forward again puts the
 * offer to stop following off by up to a week.
 */
export const SHARES_VERSION = 2
const WHAT = 'The list of who this phone receives check-ins from'

const isKeys = (value: unknown): value is Keys =>
  isObject(value) && isKey(value.key) && isKey(value.receiveKey)

/** Both secrets are 32 bytes in base64url, as a pairing's value is. */
export const isSecrets = (value: unknown): value is Secrets =>
  isObject(value) && isPairingValue(value.signSeed) && isPairingValue(value.receiveSecret)

/** An id this app made: it names a file, so it is held to a UUID's shape. */
export const isShareId = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value)

/** What an entry leaves out reads as not known: it must not cost the list (review of #319). */
const orNull = (value: unknown): unknown => value ?? null

/**
 * Text, or none given yet. Whether it still reads as a name is not asked again: that rule
 * rests on the phone's own Unicode tables, and an update to them must not cost the list.
 */
const isName = (value: unknown): value is string | null =>
  value === null || (typeof value === 'string' && value !== '')

const isInstant = (value: unknown): value is string =>
  typeof value === 'string' && !Number.isNaN(Date.parse(value))

const isCountdown = (value: unknown): value is CardInUse =>
  isObject(value) && isKey(value.card) && Number.isSafeInteger(value.endsAt)

function shareOf(value: unknown): Share {
  const unreadable = (why: string): Error => new UnreadableKeptError(WHAT, why)
  if (!isObject(value) || !isShareId(value.id)) throw unreadable('an entry has no id')
  const { id, ended, address, device, secrets, filesKey } = value
  const [name, pairedAt] = [orNull(value.name), orNull(value.pairedAt)]
  if (!isName(name)) throw unreadable('an entry has a name that is not one')
  if (ended === true) return { id, ended, name, ...(value.left === true ? { left: true } : {}) }
  if (pairedAt !== null && !isInstant(pairedAt)) throw unreadable('an entry has a date that is not one')
  if (ended !== false) throw unreadable('an entry does not say whether it ended')
  // An address one could have been typed as. Whether this app may use it, `createViewerRelay` says.
  if (typeof address !== 'string' || 'problem' in relayAddress(address, true)) {
    throw unreadable('an entry has no relay')
  }
  if (!isKeys(device) || !isSecrets(secrets) || !isPairingValue(filesKey)) {
    throw unreadable('an entry has no keys')
  }
  // An entry from before there were any (KV-336) says nothing of cards.
  const [voidCards, countdown] = [value.voidCards ?? [], orNull(value.countdown)]
  if (!Array.isArray(voidCards) || !voidCards.every(isKey)) {
    throw unreadable('an entry has void cards that are not cards')
  }
  if (countdown !== null && !isCountdown(countdown)) {
    throw unreadable('an entry has a card in use that is not one')
  }
  const lost = lostOf(value.lost)
  return { id, ended, name, pairedAt, address, device, secrets, filesKey, voidCards, countdown, lost }
}

export function createShareStore(secrets: Keeping): ShareStore {
  const exclusive = oneAtATime()

  /** Read whole or not at all: a share left out would look like one that never was. */
  const load = async (): Promise<Share[]> => {
    const kept = await readKept(secrets, NAME, [SHARES_VERSION, 1], WHAT)
    if (kept === null) return []
    if (!Array.isArray(kept.shares)) throw new UnreadableKeptError(WHAT, 'it holds no list')
    const shares = kept.shares.map(shareOf)
    if (new Set(shares.map((s) => s.id)).size !== shares.length) {
      throw new UnreadableKeptError(WHAT, 'it names one share twice')
    }
    return shares
  }
  const save = (shares: Share[]): Promise<void> =>
    secrets.write(NAME, JSON.stringify({ version: SHARES_VERSION, shares }))

  return {
    list: () => exclusive(load),
    get: (id) => exclusive(async () => (await load()).find((s) => s.id === id) ?? null),
    add: (share) =>
      exclusive(async () => {
        const shares = await load()
        if (shares.some((s) => s.id === share.id)) return
        await save([...shares, share])
      }),
    rename: (id, typed) =>
      exclusive(async () => {
        const shares = await load()
        if (!shares.some((s) => s.id === id)) throw new Error('This phone has no such share.')
        const held = checkName(typed, shares.filter((s) => s.id !== id && !s.ended))
        if (!held.ok) return held.problem
        await save(shares.map((s) => (s.id === id ? { ...s, name: held.name } : s)))
        return null
      }),
    heardOfCards: (id, { voidCards, countdown }) =>
      exclusive(async () => {
        const shares = await load()
        await save(
          shares.map((s) => (s.id === id && !s.ended ? { ...s, voidCards, countdown } : s)),
        )
      }),
    relayLost: (id, lost) =>
      exclusive(async () => {
        const shares = await load()
        await save(shares.map((s) => (s.id === id && !s.ended ? { ...s, lost } : s)))
      }),
    end: (id, left) =>
      exclusive(async () => {
        const shares = await load()
        const over = { id, ended: true, ...(left ? { left } : {}) } as const
        await save(shares.map((s) => (s.id === id ? { ...over, name: s.name } : s)))
      }),
    forget: (id) =>
      exclusive(async () => {
        const shares = await load()
        const share = shares.find((s) => s.id === id)
        if (share === undefined) return
        if (!share.ended) throw new Error('Only a share that has ended is taken off the list.')
        await save(shares.filter((s) => s.id !== id))
      }),
  }
}
