import { randomUUID } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import {
  checkName,
  DEMO_PERSON_ID,
  MAX_NAME_LENGTH,
  type NameProblem,
} from '@kinvue/core/session/people'
import { isInstant } from '@kinvue/core/session/check'
import { keepToOwnUser, OWN_USER_ONLY, replaceFile } from '@kinvue/core/session/replace'
import type { Viewer } from '@kinvue/core/share'
import { isKey, isObject, type Keys } from '@kinvue/core/sync/protocol'
import type { RelayNote } from '../shared/sharing'
import type { TrustCipher } from './cipher'
import { oneAtATime } from './one-at-a-time'
import { putBackBy, setAsideBy } from './set-aside'

/**
 * The check-in device's record of who has access (KV-286): each viewer the person
 * approved here, for whom, under what name, with which grants, and since when. The list
 * of who has access (#40), the outbox (#41) and revocation (#45) all read this one record,
 * and the device seals to nobody it does not hold (KV-31, KV-33).
 *
 * - **Kept in the main process, in a file of its own** beside the history and the keys,
 *   never sent to the page and never in an export: a replacement device starts fresh,
 *   and each viewer is approved again at it (KV-33, T14). Nothing here has an IPC handler.
 * - **Never written plain, and never read unless sealed with the operating system's own
 *   key**, for the reason the keys are not written plain (KV-231): a list anyone could write
 *   adds a viewer by a hand edit, and the person would see it only by reading the list.
 *   Where the operating system holds no key no list is kept or read, and sharing is not
 *   offered; until its key is on disk nobody is added. On Linux a seal under the fixed key
 *   any install opens is refused (`sealedWithKey`, review of #287).
 * - **Written whole on each change, and held only once written** (`replaceFile`): a write
 *   that fails leaves the list as it was, here and on disk.
 * - **A file that will not open is kept, and never replaced here.** Writing a new list over
 *   it would forget viewers the relay still delivers to, with nobody able to see them or
 *   end their access. So nobody is added over it, and `list` says it cannot tell rather
 *   than that nobody has access. A locked one is read again each time it is asked for.
 * - **Kept before the relay confirms, and shared with only after** (review of #287). A
 *   viewer is written `confirmed: false` before the confirmation is sent, and marked
 *   confirmed once the relay has taken it. Until then it is on neither the list nor the
 *   outbox's (`list`, `sharingWith`), and one the relay did not take is dropped. So
 *   neither a refused confirmation nor a write that fails after one leaves the device and
 *   the relay disagreeing: a pending viewer left by a crash is settled against the relay's
 *   viewers when the screen opens (#40).
 * - **Kept as being removed until the relay has ended the share** (KV-300, #45). A viewer
 *   the person removes is marked `ending` before the relay is asked, and from then on is
 *   never sealed to (`sharingWith`); they go from the list only once the relay has ended
 *   their share, or does not hold them. So a relay that does not answer never leaves a
 *   viewer shown as gone while it may still deliver to them, and the screen settles them
 *   against the relay's viewers as it does pending ones.
 * - **Whoever was taken off it is remembered, by key and nothing else** (KV-351). A relay
 *   restored from an older backup lists them again, and one that never answered a removal may
 *   list them still: `relay-agrees.ts` ends them again on this. Kept for good, since a backup
 *   can be of any age, and it is no name: a key means nothing away from the relay and that phone.
 * - **Read whole or not at all**, as the history is (KV-181): one entry that is not a
 *   viewer, or two with the same keys or share id, and the file is not one this app wrote.
 *
 * Takes the cipher rather than building it, so the rules are tested in plain node with a
 * stand-in, as `device-keys.ts`'s are.
 */

/** One viewer the person approved on this device. */
export interface ApprovedViewer {
  /**
   * The id the person is known by in this share: `toShared`'s `shareId`, so a viewer
   * never learns the local one. A random UUID, one for each viewer.
   */
  shareId: string
  /** Whose check-ins are shared: a person's id, never the demo's. */
  personId: string
  /** The viewer's two public keys, as the pairing confirmed them (KV-283). */
  viewer: Keys
  /** What the person calls them on the list, held to `checkName` when given. */
  name: string
  /** Whether the person turned the pain note on for them (KV-32): off until they do. */
  painNote: boolean
  /** When the person approved them: "since when", on the list (KV-31). */
  approvedAt: string
  /**
   * When their history begins, as the person was shown it on approving (KV-302): the
   * `capturedAt` of the first check-in they are sent, or null when there was none to send
   * then, and they are sent check-ins from their approval onward. Kept in the same write as
   * the approval and never worked out again: the history can change before the outbox
   * reads it — a check-in deleted from the usual, older ones restored — and worked out
   * again it could reach further back than anyone agreed to (review of #303).
   */
  from: string | null
  /**
   * Whether the relay has confirmed them (review of #287). Kept before the confirmation is
   * sent, and never listed or sent anything until it is.
   */
  confirmed: boolean
  /**
   * When the person removed them, while the relay has not yet ended their share (KV-300);
   * null otherwise. Only ever set on a confirmed viewer. Listed, as being removed, and
   * never sent anything.
   */
  ending: string | null
}

