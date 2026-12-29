import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  CARD,
  CARD_CHECK,
  CARD_ENDING,
  CARD_RANDOM_CHARS,
  CARD_SEED,
  CARD_USE,
  CARD_VOID,
  CARD_WAIT_MS,
  cardBytes,
  cardCheckInput,
  cardCheckOf,
  cardEndingBytes,
  cardEndsAt,
  cardRandom,
  cardSeedInput,
  cardUseBytes,
  cardVoidBytes,
  checkCardStanding,
  checkSetCard,
  checkUseCard,
  isCardProof,
  isVoidCard,
  MAX_CARD_BODY_BYTES,
  MAX_VIEWERS,
  readCard,
  showCard,
  type UseCard,
} from '@kinvue/core/sync/card'
import { ENDING } from '@kinvue/core/sync/ending'
import { ENVELOPE } from '@kinvue/core/sync/envelope'
import { CODE, COMMIT } from '@kinvue/core/sync/pairing'
import { PROTOCOL } from '@kinvue/core/sync/protocol'
import { CARD_USED, DEVICE, VIEWER } from '@kinvue/core/sync/vectors'

/** A recovery card's code and the texts it signs (KV-332), against the vector. */

const sha256 = (text: string): Buffer => createHash('sha256').update(text, 'utf8').digest()
const { random, check, shown, proof } = CARD_USED

describe('a card’s code', () => {
  it('is the vector’s, from its random bytes to what is printed and the key’s seed', () => {
    const bytes = Uint8Array.from({ length: CARD_RANDOM_CHARS }, (_, i) => i + 32 * (i % 8))
    expect(cardRandom(bytes)).toBe(random)
    expect(cardCheckOf(sha256(cardCheckInput(random)))).toBe(check)
    expect(showCard(random, check)).toBe(shown)
    expect(sha256(cardSeedInput(random)).toString('hex')).toBe(CARD_USED.seed)
  })

  it('is made of as many random bytes as it has characters, and no other number', () => {
    expect(() => cardRandom(new Uint8Array(CARD_RANDOM_CHARS - 1))).toThrow('random bytes')
  })

  it.each([
    ['as printed', shown],
    ['without its dashes', shown.replaceAll('-', '')],
    ['in small letters, with spaces', ` ${shown.toLowerCase().replaceAll('-', ' ')} `],
    ['with a word processor’s dashes', shown.replaceAll('-', '–')],
    ['with O for 0, and I or l for 1', shown.replaceAll('0', 'O').replace('1', 'l')],
  ])('is read %s', (_, typed) => {
    expect(readCard(typed)).toEqual({ random, check })
  })

  it.each([
    ['empty', ''],
    ['a character short', shown.slice(0, -1)],
    ['a character long', `${shown}0`],
    ['with a letter the alphabet has none of', shown.replace('A', 'U')],
  ])('is not one %s', (_, typed) => {
    expect(readCard(typed)).toBeNull()
  })
})

describe('what is signed for a card', () => {
  it('is the vector’s lines: the check-in device’s over its key, the card’s over a viewer and a time', () => {
    expect(cardBytes(proof.card)).toBe(CARD_USED.vouchLines.join('\n'))
    expect(cardEndingBytes(VIEWER.key, proof.at)).toBe(CARD_USED.endingLines.join('\n'))
    expect(cardUseBytes(proof.at)).toBe(CARD_USED.useLines.join('\n'))
    expect(() => cardUseBytes(1.5)).toThrow('not a time')
    // Review of #343: past the last date there is, a page that says it throws.
    const last = 8.64e15 - CARD_WAIT_MS
    expect(new Date(cardEndsAt(last)).toISOString()).toMatch(/^\+275760/)
    expect(() => cardUseBytes(last)).not.toThrow()
    expect(() => cardUseBytes(last + 1)).toThrow('not a time')
    expect(cardVoidBytes(proof.card)).toBe(CARD_USED.voidLines.join('\n'))
  })

  it('opens as nothing else that is signed or hashed does', () => {
    const first = [CARD, CARD_ENDING, CARD_USE, CARD_VOID, CARD_SEED, CARD_CHECK, ENDING, ENVELOPE, CODE, COMMIT, PROTOCOL]
    expect(new Set(first).size).toBe(first.length)
  })

  it('is nothing for what is not a key, or not a time', () => {
    expect(() => cardBytes('card')).toThrow('not a key')
    expect(() => cardEndingBytes('ann', 0)).toThrow('not a key')
    for (const at of [-1, 0.5, NaN, Infinity]) {
      expect(() => cardEndingBytes(VIEWER.key, at)).toThrow('not a time')
    }
  })

  it('ends every share 72 hours after it was used', () => {
    expect(CARD_WAIT_MS).toBe(72 * 60 * 60 * 1000)
    expect(cardEndsAt(proof.at)).toBe(proof.at + CARD_WAIT_MS)
  })
})

