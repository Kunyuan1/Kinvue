import { mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { keepToOwnUser, OWN_USER_ONLY, replaceFile } from '@kinvue/core/session/replace'
import {
  envelopeBytes,
  envelopeProblem,
  type EnvelopeContents,
  FIRST_LINK,
  fitsSealed,
  isLink,
} from '@kinvue/core/sync/envelope'
import { isKey, isObject, isSealed, isStream, MAX_SEALED_CHARS } from '@kinvue/core/sync/protocol'
import type { TrustCipher } from './cipher'
import { type Entry, linkOf } from './envelope-seal'
import { oneAtATime } from './one-at-a-time'

/**
 * The outbox's streams on the check-in device (KV-302, the first half of #41): for each
 * viewer, the check-ins they are to be sent, each at its place in their stream and linked
 * to the one before (KV-231). KV-33 made the device the outbox, not the relay, so this is
 * what a viewer reconnecting after any gap is sent from.
 *
 * - **Each entry is the message text**, as `core/sync/message.ts` writes it from what
 *   `toShared` returned for that viewer, not the check-in itself: the stream's links are
 *   over the signed text, so it is kept exactly as it was linked.
 * - **Sealed once, and the seal kept** (KV-304). Sealing gives different bytes every time,
 *   and the relay counts different bytes at a waiting stream as a new envelope, a new
 *   delivery in the viewer's access history (KV-224). So an entry is sealed before its first
 *   post and those bytes posted every time after, which the relay holds once (#30). When
 *   those bytes were first handed to the relay is kept, so they are sealed again before the
 *   relay would drop them.
 * - **What was ever handed to the relay is never changed** (review of #305). Once offered,
 *   answered or not, the relay may have it and the viewer's phone may have fetched it, so
 *   its number, its link and what it says are fixed: changing one would break the chain the
 *   phone holds, for good. `offered` is set before the post and never cleared.
 * - **A check-in deleted here before it was ever offered is taken out** (KV-304; review of
 *   #305): its entry goes, and the entries after it, none of them offered either, are
 *   numbered again and linked again, so the viewer never learns there was one. One offered
 *   already stays, and reaches the phone, until a deletion can follow it there (#45).
 * - **Kept until acknowledged, not forever** (ARCHITECTURE.md, KV-302). A copy of every
 *   check-in a viewer was ever sent, kept for as long as the share lasts, would be a second
 *   history nobody sees or deletes. The relay is the authority on what a viewer has
 *   acknowledged, so an acknowledged entry goes; what stays is its number and its link,
 *   which the next entry names.
 * - **Which check-ins a stream has been given is kept by id**, for as long as the stream
 *   is, so filling it twice gives nothing twice, and one acknowledged long ago is not given
 *   again.
 * - **Kept like the list of who has access** (`device-viewers.ts`), in a file of its own
 *   beside it: sealed with the operating system's own key and never written plain, nor read
 *   unless sealed under it; written whole on each change; a file that will not open kept,
 *   never replaced, and nothing written over it — replacing it would restart every viewer's
 *   stream at 1, which their app refuses as a broken chain. Read whole or not at all.
 *
 * Nothing here seals to a viewer or reaches the network. Takes the cipher rather than
 * building it, so the rules are tested in plain node with a stand-in.
 */

/** One viewer's stream. */
export interface Stream {
  /** Whose stream: the viewer's share id on the list of who has access. */
  shareId: string
  /** Their signing key: the `viewer` every entry is signed to, and so linked over. */
  viewer: string
  /** The number the next entry takes, from 1. */
  next: number
  /** The link of the last entry given, which the next names; `FIRST_LINK` before the first. */
  link: string
  /** Every stream up to this one is acknowledged, so not kept; 0 before the first. */
  acknowledged: number
  /** The ids of the check-ins given a place in this stream, in the order given: one for each number. */
  given: string[]
  /**
   * The ids of check-ins too long to seal and send (review of #303): given no number, never
   * tried again, and said once, so one that could never be sent holds back nothing after it.
   */
  skipped: string[]
  /** The entries not yet acknowledged, in stream order: `acknowledged + 1` to `next - 1`. */
  entries: Kept[]
}

/** An entry as the outbox keeps it: with its seal once made, and what the relay was given. */
export interface Kept extends Entry {
  /** The sealed box the relay is sent for it, base64url; null until it is first sealed. */
  sealed: string | null
  /**
   * Whether it was ever handed to the relay at its number, answered or not (review of
   * #305). Never cleared: from then on it is not changed here.
   */
  offered: boolean
  /** When the bytes in `sealed` were first handed to the relay, in ms; null until then, and again once sealed anew. */
  offeredAt: number | null
  /** When the relay first said it took those bytes, in ms; null until then. */
  postedAt: number | null
}

/** One entry's seal, as `keepSealed` takes it. */
export interface MadeSeal {
  stream: number
  /** What it was sealed over: kept only while the entry still says this (review of #305). */
  previous: string
  record: string
  sealed: string
  /**
   * In place of the seal kept, and its post time with it: for an entry about to expire at
   * the relay, whose wait only new bytes start again (KV-304).
   */
  renewed?: true
}

/** One check-in to give a stream: its id, and its message text as it leaves for that viewer. */
export interface ToGive {
  id: string
  message: string
}

/** What one `give` did: how many check-ins it numbered, and which it left out as too long. */
export interface Given {
  given: number
  skipped: string[]
}

/** Where the outbox stands: as `ViewersStatus` says of the list (`device-viewers.ts`). */
export type OutboxStatus = 'unread' | 'ready' | 'not-yet' | 'no-key-store' | 'locked' | 'unreadable'

export interface OutboxStore {
  /** Reads the file, once it is there to read: again only while `locked`, or after a write that failed. Never throws. */
  load(): Promise<OutboxStatus>
  status(): OutboxStatus
  /** Copies of every stream, or null while the outbox cannot be told: unread, locked or unreadable. */
  streams(): Stream[] | null
  /**
   * Gives `viewer`'s stream each check-in in `items` it has not been given, in that order,
   * opening a stream if they have none, and nothing is written when nothing changed. One
   * whose message is too long to seal and send is left out (`Stream.skipped`), and the rest
   * are given. Throws, writing nothing, while the outbox cannot be changed, or for a stream
   * kept under other keys than `viewer`'s.
   */
  give(viewer: { shareId: string; key: string }, items: readonly ToGive[]): Promise<Given>
  /**
   * Lets go of `shareId`'s entries up to `through`, which the relay says they acknowledged.
   * Does nothing for a stream not kept, or one acknowledged that far already. Throws,
   * writing nothing, for a number past what was given: nobody acknowledges what does not exist.
   */
  acknowledged(shareId: string, through: number): Promise<void>
  /** Drops every stream but those of `shareIds`: the viewers still sent to. */
  keepOnly(shareIds: readonly string[]): Promise<void>
  /**
   * Keeps each entry's seal (KV-304), before it is posted, so every post after is the same
   * bytes. Does nothing for an entry acknowledged since it was sealed, or one that no longer
   * says what it was sealed over (taken out or numbered again meanwhile), nor one sealed
   * already unless the seal is `renewed`. Throws, writing nothing, for a seal that is not one.
   */
  keepSealed(shareId: string, made: readonly MadeSeal[]): Promise<void>
  /**
   * Notes that `shareId`'s entries `streams` are about to be handed to the relay at `at`:
   * before the post, so one whose answer is lost counts as offered (review of #305). Only
   * those sealed; the first time each seal was offered is kept.
   */
  offering(shareId: string, streams: readonly number[], at: number): Promise<void>
  /** Notes that the relay took `shareId`'s entries `streams` at `at`. Only those offered; the first time is kept. */
  posted(shareId: string, streams: readonly number[], at: number): Promise<void>
  /**
   * Takes out `shareId`'s entries for the check-ins `ids` (KV-304), where neither it nor any
   * entry after it was ever offered to the relay: those after it are numbered, linked and
   * sealed again, and the stream's `given` loses them. One at or before an entry offered
   * stays (#45). How many were taken out comes back; nothing is written for 0.
   */
  withdraw(shareId: string, ids: readonly string[]): Promise<number>
}

/**
 * The file's version. 2 since KV-304 (review of #305): each entry keeps its seal and what
 * the relay was given. A version 1 file, from before anything was sent, is read with none.
 */
const FILE_VERSION = 2

const isIds = (value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.every((id) => typeof id === 'string' && id !== '') &&
  new Set(value).size === value.length

const isTime = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

const contentsOf = (viewer: string, entry: Entry): EnvelopeContents => ({
  viewer,
  stream: entry.stream,
  previous: entry.previous,
  record: entry.record,
})

/**
 * `value` as a stream, or null unless it is one: every field checked, and the entries a
 * chain — each the number after the one before, each naming the last one's link, ending at
 * the stream's own link and number. A stream that is not one is not sent from: a viewer's
 * app refuses a broken chain, and the outbox cannot mend one.
 */
function streamIn(value: unknown, version: 1 | 2): Stream | null {
  if (!isObject(value)) return null
  const { shareId, viewer, next, link, acknowledged, given, skipped, entries } = value
  if (typeof shareId !== 'string' || shareId === '' || shareId.trim() !== shareId) return null
  if (!isKey(viewer) || !isStream(next) || !isLink(link)) return null
  if (typeof acknowledged !== 'number' || !Number.isInteger(acknowledged)) return null
  if (acknowledged < 0 || acknowledged >= next || !Array.isArray(entries)) return null
  if (!isIds(given) || !isIds(skipped) || given.some((id) => skipped.includes(id))) return null
  if (next === 1 && link !== FIRST_LINK) return null
  // Every number given is acknowledged or kept, and each was one check-in given: an id
  // more, and that check-in would never be given (review of #303).
  if (entries.length !== next - 1 - acknowledged || given.length !== next - 1) return null
  const kept: Kept[] = []
  let before: string | null = null
  for (const [i, item] of entries.entries()) {
    if (!isObject(item)) return null
    const { sealed, offered, offeredAt, postedAt } =
      version === 1 ? { sealed: null, offered: false, offeredAt: null, postedAt: null } : item
    if (sealed !== null && !(isSealed(sealed) && sealed.length <= MAX_SEALED_CHARS)) return null
    if (typeof offered !== 'boolean') return null
    if (offeredAt !== null && !(sealed !== null && offered && isTime(offeredAt))) return null
    if (postedAt !== null && !(offeredAt !== null && isTime(postedAt))) return null
    const entry = { stream: item.stream, previous: item.previous, record: item.record }
    if (entry.stream !== acknowledged + 1 + i) return null
    const contents = contentsOf(viewer, entry as Entry)
    if (envelopeProblem(contents) !== null) return null
    if (before !== null && entry.previous !== before) return null
    before = linkOf(contents)
    kept.push({ ...(entry as Entry), sealed, offered, offeredAt, postedAt })
  }
  if (before !== null && before !== link) return null
  return { shareId, viewer, next, link, acknowledged, given: [...given], skipped: [...skipped], entries: kept }
}

/** The streams in what the file's seal opened to, or null when it is not an outbox. */
function streamsIn(opened: string, version: 1 | 2): Stream[] | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(opened)
  } catch {
    return null
  }
  if (!isObject(parsed) || !Array.isArray(parsed.streams)) return null
  const streams: Stream[] = []
  for (const item of parsed.streams) {
    const stream = streamIn(item, version)
    if (stream === null) return null
    streams.push(stream)
  }
  // One stream for each viewer, and one viewer for each stream.
  const ids = new Set(streams.map((s) => s.shareId))
  const keys = new Set(streams.map((s) => s.viewer))
  return ids.size === streams.length && keys.size === streams.length ? streams : null
}