/** What the person decided on the approval screen, for a viewer whose pairing confirmed. */
export interface Approval {
  personId: string
  viewer: Keys
  name: string
  painNote: boolean
}

/**
 * Where the list stands:
 * - `unread`: the file not read yet; `load` reads it.
 * - `ready`: read, or there is none and a list can be kept; `list` gives it.
 * - `not-yet`: none, and the operating system's key is not on disk yet; asked again later.
 * - `no-key-store`: none, and the operating system holds no key here, so none is kept.
 * - `locked`: a file, and the key store out of reach now, or on macOS perhaps a Keychain
 *   prompt dismissed; kept, and read again when next asked.
 * - `unreadable`: a file the key store answered for and would not open, or not one this
 *   app wrote; kept as it is, and never replaced here.
 */
export type ViewersStatus = 'unread' | 'ready' | 'not-yet' | 'no-key-store' | 'locked' | 'unreadable'

/** Why a viewer was not added, to put right: their name's problems, or keys held or taken off before. */
export type ApprovalProblem = NameProblem | 'keys-held' | 'keys-removed'

/** Someone taken off the list (KV-351): their signing key, and nothing else of them. */
export interface Removed {
  key: string
  /**
   * Whether the relay was known, once they were off the list, to hold them no more: it ended
   * their share, or a card ended every one. One it lists again after that has forgotten it;
   * one it was never known to end, it may simply not have been asked about.
   */
  ended: boolean
}

/**
 * What this device keeps of its recovery cards (KV-352), so that a relay restored from an older
 * backup can be told which is good. Public keys, never a code: whoever reads this has no card.
 */
export interface CardsKept {
  /** The one made last, while it is good. None is kept of one made before this was. */
  current: {
    key: string
    /** The relay it was made for, which is printed on it. */
    address: string
    /** When it was used, by its own signature, as the relay last said; null while it was not. */
    usedAt: number | null
  } | null
  /**
   * One the relay is being asked to take, written before it is asked (second review of #354) and
   * until it is known what came of it: until then `current` may be void, and is not given back.
   */
  making: CardMaking | null
  /**
   * Those good for nothing more: replaced, called off, or used up, each with the relay it was for.
   * `told` is whether that relay was known to have heard: one it has again after that has
   * forgotten it.
   *
   * Kept for good, with no limit (review of #354). The relay's own list of void cards has one, but
   * the card in a backup can be older than any number of them, and one dropped here would be a
   * card this device knows nothing of, and so left alone. Each is a key, and made by hand.
   */
  void: { key: string; address: string; told: boolean }[]
}

/** A card for the relay at `address`, in the place of the one it said it had, or of none. */
export interface CardMade {
  key: string
  address: string
  replaces: string | null
}
/** `at` is when the relay was last to be asked. */
export type CardMaking = CardMade & { at: number }
/** What came of one being made: the relay took it, did not, or has neither it nor the one before. */
export type CardCame = 'made' | 'not-made' | 'unknown'

export type ApprovalResult =
  | { ok: true; viewer: ApprovedViewer }
  | { ok: false; problem: ApprovalProblem }
  /** `askFirst` was answered no: nothing was written (KV-296). */
  | { ok: false; declined: true }

/**
 * The person's yes to keeping a viewer, with when that viewer's history begins as it was
 * shown to them (`ApprovedViewer.from`): kept with the viewer, so what is sent can never
 * begin earlier than what was agreed (review of #303).
 */
export interface Consent {
  from: string | null
}

/** What `add` is about to keep, as it will keep it: for the person to confirm first. */
export interface AboutToKeep {
  personId: string
  /** The name as it will be kept: normalised, and through `checkName`. */
  name: string
  painNote: boolean
}

/**
 * What each problem says on the approval screen: a name's beside the name field; keys
 * already held, which no name puts right, as the pairing's (review of #299).
 */
export const APPROVAL_PROBLEM: Record<ApprovalProblem, string> = {
  empty: 'A name is needed, so the list says who this is.',
  'too-long': `A name can be up to ${String(MAX_NAME_LENGTH)} characters.`,
  invisible: 'That name has a character in it that does not show. Try typing it again.',
  taken: 'Someone who sees these check-ins already has that name. Try another, such as a surname.',
  // Not "can already see check-ins": the keys may be another person's share (review of #287).
  'keys-held':
    'That pairing is already on this computer’s list, so it was not added again. A caregiver ' +
    'who follows more than one person here pairs once for each.',
  // A phone back with the keys it had: no app of ours does that, which makes new ones each time.
  'keys-removed':
    'That phone was taken off this computer’s list before, and it has come back with the same ' +
    'keys, so it was not added. Start again on the phone, which makes new ones.',
}