describe('what is taken for a card’s', () => {
  it('is a proof with a key, a time and two signatures, all of them', () => {
    expect(isCardProof(proof)).toBe(true)
    for (const field of Object.keys(proof)) {
      expect(isCardProof({ ...proof, [field]: undefined })).toBe(false)
      expect(isCardProof({ ...proof, [field]: 'x' })).toBe(false)
    }
    expect(isCardProof(null)).toBe(false)
  })

  it('is a void card: a key and a signature', () => {
    const { voidCard } = CARD_USED
    expect(isVoidCard(voidCard)).toBe(true)
    for (const other of [null, 'x', { card: voidCard.card }, { ...voidCard, card: 'x' }]) {
      expect(isVoidCard(other)).toBe(false)
    }
    expect(() => cardVoidBytes('card')).toThrow('not a key')
  })

  it('is a card to make: a key, a signature, and the card it replaces or none', () => {
    const body = { card: proof.card, vouch: proof.vouch, replaces: null }
    expect(checkSetCard(body)).toBeNull()
    expect(checkSetCard({ ...body, replaces: CARD_USED.voidCard })).toBeNull()
    expect(checkSetCard({ ...body, replaces: proof.card })).toContain('replaces')
    expect(checkSetCard({ ...body, replaces: 'x' })).toContain('replaces')
    expect(checkSetCard({ card: proof.card, vouch: proof.vouch })).toContain('replaces')
    expect(checkSetCard({ ...body, card: 'x' })).toContain('card')
    expect(checkSetCard({ card: proof.card })).toContain('vouch')
    expect(checkSetCard(null)).toContain('not an object')
  })

  it('is a use: a time, and a signature for each key, or for nobody', () => {
    const signature = CARD_USED.useSignature
    expect(checkUseCard({ at: 1, signature, endings: { [VIEWER.key]: proof.ending } })).toBeNull()
    expect(checkUseCard({ at: 1, endings: {} })).toContain('signature')
    expect(checkUseCard({ at: 1, signature, endings: {} })).toBeNull()
    expect(checkUseCard({ at: 1.5, signature, endings: {} })).toContain('time')
    expect(checkUseCard({ at: 1, signature })).toContain('endings')
    expect(checkUseCard({ at: 1, signature, endings: { ann: proof.ending } })).toContain('key')
    expect(checkUseCard({ at: 1, signature, endings: { [VIEWER.key]: 'x' } })).toContain('signature')
    expect(checkUseCard('use')).toContain('not an object')
  })

  it('fits in what the relay reads, with as many viewers as it lets in', () => {
    const endings = Object.fromEntries(
      Array.from({ length: MAX_VIEWERS }, (_, i) => [String(i).padStart(3, '0') + proof.card.slice(3), proof.ending]),
    )
    const signature = CARD_USED.useSignature
    const body: UseCard = { at: 8.64e15 - CARD_WAIT_MS, signature, endings }
    expect(checkUseCard(body)).toBeNull()
    expect(JSON.stringify(body).length).toBeLessThanOrEqual(MAX_CARD_BODY_BYTES)
  })

  it('is a standing: who has access, and a use only of a card, ending when one does', () => {
    const viewer = { viewer: VIEWER.key, enrolledAt: 1, fetchedAt: null }
    const standing = { card: proof.card, use: { at: 5, endsAt: 5 + CARD_WAIT_MS, signature: null }, viewers: [viewer] }
    expect(checkCardStanding(standing)).toBeNull()
    expect(checkCardStanding({ card: null, use: null, viewers: [] })).toBeNull()
    expect(checkCardStanding({ ...standing, card: null })).toContain('no card')
    expect(checkCardStanding({ ...standing, card: 'x' })).toContain('key')
    expect(checkCardStanding({ ...standing, use: { ...standing.use, endsAt: 6 } })).toContain('when it ends')
    const signed = { ...standing.use, signature: CARD_USED.useSignature }
    expect(checkCardStanding({ ...standing, use: signed })).toBeNull()
    expect(checkCardStanding({ ...standing, use: { ...signed, signature: 'x' } })).toContain('not signed')
    expect(checkCardStanding({ ...standing, use: undefined })).toContain('use')
    expect(checkCardStanding({ ...standing, viewers: null })).toContain('list')
    for (const wrong of [{ viewer: 'ann' }, { enrolledAt: 'then' }, { fetchedAt: undefined }]) {
      expect(checkCardStanding({ ...standing, viewers: [{ ...viewer, ...wrong }] })).toContain('viewers')
    }
    expect(checkCardStanding([DEVICE.key])).toContain('card')
  })
})
