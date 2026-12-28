import { isKey } from './protocol'

/**
 * That a viewer's sharing has ended, as the check-in device signs it (KV-317): what a
 * viewer's phone checks before it deletes what it holds.
 *
 * The relay carries the ending, and is not taken at its word for it (T13): whoever runs it
 * could say it of anyone. So the check-in device, where a removal starts, signs this text
 * with the key it signs envelopes with, and the relay hands the signature on.
 *
 * **It says whose, and nothing else.** No time and no reason, because a removed viewer is
 * told neither (KV-31). It needs no share or date to be good for one share only: a phone
 * makes a new key for every pairing, so an ending signed for one never fits the next.
 */

/**
 * The first line of what an ending signs. The device's key also signs envelopes (`ENVELOPE`)
 * and requests (`PROTOCOL`), so each starts differently and none passes as another.
 */
export const ENDING = 'kinvue-ending/1'

/** The text an ending is signed over, as UTF-8. Throws on what is not a viewer's key. */
export function endingBytes(viewer: string): string {
  if (!isKey(viewer)) throw new Error('ending: not a key')
  return [ENDING, viewer].join('\n')
}
