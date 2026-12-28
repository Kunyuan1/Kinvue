import type { SharedRecord } from '@kinvue/core/share'
import { FIRST_LINK, isLink, readEnvelope } from '@kinvue/core/sync/envelope'
import { checkInIdIn, DELETION, readMessage } from '@kinvue/core/sync/message'
import { isObject, isSignature, isStream } from '@kinvue/core/sync/protocol'
import {
  openFromStorage,
  publicKeys,
  sealForStorage,
  sha256Hex,
  signatureHolds,
  type Signed,
} from './crypto'
import { type Keeping, readKept, UnreadableKeptError } from './keeping'
import type { LiveShare } from './shares'

/**
 * The check-ins a share has brought, as the phone keeps them (KV-315): each envelope's
 * **signed text and signature, exactly as they came out of the box**, in stream order with
 * none missing. Everything else is worked out from them when it is read.
 *
 * - **It is what a second delivery is compared with** (T13): the check-in device seals an
 *   uncollected check-in again after thirteen days, and that copy is the same one only when
 *   both are byte for byte the same.
 * - **What was held aside is not lost.** A message this version cannot read stays as it
 *   came, so the version that can shows it.
 * - **A check-in deleted at the check-in computer is deleted here** (KV-325, T12): its text
 *   and signature go, and its link stays, in the one write that keeps the message saying so.
 *   So a phone that has said it holds the deletion no longer holds the check-in, there is no
 *   moment between the two for an app to be killed in, and the check-ins after it are still
 *   held to the chain. The deletion wins whichever of the two came first (KV-30).
 * - **It is sealed under a key of the share's own**, which is in the phone's secure storage
 *   and goes when the share ends (T12, review of #316). The app's files may be copied into a
 *   backup of the phone that nobody here can reach; what is copied is noise without the key.
 * - **Read back, it is checked again.** A byte changed anywhere, in a signature as much as
 *   in a text, does not open. Then every link, and the last signature before each one deleted
 *   and at the end: through the links those cover every text still held, whoever has the key
 *   it is sealed under (review of #326). A file that does not check is refused whole and left
 *   as it is, never shown, so damage here is never taken for the relay's doing.
 */

/** Why the phone stopped partway through what the relay handed it, and at which envelope. */
export type Trouble = {
  /** The envelope's number in the stream: the first one not taken. */
  stream: number
  what:
    /** Later ones are there and this one is not. */
    | 'missing'
    /** It does not open with this phone's key, or holds no envelope. */
    | 'unopened'
    /** It opens, and the check-in device did not sign it. */
    | 'unsigned'
    /** The device signed it, for another phone, another number or another history. */
    | 'misplaced'
    /** One already held came again, and it is not the same. */
    | 'changed'
}

const TROUBLES: readonly string[] = ['missing', 'unopened', 'unsigned', 'misplaced', 'changed']

/** What is left of a check-in that was deleted: the link the envelope after it names. */
export interface Deleted {
  deleted: string
}

const isDeleted = (kept: Signed | Deleted): kept is Deleted => 'deleted' in kept

/** Whether `came` is the envelope `kept` is, or was before its check-in was deleted (T13). */
export async function isSame(kept: Signed | Deleted, came: Signed): Promise<boolean> {
  return isDeleted(kept)
    ? kept.deleted === (await sha256Hex(came.signed))
    : kept.signed === came.signed && kept.signature === came.signature
}

/** What is held for one share. */
export interface Held {
  /** Stream 1 first, none missing: the envelope at stream n is `envelopes[n - 1]`. */
  envelopes: (Signed | Deleted)[]
  /** The last one's link, which the next one names; `FIRST_LINK` before the first. */
  link: string
  /** What stopped the last delivery, until one passes. */
  trouble: Trouble | null
}

/** 2 since KV-325, when one deleted began to leave its link. No phone kept a 1: there is no app yet (#179). */
export const CHECK_INS_VERSION = 2
const WHAT = 'The check-ins on this phone'
const nameOf = (share: string): string => `check-ins-${share}`

/** Whose check-ins: the share, the phone's own key for it, and the device's. */
export interface Whose {
  share: string
  viewer: string
  device: string
  /** What they are sealed under here (`LiveShare.filesKey`). */
  filesKey: string
}

/** Whose check-ins `share`'s are. */
export async function whoseOf(share: LiveShare): Promise<Whose> {
  const { key } = await publicKeys(share.secrets)
  return { share: share.id, viewer: key, device: share.device.key, filesKey: share.filesKey }
}

export interface CheckInStore {
  load(whose: Whose): Promise<Held>
  save(whose: Whose, held: Held): Promise<void>
  remove(share: string): Promise<void>
}

function troubleOf(value: unknown): Trouble | null {
  if (value === null) return null
  if (isObject(value) && isStream(value.stream) && typeof value.what === 'string') {
    if (TROUBLES.includes(value.what)) {
      return { stream: value.stream, what: value.what as Trouble['what'] }
    }
  }
  throw new UnreadableKeptError(WHAT, 'what stopped the last delivery does not read')
}

