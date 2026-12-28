import { describe, expect, it } from 'vitest'
import { ENDING, endingBytes } from '@kinvue/core/sync/ending'
import { ENVELOPE, readEnvelope } from '@kinvue/core/sync/envelope'
import { requestBytes } from '@kinvue/core/sync/protocol'
import { DEVICE, REQUEST, VIEWER, VIEWER_ENDED } from '@kinvue/core/sync/vectors'

describe('what an ending signs (KV-317)', () => {
  it('joins to exactly the vector’s lines: whose, and no time or reason (KV-31)', () => {
    expect(endingBytes(VIEWER.key)).toBe(VIEWER_ENDED.lines.join('\n'))
  })

  it('starts as nothing else the device signs does, so no signature passes as another', () => {
    const request = requestBytes(REQUEST.request).split('\n')[0]
    expect(new Set([ENDING, ENVELOPE, request]).size).toBe(3)
    expect(typeof readEnvelope(endingBytes(VIEWER.key))).toBe('string')
  })

  it('is one viewer’s alone', () => {
    expect(endingBytes(DEVICE.key)).not.toBe(endingBytes(VIEWER.key))
  })

  it.each(['', 'not a key', `${VIEWER.key}\nx`, `${VIEWER.key.slice(0, -1)}1`])(
    'is not made for %j, which is no key',
    (key) => {
      expect(() => endingBytes(key)).toThrow('not a key')
    },
  )
})