export interface ViewerStore {
  /**
   * Reads the file, once it is there to read: again only while `locked`, or after an
   * `add` that failed. Never throws: what it found is the status.
   */
  load(): Promise<ViewersStatus>
  status(): ViewersStatus
  /**
   * Moves the file into `folder`, whatever it holds, so that nothing is kept here (KV-357):
   * only for starting sharing again, once the device's keys are lost and the person said so.
   * Throws while it is out of reach.
   */
  setAside(folder: string): Promise<void>
  /** Puts back what `setAside` moved into `folder`, where starting again stopped part way. */
  putBack(folder: string): Promise<void>
  /**
   * Copies of the confirmed viewers, oldest first: who has access. Null while the list cannot be told:
   * unread, locked or unreadable. Never an empty list then, which would say nobody has
   * access when nobody can say who does. After an `add` whose write failed it is null
   * until the file is read again, which that failure starts (review of #287).
   */
  list(): ApprovedViewer[] | null
  /**
   * Copies of the viewers kept and not yet confirmed at the relay, oldest first, or null
   * while the list cannot be told: what the screen settles against the relay (#40).
   */
  pending(): ApprovedViewer[] | null
  /** Whoever was taken off the list, never confirmed or not (KV-351), or null while it cannot be told. */
  removed(): Removed[] | null
  /**
   * Notes that the relay has ended the share of someone taken off the list without it. Does
   * nothing for a key not taken off, or known ended already.
   */
  endedAtRelay(key: string): Promise<void>
  /**
   * When the relay was last found to have forgotten something, and was told again
   * (`relay-agrees.ts`), until the person closes the note that says so. The last, not the first
   * (review of #353), and with what became of the recovery card (KV-352): that one's countdown was
   * called off again, or that a use was forgotten, stays said until it is closed. Kept, since it is
   * found with no screen open.
   */
  readonly disagreed: {
    now(): RelayNote | null
    note(card: Omit<RelayNote, 'at'>): Promise<void>
    clear(): Promise<void>
  }
  /**
   * What is kept of the recovery cards made here (KV-352), and what changes it. What is about to
   * be asked of the relay is written first (second review of #354): the app closed before the
   * answer was, it would go by the card before, and give that back to a restored relay.
   */
  readonly cards: {
    /** Copies, or null while it cannot be told. */
    now(): CardsKept | null
    /** One about to be made, before the relay is asked. Rejects when it could not be written. */
    making(card: CardMade): Promise<void>
    /** One the relay took, in the place of `replaces` and of any before it. */
    made(card: CardMade): Promise<void>
    /** What came of the one being made. Does nothing when that is no longer `key`. */
    settled(key: string, came: CardCame): Promise<void>
    /** One good for nothing more, and whether the relay at `address` was `told`. */
    voided(key: string, address: string, told: boolean): Promise<void>
    /** When the one made last was used, or null for not. Does nothing for any other. */
    used(key: string, at: number | null): Promise<void>
  }
  /**
   * Keeps a viewer the person approved, not yet confirmed, written before it is held: done
   * before the confirmation is sent. A name that does not hold, or keys already a share's,
   * is a problem to show; a list that cannot be kept, an approval that is not one, or a
   * key store that will not seal, throws, and nothing is written.
   *
   * `askFirst` is asked once every check has passed and before anything is written, with
   * the viewer as they will be kept (KV-296): the person confirms what is kept, not what
   * was asked for. No (`false`) writes nothing, and comes back `declined`; a yes says when
   * the viewer's history begins, as the person was shown it, and that is kept with them
   * (KV-302). Required, so no caller keeps a viewer without asking (review of #297).
   */
  add(
    approval: Approval,
    askFirst: (keeping: AboutToKeep) => Promise<Consent | false>,
  ): Promise<ApprovalResult>
  /**
   * Marks a pending viewer confirmed, once the relay has taken the confirmation: from then
   * on it is listed and sent to. Throws, writing nothing, for a share id not pending here.
   */
  confirm(shareId: string): Promise<ApprovedViewer>
  /**
   * Removes a pending viewer the relay did not confirm, and does nothing for a share id not
   * kept, so settling against the relay can be asked twice. Throws, writing nothing, for a
   * confirmed one: ending a share is `end`, then `forget`, at the relay as well as here. Their
   * key is remembered as anyone's taken off is (review of #353): a confirmation still on its way
   * could yet make them a viewer there.
   */
  drop(shareId: string): Promise<void>
  /**
   * Marks a confirmed viewer as being removed, written before the relay is asked to end
   * their share (KV-300): from then on nothing is sealed to them. One already being removed
   * is given back as it is, nothing written, so a removal can be asked again. Throws,
   * writing nothing, for a share id that is not a confirmed viewer here.
   */
  end(shareId: string): Promise<ApprovedViewer>
  /**
   * Takes a viewer being removed off the list, and remembers their key (`removed`) with whether
   * the relay `ended` their share or does not hold them, or was never known to. It does nothing
   * for a share id not kept, so it can be asked twice. Throws, writing nothing, for a viewer
   * not being removed: nobody leaves the list without the relay having been asked first.
   */
  forget(shareId: string, ended: boolean): Promise<void>
  /**
   * Takes everyone off the list, confirmed, pending and being removed, in one write: once a
   * recovery card has ended every share (KV-342), and the person has said to. The card is used up,
   * and is not given to a relay again. Throws, writing nothing, while the list cannot be told.
   */
  clear(): Promise<void>
}