export function createCheckInStore(files: Keeping): CheckInStore {
  return {
    load: async ({ share, viewer, device, filesKey }) => {
      const file = await readKept(files, nameOf(share), CHECK_INS_VERSION, WHAT)
      if (file === null) return { envelopes: [], link: FIRST_LINK, trouble: null }
      const text = typeof file.sealed === 'string' ? await openFromStorage(filesKey, file.sealed) : null
      if (text === null) throw new UnreadableKeptError(WHAT, 'they do not open with their key')
      const kept = JSON.parse(text) as Record<string, unknown>
      if (!Array.isArray(kept.envelopes)) throw new UnreadableKeptError(WHAT, 'it holds no list')
      const envelopes: (Signed | Deleted)[] = []
      // The last signed one since the one deleted before it: what a signature is checked of.
      let latest: Signed | null = null
      let link = FIRST_LINK
      const covered = async (): Promise<void> => {
        if (latest !== null && !(await signatureHolds(device, latest.signed, latest.signature))) {
          throw new UnreadableKeptError(WHAT, `number ${envelopes.length} is not signed`)
        }
        latest = null
      }
      for (const value of kept.envelopes as unknown[]) {
        const stream = envelopes.length + 1
        const broken = (): Error => new UnreadableKeptError(WHAT, `number ${stream} does not check`)
        if (!isObject(value)) throw broken()
        if (value.deleted !== undefined) {
          if (!isLink(value.deleted)) throw broken()
          // Its link is only what is kept here: nothing after it covers what is before it.
          await covered()
          link = value.deleted
          envelopes.push({ deleted: link })
          continue
        }
        if (typeof value.signed !== 'string') throw broken()
        const { signed, signature } = value
        const contents = readEnvelope(signed)
        if (typeof contents === 'string' || !isSignature(signature)) throw broken()
        if (contents.viewer !== viewer || contents.stream !== stream) throw broken()
        if (contents.previous !== link) throw broken()
        link = await sha256Hex(signed)
        latest = { signed, signature }
        envelopes.push(latest)
      }
      await covered()
      return { envelopes, link, trouble: troubleOf(kept.trouble) }
    },
    save: async ({ share, filesKey }, { envelopes, trouble }) => {
      const sealed = await sealForStorage(filesKey, JSON.stringify({ envelopes, trouble }))
      await files.write(nameOf(share), JSON.stringify({ version: CHECK_INS_VERSION, sealed }))
    },
    remove: (share) => files.remove(nameOf(share)),
  }
}

/** The text of the message in an envelope this phone checked when it took it. */
function messageIn({ signed }: Signed): string {
  const contents = readEnvelope(signed)
  if (typeof contents === 'string') throw new UnreadableKeptError(WHAT, contents)
  return contents.record
}

/** The ids of the check-ins that `envelopes` say were deleted. */
function deletedIn(envelopes: Held['envelopes']): Set<string> {
  const ids = new Set<string>()
  for (const kept of envelopes) {
    if (isDeleted(kept)) continue
    const message = readMessage(messageIn(kept))
    if ('kind' in message && message.kind === DELETION) ids.add(message.id)
  }
  return ids
}

/**
 * `held` with nothing left of each check-in it says was deleted but its link: every copy of
 * it, those this app cannot read included, wherever in the stream each is.
 */
export async function withoutDeleted(held: Held): Promise<Held> {
  const gone = deletedIn(held.envelopes)
  if (gone.size === 0) return held
  const envelopes = await Promise.all(
    held.envelopes.map(async (kept) => {
      if (isDeleted(kept) || !gone.has(checkInIdIn(messageIn(kept)) ?? '')) return kept
      return { deleted: await sha256Hex(kept.signed) }
    }),
  )
  return { ...held, envelopes }
}

/** A message this phone holds and does not show as a check-in, and why, in words. */
export interface Aside {
  stream: number
  why: string
  /**
   * `newer`: a later version of this app may read it. `differs`: a second copy of a check-in
   * held, that is not the same. `unreadable`: neither.
   */
  kind: 'newer' | 'differs' | 'unreadable'
}

/** What is held, as a screen shows it. */
export interface Shown {
  /**
   * Oldest first by when each was taken, never by stream number: one restored on the
   * check-in device after newer ones were sent comes later in the stream (review of #303).
   */
  checkIns: SharedRecord[]
  aside: Aside[]
  deleted: {
    /** How many were deleted at the check-in computer, and so here (KV-325). */
    count: number
    /** Whether one of them came after every check-in still held: what is latest is not what was. */
    latest: boolean
  }
}

/**
 * The check-ins in what is held, and what was held aside (KV-181). **Two copies of one
 * check-in are one; two that differ under one id are not merged** (KV-30): the first stands
 * and the second is held aside, since taking either quietly would lose the other unseen.
 */
export function shownIn(held: Held): Shown {
  const byId = new Map<string, { record: SharedRecord; text: string }>()
  const aside: Aside[] = []
  const deleted = { count: 0, latest: false }
  const said = new Set<string>()
  held.envelopes.forEach((kept, i) => {
    if (isDeleted(kept)) {
      deleted.count += 1
      deleted.latest = true
      return
    }
    const text = messageIn(kept)
    const message = readMessage(text)
    if ('heldAside' in message) {
      aside.push({
        stream: i + 1,
        why: message.heldAside,
        kind: message.newer ? 'newer' : 'unreadable',
      })
      return
    }
    if (message.kind === DELETION) {
      said.add(message.id)
      return
    }
    const { record } = message
    deleted.latest = false
    const first = byId.get(record.id)
    if (first === undefined) byId.set(record.id, { record, text })
    else if (first.text !== text) {
      aside.push({
        stream: i + 1,
        why: 'it differs from a check-in already held under the same id',
        kind: 'differs',
      })
    }
  })
  const checkIns = [...byId.values()]
    .map(({ record }) => record)
    .sort((a, b) => (a.capturedAt < b.capturedAt ? -1 : a.capturedAt > b.capturedAt ? 1 : 0))
  // Two copies of one check-in are one deleted, and only the deletions say whose copies.
  deleted.count = Math.min(deleted.count, said.size)
  return { checkIns, aside, deleted }
}
