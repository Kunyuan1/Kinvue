import { checkShared, type SharedRecord } from '../share'

/**
 * What an envelope's record holds (KV-302): one message, as JSON text. `envelope.ts` left
 * the record opaque; this is what goes in it, written once, because two apps build or read
 * it with their own code: the check-in device writes it (#41), the caregiver client reads
 * it (#42).
 *
 * **Two kinds.** A check-in, holding exactly what `toShared` returned for that viewer,
 * and nothing about it besides. And a check-in withdrawn before its viewer had it (KV-304):
 * deleted on the check-in device, its place in the stream holds this instead, saying only
 * that something there was withdrawn — not what, nor when — so the entries after it still
 * link (see `outbox.ts`). A kind is always said, so #45's deletions of what a viewer
 * already holds can travel as a kind of their own, and a client from before them holds one
 * aside rather than reading it as a check-in.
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

/** A check-in, as it left for this viewer. */
export const CHECK_IN = 'check-in'

/** A check-in withdrawn from its place before its viewer had it (KV-304). */
export const WITHDRAWN = 'withdrawn'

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
export const checkInMessage = (record: SharedRecord): string =>
  JSON.stringify({ kind: CHECK_IN, record })

/** A withdrawn check-in's message, as `readMessage` gives it back: nothing but its kind. */
export interface WithdrawnMessage {
  kind: typeof WITHDRAWN
}

/**
 * The message that takes a withdrawn check-in's place. The same text for every one, so
 * what it says is that something there was withdrawn, and nothing about what it was.
 */
export const withdrawnMessage = (): string => JSON.stringify({ kind: WITHDRAWN })

/** Why a message was held aside: in words, for the client to show. */
export interface HeldAside {
  heldAside: string
}

/**
 * A message's text as the viewer's device reads it: a check-in whose record `checkShared`
 * accepts, or why it was held aside. Never throws.
 */
export function readMessage(text: string): CheckInMessage | WithdrawnMessage | HeldAside {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { heldAside: 'it is not a message' }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { heldAside: 'it is not a message' }
  }
  const { kind, record } = parsed as Record<string, unknown>
  if (typeof kind !== 'string') return { heldAside: 'it does not say what kind of message it is' }
  // Nothing but its kind: one carrying more is not what the device writes.
  if (kind === WITHDRAWN) {
    return Object.keys(parsed).length === 1
      ? { kind: WITHDRAWN }
      : { heldAside: 'it is a withdrawn check-in that says more than that' }
  }
  // Said as JSON, so a kind holding a line break or quotes cannot pass as other words.
  if (kind !== CHECK_IN) return { heldAside: `it is a kind this app does not read (${JSON.stringify(kind)})` }
  const why = checkShared(record)
  if (why !== null) return { heldAside: `its check-in was not readable: ${why}` }
  return { kind: CHECK_IN, record: record as SharedRecord }
}