/**
 * The list file's version. 2 (KV-300) adds `ending` to each viewer; a version 1 file reads
 * with nobody being removed. 3 (KV-302) adds `from`; a viewer in a file from before reads
 * as sent check-ins from their approval onward, since the date they were shown was not
 * kept: less than the person agreed to, never more, and nothing had been sent to anyone
 * before it. 4 (KV-351) adds `removed` and `disagreed`; an older file remembers nobody
 * removed. 5 (KV-352) adds `cards`, and what became of the card to `disagreed`; an older file
 * knows of no card. An older file is written as version 5 at its next change. A build from before
 * reads a newer file as not its own, and keeps it, rather than send to a viewer being
 * removed or from a day nobody chose.
 */
const FILE_VERSION = 5
const FILE_VERSIONS_READ: readonly unknown[] = [1, 2, 3, 4, 5]

/**
 * What `toShared` and `shareSet` take for `approved`: grants read from one place. A
 * `per-viewer` field added to the share tables does not compile here until a viewer
 * records whether they have it.
 */
export function sharingWith(approved: ApprovedViewer): Viewer {
  // Thrown, not skipped: a caller sealing to a pending viewer has the list wrong (review of #287).
  if (!approved.confirmed) throw new Error('That viewer is not confirmed, so nothing is sent to them.')
  // Likewise one being removed (KV-300): nothing new from the moment the person said so.
  if (approved.ending !== null) throw new Error('That viewer is being removed, so nothing is sent to them.')
  return { shareId: approved.shareId, painNote: approved.painNote }
}

/** A person's id as the history keeps one: text with no blank ends, and never the demo's. */
const isPersonId = (id: unknown): id is string =>
  typeof id === 'string' && id !== '' && id.trim() === id && id !== DEMO_PERSON_ID

/** Two keys, and two different ones: a viewer's signing and receiving keys are never one. */
const isKeys = (value: unknown): value is Keys =>
  isObject(value) && isKey(value.key) && isKey(value.receiveKey) && value.key !== value.receiveKey

const isTime = (value: unknown): value is string =>
  typeof value === 'string' && !Number.isNaN(Date.parse(value))

/**
 * `value` as a viewer, or null unless it is one, every field checked (KV-181's habit). Its
 * name and its person only as text: whether each holds is checked when it is given, and a
 * rule that moved between builds is no reason to lose who has access (review of #200, and
 * of #287 for the person).
 */
function viewerIn(value: unknown, version: unknown): ApprovedViewer | null {
  if (!isObject(value)) return null
  const { shareId, personId, viewer, name, painNote, approvedAt, confirmed } = value
  if (typeof shareId !== 'string' || shareId === '' || shareId.trim() !== shareId) return null
  if (typeof personId !== 'string' || personId === '' || !isKeys(viewer)) return null
  if (typeof name !== 'string' || typeof painNote !== 'boolean' || !isTime(approvedAt)) {
    return null
  }
  if (typeof confirmed !== 'boolean') return null
  // Version 1 kept nobody being removed; from version 2 it is always written, and only a
  // confirmed viewer is ever being removed.
  const ending = version === 1 ? null : value.ending
  if (ending !== null && !(confirmed && isTime(ending))) return null
  // From version 3 always written: a check-in's time, or null for "from approval on".
  const from = version === 1 || version === 2 ? null : value.from
  if (from !== null && !isInstant(from)) return null
  return {
    shareId,
    personId,
    viewer: { key: viewer.key, receiveKey: viewer.receiveKey },
    name,
    painNote,
    approvedAt,
    from,
    confirmed,
    ending,
  }
}

/** Whether any two of `viewers` share a share id, or either of their keys. */
function overlaps(viewers: readonly ApprovedViewer[]): boolean {
  const ids = new Set(viewers.map((v) => v.shareId))
  const keys = new Set(viewers.flatMap((v) => [v.viewer.key, v.viewer.receiveKey]))
  return ids.size !== viewers.length || keys.size !== viewers.length * 2
}

/** What the file keeps: who is on the list, and the keys of whoever was taken off it. */
interface Kept {
  viewers: ApprovedViewer[]
  removed: Removed[]
  disagreed: RelayNote | null
  cards: CardsKept
}

const NO_CARDS: CardsKept = { current: null, making: null, void: [] }
const NOTHING: Kept = { viewers: [], removed: [], disagreed: null, cards: NO_CARDS }

