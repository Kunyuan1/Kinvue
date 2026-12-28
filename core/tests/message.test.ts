import { describe, expect, it } from 'vitest'
import { envelopeBytes, FIRST_LINK, fitsSealed } from '@kinvue/core/sync/envelope'
import {
  CHECK_IN,
  checkInIdIn,
  checkInMessage,
  DELETION,
  deletionMessage,
  readMessage,
} from '@kinvue/core/sync/message'
import { VIEWER as VIEWER_KEYS } from '@kinvue/core/sync/vectors'
import { toShared, type Viewer } from '@kinvue/core/share'
import { MAX_PAIN_NOTE_LENGTH } from '@kinvue/core/session/validate'
import { session } from './helpers'

/**
 * What an envelope's record holds (KV-302): written by the check-in device, read by the
 * caregiver client, so both are pinned here.
 */

const VIEWER: Viewer = { shareId: 'share-7f3a', painNote: true }

const shared = (over: Parameters<typeof session>[0] = {}) =>
  toShared(session({ id: 'r-1', capturedAt: '2026-09-15T09:00:00.000Z', ...over }), VIEWER)!

describe('a check-in message (KV-302)', () => {
  it('holds the check-in as it left, and reads back as itself', () => {
    const record = shared({ answers: { painReported: true, painNote: 'left hip' } })
    const text = checkInMessage(record)
    expect(JSON.parse(text)).toEqual({ kind: CHECK_IN, record })
    expect(readMessage(text)).toEqual({ kind: CHECK_IN, record })
  })

  it('says its kind before anything the record holds', () => {
    expect(checkInMessage(shared())).toMatch(/^\{"kind":"check-in","record":\{/)
  })

  it('fits an envelope the relay takes, with the longest pain note in four-byte characters', () => {
    // The outbox checks each entry against this before keeping it; a real check-in that did
    // not fit would stop its viewer's stream, so the largest one is shown to fit with room.
    const note = '\u{1F600}'.repeat(MAX_PAIN_NOTE_LENGTH / 2)
    expect(note.length).toBe(MAX_PAIN_NOTE_LENGTH)
    const text = checkInMessage(shared({ answers: { painReported: true, painNote: note } }))
    const signed = envelopeBytes({ viewer: VIEWER_KEYS.key, stream: 1, previous: FIRST_LINK, record: text })
    const bytes = new TextEncoder().encode(signed).length
    expect(fitsSealed(bytes)).toBe(true)
    expect(fitsSealed(bytes * 4)).toBe(true)
  })
})

describe('readMessage: what the caregiver client makes of one (KV-302)', () => {
  it('holds aside text that is not a message, never throwing', () => {
    for (const text of ['', 'not json', '[]', 'null', '7', '"check-in"']) {
      expect(readMessage(text)).toEqual({ heldAside: 'it is not a message', newer: false })
    }
  })

  it('holds aside a message that does not say its kind', () => {
    for (const kind of [undefined, 7, null]) {
      expect(readMessage(JSON.stringify({ kind, record: shared() }))).toEqual({
        heldAside: 'it does not say what kind of message it is', newer: false,
      })
    }
  })

  it('holds aside a kind it does not read, naming it as JSON', () => {
    // A later kind reaching a client from before it: held aside, not read as a check-in.
    expect(readMessage(JSON.stringify({ kind: 'removed', id: 'r-1' }))).toEqual({
      heldAside: 'it is a kind this app does not read ("removed")', newer: true,
    })
    expect(readMessage(JSON.stringify({ kind: 'a\nb', record: shared() }))).toEqual({
      heldAside: 'it is a kind this app does not read ("a\\nb")', newer: true,
    })
  })

  it('holds aside a check-in its record check refuses, saying why', () => {
    const { format: _, ...noFormat } = shared()
    expect(readMessage(JSON.stringify({ kind: CHECK_IN, record: noFormat }))).toEqual({
      heldAside: 'its check-in was not readable: format is missing', newer: false,
    })
    const seeded = { ...shared(), seeded: true }
    expect(readMessage(JSON.stringify({ kind: CHECK_IN, record: seeded }))).toEqual({
      heldAside: 'its check-in was not readable: seeded should never have been sent', newer: false,
    })
    // One a later version wrote, which an update can read, is told from one nothing can.
    expect(readMessage(JSON.stringify({ kind: CHECK_IN, record: { ...shared(), format: 99 } }))).toMatchObject({ newer: true })
    expect(readMessage(JSON.stringify({ kind: CHECK_IN }))).toMatchObject({
      heldAside: expect.stringMatching(/^its check-in was not readable: /) as unknown,
    })
  })
})

describe('a deletion (KV-325)', () => {
  it('says which check-in, and not when it was deleted or why', () => {
    expect(JSON.parse(deletionMessage('r-1'))).toEqual({ kind: 'deletion', id: 'r-1' })
    expect(readMessage(deletionMessage('r-1'))).toEqual({ kind: DELETION, id: 'r-1' })
  })

  it('is held aside when it does not say which', () => {
    for (const id of [undefined, '', 7, null]) {
      expect(readMessage(JSON.stringify({ kind: DELETION, id }))).toEqual({
        heldAside: 'it does not say which check-in was deleted', newer: false,
      })
    }
  })

  it('finds the check-in in a message, one this app cannot read included', () => {
    expect(checkInIdIn(checkInMessage(shared()))).toBe('r-1')
    expect(checkInIdIn(JSON.stringify({ kind: CHECK_IN, record: { ...shared(), format: 99 } }))).toBe('r-1')
    expect(checkInIdIn(JSON.stringify({ kind: 'later', record: { id: 'r-1' } }))).toBe('r-1')
    // Not a deletion, which is never deleted itself, nor anything that holds none.
    for (const text of [deletionMessage('r-1'), 'not json', 'null', '7', '{}', '{"record":7}', '{"record":{"id":""}}']) {
      expect(checkInIdIn(text)).toBeNull()
    }
  })
})
