import type { SharedRecord } from '@kinvue/core/share'
import { FIRST_LINK, readEnvelope } from '@kinvue/core/sync/envelope'
import { readMessage } from '@kinvue/core/sync/message'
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
 * - **It is sealed under a key of the share's own**, which is in the phone's secure storage
 *   and goes when the share ends (T12, review of #316). The app's files may be copied into a
 *   backup of the phone that nobody here can reach; what is copied is noise without the key.
 * - **Read back, it is checked again.** A byte changed anywhere, in a signature as much as
 *   in a text, does not open. Then every link, and the last signature, which through the
 *   links covers every text. A file that does not check is refused whole and left as it is,
 *   never shown, so damage here is never taken for the relay's doing.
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

/** What is held for one share. */
export interface Held {
  /** Stream 1 first, none missing: the envelope at stream n is `envelopes[n - 1]`. */
  envelopes: Signed[]
  /** The last one's link, which the next one names; `FIRST_LINK` before the first. */
  link: string
  /** What stopped the last delivery, until one passes. */
  trouble: Trouble | null
}

export const CHECK_INS_VERSION = 1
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
      const envelopes: Signed[] = []
      let link = FIRST_LINK
      for (const value of kept.envelopes as unknown[]) {
        const stream = envelopes.length + 1
        const broken = (): Error => new UnreadableKeptError(WHAT, `number ${stream} does not check`)
        if (!isObject(value) || typeof value.signed !== 'string') throw broken()
        const { signed, signature } = value
        const contents = readEnvelope(signed)
        if (typeof contents === 'string' || !isSignature(signature)) throw broken()
        if (contents.viewer !== viewer || contents.stream !== stream) throw broken()
        if (contents.previous !== link) throw broken()
        link = await sha256Hex(signed)
        envelopes.push({ signed, signature })
      }
      const latest = envelopes.at(-1)
      if (latest !== undefined && !(await signatureHolds(device, latest.signed, latest.signature))) {
        throw new UnreadableKeptError(WHAT, `number ${envelopes.length} is not signed`)
      }
      return { envelopes, link, trouble: troubleOf(kept.trouble) }
    },
    save: async ({ share, filesKey }, { envelopes, trouble }) => {
      const sealed = await sealForStorage(filesKey, JSON.stringify({ envelopes, trouble }))
      await files.write(nameOf(share), JSON.stringify({ version: CHECK_INS_VERSION, sealed }))
    },
    remove: (share) => files.remove(nameOf(share)),
  }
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
}

/**
 * The check-ins in what is held, and what was held aside (KV-181). **Two copies of one
 * check-in are one; two that differ under one id are not merged** (KV-30): the first stands
 * and the second is held aside, since taking either quietly would lose the other unseen.
 */
export function shownIn(held: Held): Shown {
  const byId = new Map<string, { record: SharedRecord; text: string }>()
  const aside: Aside[] = []
  held.envelopes.forEach(({ signed }, i) => {
    const contents = readEnvelope(signed)
    if (typeof contents === 'string') throw new UnreadableKeptError(WHAT, contents)
    const message = readMessage(contents.record)
    if ('heldAside' in message) {
      aside.push({
        stream: i + 1,
        why: message.heldAside,
        kind: message.newer ? 'newer' : 'unreadable',
      })
      return
    }
    const { record } = message
    const first = byId.get(record.id)
    if (first === undefined) byId.set(record.id, { record, text: contents.record })
    else if (first.text !== contents.record) {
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
  return { checkIns, aside }
}