/** `cards` with `gone` good for nothing more, each kept once. */
function voiding(cards: CardsKept, ...gone: CardsKept['void']): CardsKept {
  const { current, making } = cards
  const isGone = (key: string | undefined): boolean => gone.some((v) => v.key === key)
  return {
    current: isGone(current?.key) ? null : current,
    making: isGone(making?.key) ? null : making,
    void: [...cards.void.filter((v) => !isGone(v.key)), ...gone],
  }
}

/** `cards` once the relay took this one: the one it replaced is void, and so is any before it. */
function withMade(cards: CardsKept, { key, address, replaces }: CardMade): CardsKept {
  const { current } = cards
  const gone = replaces === null || replaces === key ? [] : [{ key: replaces, address, told: true }]
  if (current !== null && current.key !== key && current.key !== replaces) {
    gone.push({ key: current.key, address: current.address, told: true })
  }
  const { void: all } = voiding(cards, ...gone)
  return { current: { key, address, usedAt: null }, making: null, void: all.filter((v) => v.key !== key) }
}

/** `cards` with the one being made as made, when the relay is known to have had `key`. */
const landed = (cards: CardsKept, key: string | null): CardsKept =>
  cards.making !== null && cards.making.key === key ? withMade(cards, cards.making) : cards

/** The note once a card was made: the one it was about is gone, used or not. */
const aboutNew = (note: RelayNote | null): RelayNote | null =>
  note === null ? null : { ...note, card: 'works', useLost: false }

/** `value` as what is kept of the cards, or null when it is not that. */
function cardsIn(value: unknown): CardsKept | null {
  if (!isObject(value) || !Array.isArray(value.void)) return null
  const gone: CardsKept['void'] = []
  for (const v of value.void) {
    if (!isObject(v) || !isKey(v.key) || typeof v.address !== 'string' || typeof v.told !== 'boolean') {
      return null
    }
    gone.push({ key: v.key, address: v.address, told: v.told })
  }
  // None is both good and void.
  const keys = new Set(gone.map((v) => v.key))
  if (keys.size !== gone.length) return null
  const current = currentIn(value.current)
  const making = makingIn(value.making)
  if (current === undefined || making === undefined) return null
  if ((current !== null && keys.has(current.key)) || (making !== null && keys.has(making.key))) return null
  return { current, making, void: gone }
}

/** `value` as the card made last, null for none, or undefined when it is neither. */
function currentIn(value: unknown): CardsKept['current'] | undefined {
  if (value === null) return null
  if (!isObject(value) || !isKey(value.key) || typeof value.address !== 'string') return undefined
  const { key, address, usedAt } = value
  if (usedAt !== null && !Number.isSafeInteger(usedAt)) return undefined
  return { key, address, usedAt: usedAt as number | null }
}

/** `value` as the card being made, null for none, or undefined when it is neither. */
function makingIn(value: unknown): CardsKept['making'] | undefined {
  if (value === null) return null
  if (!isObject(value) || !isKey(value.key) || typeof value.address !== 'string') return undefined
  const { key, address, replaces, at } = value
  if ((replaces !== null && !isKey(replaces)) || !Number.isSafeInteger(at)) return undefined
  return { key, address, replaces, at: at as number }
}

/** `value` as the note kept, null for none, or undefined when it is neither. */
function noteIn(value: unknown, version: unknown): RelayNote | null | undefined {
  if (value === null) return null
  // Version 4 kept only when, and nothing of the card was known.
  if (version === 4) return isTime(value) ? { at: value, card: 'unsure', calledOff: false, useLost: false } : undefined
  if (!isObject(value) || !isTime(value.at)) return undefined
  const { at, card, calledOff, useLost } = value
  if (card !== null && card !== 'works' && card !== 'unsure') return undefined
  if (typeof calledOff !== 'boolean' || typeof useLost !== 'boolean') return undefined
  return { at, card, calledOff, useLost }
}

/** `kept` without `gone`, their keys remembered: nobody on the list was taken off it before. */
const without = (kept: Kept, gone: readonly ApprovedViewer[], ended: boolean): Kept => ({
  ...kept,
  viewers: kept.viewers.filter((v) => !gone.includes(v)),
  removed: [...kept.removed, ...gone.map((v) => ({ key: v.viewer.key, ended }))],
})

/** `value` as whoever was taken off the list, each once, or null when it is not that. */
function removedIn(value: unknown): Removed[] | null {
  if (!Array.isArray(value)) return null
  const removed: Removed[] = []
  for (const r of value) {
    if (!isObject(r) || !isKey(r.key) || typeof r.ended !== 'boolean') return null
    removed.push({ key: r.key, ended: r.ended })
  }
  return new Set(removed.map((r) => r.key)).size === removed.length ? removed : null
}