const copyOf = (s: Stream): Stream => ({
  ...s,
  given: [...s.given],
  skipped: [...s.skipped],
  entries: s.entries.map((e) => ({ ...e })),
})

/** Why the outbox cannot be changed, by status. */
function refusal(status: Exclude<OutboxStatus, 'ready'>): string {
  switch (status) {
    case 'not-yet':
      return "The operating system's key is not saved yet, so the outbox is not kept."
    case 'no-key-store':
      return 'This computer keeps no key for the app, so it keeps no outbox.'
    case 'locked':
      return 'The outbox could not be read just now.'
    case 'unread':
      return 'The outbox has not been read yet.'
    case 'unreadable':
      return 'The outbox will not open here. It is kept as it is, and nothing is written over it.'
  }
}

const NOT_SEALED = 'The key store could not be reached, so the outbox was not changed.'
const NOT_KEYED =
  "This computer's key store sealed the outbox under a fixed key, not this computer's own, " +
  'so it was not changed.'

export function createOutboxStore(path: string, cipher: TrustCipher): OutboxStore {
  let found: 'unread' | 'nothing' | 'locked' | 'unreadable' | Stream[] = 'unread'
  let reading: Promise<OutboxStatus> | null = null
  const exclusive = oneAtATime()

  const status = (): OutboxStatus => {
    if (found === 'unread' || found === 'locked' || found === 'unreadable') return found
    if (found !== 'nothing') return 'ready'
    if (!cipher.holdsKey) return 'no-key-store'
    return cipher.encrypts ? 'ready' : 'not-yet'
  }

  /** What the file at `path` holds, as `found` keeps it. Never throws. */
  const read = async (): Promise<typeof found> => {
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
    if (!isObject(file) || (file.version !== 1 && file.version !== FILE_VERSION) || typeof file.sealed !== 'string') {
      return 'unreadable'
    }
    const version = file.version
    // In the list's order, for the list's reasons (`device-viewers.ts`).
    if (!cipher.keyed(file.sealed)) return 'unreadable'
    if (!cipher.available()) return 'locked'
    if (!cipher.holdsKey) return 'unreadable'
    let opened: string
    try {
      opened = cipher.open(file.sealed)
    } catch {
      return cipher.lockedLooksLikeForeign ? 'locked' : 'unreadable'
    }
    return streamsIn(opened, version) ?? 'unreadable'
  }

  const load = (): Promise<OutboxStatus> => {
    if (reading !== null) return reading
    if (found !== 'unread' && found !== 'locked') return Promise.resolve(status())
    reading = read().then((what) => {
      found = what
      reading = null
      return status()
    })
    return reading
  }

  const held = (): Stream[] | null =>
    typeof found === 'object' ? found : found === 'nothing' ? [] : null

  const changeable = async (): Promise<Stream[]> => {
    await load()
    const standing = status()
    if (standing !== 'ready') throw new Error(refusal(standing))
    return held() ?? []
  }

  /** `after` sealed and written whole, then held: on any failure, nothing held changes. */
  const write = async (after: Stream[]): Promise<void> => {
    if (!cipher.available()) throw new Error(NOT_SEALED)
    let sealed: string
    try {
      sealed = cipher.seal(JSON.stringify({ streams: after }))
    } catch {
      throw new Error(NOT_SEALED)
    }
    if (!cipher.keyed(sealed)) throw new Error(NOT_KEYED)
    const text = JSON.stringify({ version: FILE_VERSION, sealed })
    try {
      await mkdir(dirname(path), { recursive: true })
      await replaceFile(path, text, OWN_USER_ONLY)
    } catch (err) {
      // Read again before anything else is decided, as the list is.
      found = 'unread'
      void load()
      throw err
    }
    found = after
  }

  return {
    load,
    status,
    streams: () => held()?.map(copyOf) ?? null,

    give: (viewer, items) =>
      exclusive(async () => {
        const before = await changeable()
        if (!isKey(viewer.key)) throw new Error("That is not a viewer's key.")
        const at = before.findIndex((s) => s.shareId === viewer.shareId)
        const was = before[at]
        // Another stream under these keys, or this one under others: the list and the outbox
        // disagree, and nothing is linked to a key it was not meant for.
        if (before.some((s, i) => i !== at && s.viewer === viewer.key)) {
          throw new Error('Another stream is kept for that viewer.')
        }
        if (was !== undefined && was.viewer !== viewer.key) {
          throw new Error('That stream is kept for other keys than this viewer’s.')
        }
        const stream: Stream =
          was === undefined
            ? {
                shareId: viewer.shareId,
                viewer: viewer.key,
                next: 1,
                link: FIRST_LINK,
                acknowledged: 0,
                given: [],
                skipped: [],
                entries: [],
              }
            : copyOf(was)
        const seen = new Set([...stream.given, ...stream.skipped])
        let count = 0
        const skipped: string[] = []
        for (const { id, message } of items) {
          if (typeof id !== 'string' || id === '' || typeof message !== 'string') {
            throw new Error('That is not a check-in to give.')
          }
          if (seen.has(id)) continue
          seen.add(id)
          const entry: Kept = {
            stream: stream.next,
            previous: stream.link,
            record: message,
            sealed: null,
            offered: false,
            offeredAt: null,
            postedAt: null,
          }
          const contents = contentsOf(stream.viewer, entry)
          // Checked before it is numbered, not when it is sealed: an entry that could never
          // be sent would hold back every one after it in the stream. So it is left out, and
          // kept as left out so it is not tried again, and the rest go on (review of #303).
          if (!fitsSealed(Buffer.byteLength(envelopeBytes(contents), 'utf8'))) {
            stream.skipped.push(id)
            skipped.push(id)
            continue
          }
          stream.entries.push(entry)
          stream.given.push(id)
          stream.link = linkOf(contents)
          stream.next += 1
          count += 1
        }
        if (count === 0 && skipped.length === 0) return { given: 0, skipped }
        await write(was === undefined ? [...before, stream] : before.map((s, i) => (i === at ? stream : s)))
        return { given: count, skipped }
      }),

    acknowledged: (shareId, through) =>
      exclusive(async () => {
        const before = await changeable()
        const at = before.findIndex((s) => s.shareId === shareId)
        const was = before[at]
        if (was === undefined) return
        if (!isStream(through)) throw new Error('That is not a stream number.')
        if (through >= was.next) throw new Error('That viewer cannot have acknowledged what was not given.')
        if (through <= was.acknowledged) return
        const made: Stream = {
          ...copyOf(was),
          acknowledged: through,
          entries: was.entries.filter((e) => e.stream > through).map((e) => ({ ...e })),
        }
        await write(before.map((s, i) => (i === at ? made : s)))
      }),

    keepOnly: (shareIds) =>
      exclusive(async () => {
        const before = await changeable()
        const keep = new Set(shareIds)
        const after = before.filter((s) => keep.has(s.shareId))
        if (after.length === before.length) return
        await write(after)
      }),

    keepSealed: (shareId, made) =>
      exclusive(async () => {
        const before = await changeable()
        const at = before.findIndex((s) => s.shareId === shareId)
        const was = before[at]
        if (was === undefined) return
        for (const m of made) {
          if (!isStream(m.stream) || !isSealed(m.sealed) || m.sealed.length > MAX_SEALED_CHARS) {
            throw new Error('That is not a sealed entry.')
          }
        }
        const stream = copyOf(was)
        let changed = false
        for (const m of made) {
          const entry = stream.entries.find((e) => e.stream === m.stream)
          if (entry === undefined || entry.previous !== m.previous || entry.record !== m.record) continue
          if (entry.sealed !== null && m.renewed !== true) continue
          entry.sealed = m.sealed
          entry.offeredAt = null
          entry.postedAt = null
          changed = true
        }
        if (changed) await write(before.map((s, i) => (i === at ? stream : s)))
      }),

    offering: (shareId, streams, when) =>
      exclusive(async () => {
        const before = await changeable()
        const at = before.findIndex((s) => s.shareId === shareId)
        const was = before[at]
        if (was === undefined) return
        if (!isTime(when)) throw new Error('That is not a time.')
        const took = new Set(streams)
        const stream = copyOf(was)
        let changed = false
        for (const entry of stream.entries) {
          if (!took.has(entry.stream) || entry.sealed === null) continue
          if (entry.offered && entry.offeredAt !== null) continue
          entry.offered = true
          entry.offeredAt ??= when
          changed = true
        }
        if (changed) await write(before.map((s, i) => (i === at ? stream : s)))
      }),

    posted: (shareId, streams, when) =>
      exclusive(async () => {
        const before = await changeable()
        const at = before.findIndex((s) => s.shareId === shareId)
        const was = before[at]
        if (was === undefined) return
        if (!isTime(when)) throw new Error('That is not a time.')
        const took = new Set(streams)
        const stream = copyOf(was)
        let changed = false
        for (const entry of stream.entries) {
          // A repost the relay only held does not start its time again, so neither does this
          // (review of #305).
          if (!took.has(entry.stream) || entry.offeredAt === null || entry.postedAt !== null) continue
          entry.postedAt = when
          changed = true
        }
        if (changed) await write(before.map((s, i) => (i === at ? stream : s)))
      }),

    withdraw: (shareId, ids) =>
      exclusive(async () => {
        const before = await changeable()
        const at = before.findIndex((s) => s.shareId === shareId)
        const was = before[at]
        if (was === undefined) return 0
        const gone = new Set(ids)
        const stream = copyOf(was)
        // From `from` on, nothing was ever offered to the relay: those entries are this
        // computer's alone, and only they are changed (review of #305).
        let from = stream.entries.length
        while (from > 0 && !stream.entries[from - 1]!.offered) from -= 1
        const fixed = stream.entries.slice(0, from)
        const rest = stream.entries.slice(from)
        const idOf = (e: Kept): string => stream.given[e.stream - 1] ?? ''
        const stays = rest.filter((e) => !gone.has(idOf(e)))
        const count = rest.length - stays.length
        if (count === 0) return 0
        // Numbered again from the first taken into account, as if the gone had never been
        // given; each linked from the one before it and sealed when next posted.
        const start = rest[0]!.stream
        let link = rest[0]!.previous
        const given = stream.given.slice(0, start - 1)
        const renumbered: Kept[] = []
        for (const e of stays) {
          const entry: Kept = {
            stream: start + renumbered.length,
            previous: link,
            record: e.record,
            sealed: null,
            offered: false,
            offeredAt: null,
            postedAt: null,
          }
          given.push(idOf(e))
          link = linkOf(contentsOf(stream.viewer, entry))
          renumbered.push(entry)
        }
        stream.entries = [...fixed, ...renumbered]
        stream.given = given
        stream.next = start + renumbered.length
        stream.link = link
        await write(before.map((s, i) => (i === at ? stream : s)))
        return count
      }),
  }
}
