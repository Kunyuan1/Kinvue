import { checkFormat } from '../session/format'
import { checkShared, type SharedRecord } from '../share'

/**
 * What an envelope's record holds (KV-302): one message, as JSON text. `envelope.ts` left
 * the record opaque; this is what goes in it, written once, because two apps build or read
 * it with their own code: the check-in device writes it (#41), the caregiver client reads
 * it (#42).
 *
 * **Two kinds: a check-in**, holding exactly what `toShared` returned for that viewer, and
 * nothing about it besides; **and a deletion** (KV-325), which names a check-in sent before
 * it. A deletion says that and no more: not when it was made, nor why, which are not the
 * viewer's to know (KV-31). Being in the stream, it is signed by the check-in device like
 * everything else there, so nobody who carries it can make a phone delete anything.
 *
 * **A message the reader cannot use is held aside, never fatal.** The stream is a chain,
 * so the envelope around it has already been checked and linked; refusing the stream for
 * one record it cannot read would cost the caregiver every check-in after it. The client
 * keeps going, and shows what it held aside, as KV-181 does for a record `checkShared`
 * refuses.
 */

/*
 * **A stream's order is the order check-ins were given, not the order they were taken**
 * (review of #303). Each takes the next number when the outbox gives it, so a check-in
 * restored after newer ones were sent — captured on the 15th, given after the 20th —
 * comes later in the stream than they do. A client orders what it shows by each record's
 * `capturedAt`, as the check-in device's own screens do, never by stream number.
 */

/**
 * A message's text is this many bytes long, or the next multiple of it (review of #326). A
 * sealed box is as long as what it holds, so the relay, which cannot open one, could have told
 * a deletion of sixty bytes from a check-in of a thousand by its size. A check-in with every
 * rule fired is about two thousand, so only a long pain note takes one past the first step.
 */
export const PADDED_TO = 4096

/**
 * `message` as text, padded after it with spaces, which JSON ignores. **Every kind is written
 * here**, so one added later cannot be told by its size either. What this does not hide is
 * when a message was sent (T4).
 */
function written(message: { kind: string; [field: string]: unknown }): string {
  const text = JSON.stringify(message)
  const over = new TextEncoder().encode(text).length % PADDED_TO
  return over === 0 ? text : text + ' '.repeat(PADDED_TO - over)
}

/** A check-in, as it left for this viewer. */
export const CHECK_IN = 'check-in'

/** A check-in's message, as `readMessage` gives it back. */
export interface CheckInMessage {
  kind: typeof CHECK_IN
  record: SharedRecord
}

/**
 * A check-in's message text. Takes what `toShared` returned, and only that type, so the
 * device cannot put a record in a stream without it having been through the share tables
 * first. The kind comes first, so it is read before anything the record holds.
 */
export const checkInMessage = (record: SharedRecord): string => written({ kind: CHECK_IN, record })

/** A check-in the person deleted, to be deleted wherever it was sent (KV-325). */
export const DELETION = 'deletion'

/** A deletion's message, as `readMessage` gives it back: the id of the check-in to delete. */
export interface DeletionMessage {
  kind: typeof DELETION
  id: string
}

/** The message that says the check-in `id` was deleted. */
export const deletionMessage = (id: string): string => written({ kind: DELETION, id })

/** Why a message was held aside: in words, for the client to show. */
export interface HeldAside {
  heldAside: string
  /** Whether a newer version of the app may read it, which is what a caregiver can act on. */
  newer: boolean
}

const aside = (heldAside: string, newer = false): HeldAside => ({ heldAside, newer })

/**
 * A message's text as the viewer's device reads it: a check-in whose record `checkShared`
 * accepts, a deletion, or why it was held aside. Never throws.
 */
export function readMessage(text: string): CheckInMessage | DeletionMessage | HeldAside {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return aside('it is not a message')
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return aside('it is not a message')
  }
  const { kind, record, id } = parsed as Record<string, unknown>
  if (typeof kind !== 'string') return aside('it does not say what kind of message it is')
  if (kind === DELETION) {
    return typeof id === 'string' && id !== ''
      ? { kind: DELETION, id }
      : aside('it does not say which check-in was deleted')
  }
  // Said as JSON, so a kind holding a line break or quotes cannot pass as other words.
  if (kind !== CHECK_IN) {
    return aside(`it is a kind this app does not read (${JSON.stringify(kind)})`, true)
  }
  const why = checkShared(record)
  if (why !== null) {
    const newer =
      typeof record === 'object' && record !== null && checkFormat(record) === 'newer'
    return aside(`its check-in was not readable: ${why}`, newer)
  }
  return { kind: CHECK_IN, record: record as SharedRecord }
}

/**
 * The id of the check-in a message's text holds, or null when it holds none. Asked of the
 * text and not of `readMessage`, because a check-in this app cannot read is still a copy of
 * one: it goes when it is deleted, as one that can be shown does (T12).
 */
export function checkInIdIn(text: string): string | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  const { record } = (parsed ?? {}) as Record<string, unknown>
  const id = (record as { id?: unknown } | null | undefined)?.id
  return typeof id === 'string' && id !== '' ? id : null
}