/** What a list file's seal opened to, or null when it is not a list. */
function keptIn(opened: string, version: unknown): Kept | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(opened)
  } catch {
    return null
  }
  if (!isObject(parsed) || !Array.isArray(parsed.viewers)) return null
  const viewers: ApprovedViewer[] = []
  for (const item of parsed.viewers) {
    const viewer = viewerIn(item, version)
    if (viewer === null) return null
    viewers.push(viewer)
  }
  // From version 4 always written. Nobody is both on the list and off it.
  const remembers = version === 4 || version === FILE_VERSION
  const removed = remembers ? removedIn(parsed.removed) : []
  if (removed === null || viewers.some((v) => removed.some((r) => r.key === v.viewer.key))) return null
  const disagreed = remembers ? noteIn(parsed.disagreed, version) : null
  const cards = version === FILE_VERSION ? cardsIn(parsed.cards) : NO_CARDS
  if (disagreed === undefined || cards === null) return null
  return overlaps(viewers) ? null : { viewers, removed, disagreed, cards }
}

const copyOf = (v: ApprovedViewer): ApprovedViewer => ({ ...v, viewer: { ...v.viewer } })

/** Why `add` will not keep a viewer, by status. */
function refusal(status: Exclude<ViewersStatus, 'ready'>): string {
  switch (status) {
    case 'not-yet':
      return "The operating system's key is not saved yet, so nobody can be added."
    case 'no-key-store':
      return 'This computer keeps no key for the app, so it does not share, and nobody can be added.'
    case 'locked':
      return 'The list of who has access could not be read just now, so nobody was added.'
    case 'unread':
      return 'The list of who has access has not been read yet, so nobody was added.'
    case 'unreadable':
      return (
        'The list of who has access will not open here. It is kept as it is, and nobody ' +
        'can be added over it.'
      )
  }
}

/** The key store refused to seal: nothing was written. */
const NOT_SEALED = 'The key store could not be reached, so nobody was added.'

/**
 * The key store was reached, and sealed under a key any Linux install opens: nothing was
 * written, and said as its own refusal, not as a store out of reach (review of #289).
 */
const NOT_KEYED =
  "This computer's key store sealed the list under a fixed key, not this computer's own, " +
  'so nobody was added.'

/** What the store asks of the rest of the app. */
export interface ViewerStoreOptions {
  /**
   * Whether `personId` is a person on this computer's list now (review of #287): the
   * history's `people()`, asked as a viewer is added, so nobody is kept for a person who
   * never was one or was removed while the approval screen was open.
   */
  isPerson(personId: string): Promise<boolean>
  now?: () => Date
  /**
   * Told, for a page already open, once a note that the relay had forgotten something is kept, or
   * the relay has heard at last that a card is void.
   */
  noted?: () => void
}

export function createViewerStore(
  path: string,
  cipher: TrustCipher,
  { isPerson, now = () => new Date(), noted = () => undefined }: ViewerStoreOptions,
): ViewerStore {
  /** What the file held when last read: not read yet, nothing, kept unread, or the list. */
  let found: 'unread' | 'nothing' | 'locked' | 'unreadable' | Kept = 'unread'
  let reading: Promise<ViewersStatus> | null = null
  // Each add checks the list it writes over: one at a time.
  const exclusive = oneAtATime()

  const status = (): ViewersStatus => {
    if (found === 'unread' || found === 'locked' || found === 'unreadable') return found
    if (found !== 'nothing') return 'ready'
    if (!cipher.holdsKey) return 'no-key-store'
    return cipher.encrypts ? 'ready' : 'not-yet'
  }

  /** What the file at `path` holds, as `found` keeps it. Never throws. */
  const read = async (): Promise<typeof found> => {
    // A temporary file a crash left removed, and the file made its own user's (KV-257).
    const said = await keepToOwnUser(path)
    if (said !== null) console.error(said)
    let text: string
    try {
      text = await readFile(path, 'utf8')
    } catch (err) {
      const code = (err as { code?: unknown }).code
      if (code === 'ENOENT') return 'nothing'
      if (code === 'EISDIR' || code === 'ENOTDIR') return 'unreadable'
      return 'locked'
    }
    let file: unknown
    try {
      file = JSON.parse(text)
    } catch {
      return 'unreadable'
    }
    if (!isObject(file) || !FILE_VERSIONS_READ.includes(file.version) || typeof file.sealed !== 'string') {
      return 'unreadable'
    }
    // Opened only under a key anyone could not seal with (review of #287): with none held
    // here, or a seal any install opens, the file is not one to trust, and it is kept.
    // Whether a key is held is asked after whether the store is reachable (review of #289):
    // one out of reach at start holds none for now, and its file is locked, not unreadable.
    if (!cipher.keyed(file.sealed)) return 'unreadable'
    if (!(await cipher.available())) return 'locked'
    if (!cipher.holdsKey) return 'unreadable'
    let opened: string
    try {
      opened = await cipher.open(file.sealed)
    } catch {
      // On macOS a dismissed Keychain prompt fails like a key that is not ours: read as
      // locked there, and asked again, since nothing here replaces it.
      return cipher.lockedLooksLikeForeign ? 'locked' : 'unreadable'
    }
    return keptIn(opened, file.version) ?? 'unreadable'
  }

  const load = (): Promise<ViewersStatus> => {
    if (reading !== null) return reading
    if (found !== 'unread' && found !== 'locked') return Promise.resolve(status())
    reading = read().then((what) => {
      found = what
      reading = null
      return status()
    })
    return reading
  }

  const held = (): Kept | null =>
    typeof found === 'object' ? found : found === 'nothing' ? NOTHING : null

  /** What is kept as it stands, once it can be changed; throws, in words, while it cannot. */
  const changeable = async (): Promise<Kept> => {
    await load()
    const standing = status()
    if (standing !== 'ready') throw new Error(refusal(standing))
    return held() ?? NOTHING
  }

  /** `after` sealed and written whole, then held: on any failure, nothing held changes. */
  const write = async (after: Kept): Promise<void> => {
    // Asked before sealing, so a key store out of reach is said in words.
    if (!(await cipher.available())) throw new Error(NOT_SEALED)
    let sealed: string
    try {
      sealed = await cipher.seal(JSON.stringify(after))
    } catch {
      throw new Error(NOT_SEALED)
    }
    // Never written in a form it would refuse to read (review of #287).
    if (!cipher.keyed(sealed)) throw new Error(NOT_KEYED)
    const text = JSON.stringify({ version: FILE_VERSION, sealed })
    try {
      await mkdir(dirname(path), { recursive: true })
      // Its own user's from before a byte is in it (KV-257), flushed, then renamed.
      await replaceFile(path, text, OWN_USER_ONLY)
    } catch (err) {
      // What is on disk now is read again before anything else is decided, and the
      // reading starts here (review of #287): until it lands the list cannot be told,
      // and nothing else would start it.
      found = 'unread'
      void load()
      throw err
    }
    found = after
  }

  const where = (confirmed: boolean) => (): ApprovedViewer[] | null =>
    held()
      ?.viewers.filter((v) => v.confirmed === confirmed)
      .map(copyOf) ?? null

  return {
    load,
    status,
    setAside: (folder) =>
      exclusive(() =>
        setAsideBy({ path, load, reset: () => (found = 'unread'), locked: refusal('locked') }, folder),
      ),
    putBack: (folder) => exclusive(() => putBackBy({ path, reset: () => (found = 'unread') }, folder)),
    list: where(true),
    pending: where(false),
    removed: () => held()?.removed.map((r) => ({ ...r })) ?? null,
    endedAtRelay: (key) =>
      exclusive(async () => {
        const kept = await changeable()
        if (!kept.removed.some((r) => r.key === key && !r.ended)) return
        const removed = kept.removed.map((r) => (r.key === key ? { key, ended: true } : r))
        await write({ ...kept, removed })
      }),
    disagreed: {
      now: () => {
        const note = held()?.disagreed ?? null
        return note === null ? null : { ...note }
      },
      note: ({ card, calledOff, useLost }) =>
        exclusive(async () => {
          const kept = await changeable()
          const was = kept.disagreed
          const disagreed: RelayNote = {
            at: now().toISOString(),
            card,
            calledOff: calledOff || was?.calledOff === true,
            useLost: useLost || was?.useLost === true,
          }
          await write({ ...kept, disagreed })
          noted()
        }),
      clear: () =>
        exclusive(async () => {
          const kept = await changeable()
          if (kept.disagreed !== null) await write({ ...kept, disagreed: null })
        }),
    },
    cards: {
      now: () => {
        const cards = held()?.cards
        return cards === undefined ? null : structuredClone(cards)
      },
      making: (card) =>
        exclusive(async () => {
          const kept = await changeable()
          // Asked again for one the relay is known to have taken since.
          if (kept.cards.current?.key === card.key) return
          // The relay had the one before this, whatever became of its answer.
          const cards = landed(kept.cards, card.replaces)
          const gone = cards.void.filter((v) => v.key !== card.key)
          await write({ ...kept, cards: { ...cards, making: { ...card, at: now().getTime() }, void: gone } })
        }),
      made: (card) =>
        exclusive(async () => {
          const kept = await changeable()
          await write({ ...kept, cards: withMade(kept.cards, card), disagreed: aboutNew(kept.disagreed) })
        }),
      settled: (key, came) =>
        exclusive(async () => {
          const kept = await changeable()
          const { cards } = kept
          if (cards.making === null || cards.making.key !== key) return
          if (came === 'made') {
            await write({ ...kept, cards: landed(cards, key), disagreed: aboutNew(kept.disagreed) })
            return
          }
          // Of neither is it known whether it is good.
          const current = came === 'unknown' ? null : cards.current
          await write({ ...kept, cards: { ...cards, current, making: null } })
        }),
      voided: (key, address, told) =>
        exclusive(async () => {
          const kept = await changeable()
          const was = kept.cards.void.find((v) => v.key === key)
          // Once told, it was told.
          if (was !== undefined && (was.told || !told)) return
          await write({ ...kept, cards: voiding(landed(kept.cards, key), { key, address, told }) })
          if (was !== undefined) noted()
        }),
      used: (key, at) =>
        exclusive(async () => {
          const kept = await changeable()
          const { current } = kept.cards
          if (current === null || current.key !== key || current.usedAt === at) return
          await write({ ...kept, cards: { ...kept.cards, current: { ...current, usedAt: at } } })
        }),
    },

    add: (approval, askFirst) =>
      exclusive(async () => {
        const kept = await changeable()
        const before = kept.viewers
        const { personId, viewer, painNote } = approval
        if (!isPersonId(personId)) throw new Error('That is not a person whose check-ins can be shared.')
        if (!isKeys(viewer)) throw new Error("That is not a viewer's keys.")
        if (typeof painNote !== 'boolean') throw new Error('Whether the pain note is shared is not said.')
        // Checked here, so a caller that sends none is told so, not `normalize` failing (review of #287).
        if (typeof approval.name !== 'string') throw new Error('That is not a name.')
        if (!(await isPerson(personId))) {
          throw new Error("That person is not on this computer's list now, so nobody was added.")
        }
        // Either key, in either place, whoever it was approved for: one key pair is one share,
        // as the relay holds it (`takenBy`), so a caregiver following two people here pairs
        // twice, with two pairs (KV-18's many-to-many; review of #287).
        const keys = new Set(before.flatMap((v) => [v.viewer.key, v.viewer.receiveKey]))
        if (keys.has(viewer.key) || keys.has(viewer.receiveKey)) {
          return { ok: false, problem: 'keys-held' }
        }
        // The signature that their sharing ended names the key, and their phone deletes on it
        // whenever it is shown one, so a key is never approved twice (KV-317, KV-351). In either
        // place, as the relay holds an ended key to be anyone's.
        if (kept.removed.some((r) => r.key === viewer.key || r.key === viewer.receiveKey)) {
          return { ok: false, problem: 'keys-removed' }
        }
        // Told apart among this person's viewers, as people are among themselves (KV-18).
        const named = checkName(approval.name, before.filter((v) => v.personId === personId))
        if (!named.ok) return named
        // Asked last, of what is kept: a name the dialog shows has passed `checkName`, so it
        // holds no break that could draw a line of its own (KV-296).
        const consent = await askFirst({ personId, name: named.name, painNote })
        if (consent === false) return { ok: false, declined: true }
        if (consent.from !== null && !isInstant(consent.from)) {
          throw new Error('That is not when a viewer\u2019s history begins.')
        }
        const added: ApprovedViewer = {
          shareId: randomUUID(),
          personId,
          viewer: { key: viewer.key, receiveKey: viewer.receiveKey },
          name: named.name,
          painNote,
          approvedAt: now().toISOString(),
          from: consent.from,
          confirmed: false,
          ending: null,
        }
        await write({ ...kept, viewers: [...before, added] })
        return { ok: true, viewer: copyOf(added) }
      }),

    confirm: (shareId) =>
      exclusive(async () => {
        const kept = await changeable()
        const before = kept.viewers
        const at = before.findIndex((v) => v.shareId === shareId && !v.confirmed)
        const was = before[at]
        if (was === undefined) throw new Error('That viewer is not waiting to be confirmed here.')
        const made: ApprovedViewer = { ...was, confirmed: true }
        await write({ ...kept, viewers: before.map((v, i) => (i === at ? made : v)) })
        return copyOf(made)
      }),

    drop: (shareId) =>
      exclusive(async () => {
        const kept = await changeable()
        const was = kept.viewers.find((v) => v.shareId === shareId)
        if (was === undefined) return
        // Ending a confirmed share is revocation: at the relay as well as here (#45).
        if (was.confirmed) throw new Error('That viewer is confirmed: ending their access is not done here.')
        await write(without(kept, [was], false))
      }),

    end: (shareId) =>
      exclusive(async () => {
        const kept = await changeable()
        const before = kept.viewers
        const at = before.findIndex((v) => v.shareId === shareId && v.confirmed)
        const was = before[at]
        if (was === undefined) throw new Error('That is not someone on the list of who has access.')
        if (was.ending !== null) return copyOf(was)
        const made: ApprovedViewer = { ...was, ending: now().toISOString() }
        await write({ ...kept, viewers: before.map((v, i) => (i === at ? made : v)) })
        return copyOf(made)
      }),

    forget: (shareId, ended) =>
      exclusive(async () => {
        const kept = await changeable()
        const was = kept.viewers.find((v) => v.shareId === shareId)
        if (was === undefined) return
        if (was.ending === null) throw new Error('That viewer is not being removed: the relay is asked first.')
        await write(without(kept, [was], ended))
      }),

    clear: () =>
      exclusive(async () => {
        const kept = await changeable()
        const gone = [kept.cards.current, kept.cards.making].filter((c) => c !== null)
        if (kept.viewers.length === 0 && gone.length === 0) return
        const cards = voiding(kept.cards, ...gone.map(({ key, address }) => ({ key, address, told: true })))
        await write({ ...without(kept, kept.viewers, true), cards })
      }),
  }
}
