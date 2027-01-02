import { describe, expect, it } from 'vitest'
import pkg from '../package.json'
import { SENTINEL, wireOf, wrongIn } from '../scripts/fuses'

/**
 * The reading of the packaged app's fuses (review of #379). The binary itself is not here to
 * read: `npm run dist` builds it, and ends with this check.
 */

const GOOD = '010011001'
const binary = (wire: string, { version = 1, length = wire.length, before = 'MZ…' } = {}): Buffer =>
  Buffer.concat([Buffer.from(before + SENTINEL), Buffer.from([version, length]), Buffer.from(wire, 'latin1')])

describe('the packaged app’s fuses (checklist item 19)', () => {
  it('is checked by every build of the installer, after it is built', () => {
    expect(pkg.scripts.dist).toMatch(/&& electron-builder [^&]*&& node [^&]*scripts\/fuses\.ts$/)
  })

  it('reads them from where Electron puts them', () => {
    expect(wireOf(Buffer.concat([binary(GOOD), Buffer.from('1111')]))).toBe(GOOD)
  })

  it.each([
    ['none', Buffer.from('MZ, and no fuses'), /No fuses were found/],
    ['two sets', Buffer.concat([binary(GOOD), binary(GOOD)]), /more than one/],
    ['another version', binary(GOOD, { version: 2 }), /version 2/],
    ['a set cut short', binary('0100', { length: 9 }), /cut short/],
    ['an empty set', binary(''), /cut short/],
  ])('will not pass a binary with %s', (_what, bytes, says) => {
    expect(() => wireOf(bytes)).toThrow(says)
  })

  it('finds nothing wrong with the fuses the configuration asks for', () => {
    expect(wrongIn(GOOD)).toEqual([])
  })

  // Electron's order, written out again here: a script that had two of them the wrong way
  // round would name the wrong one, and could pass what it should fail.
  it.each([
    ['runAsNode', 'on', 'off'],
    ['enableCookieEncryption', 'off', 'on'],
    ['enableNodeOptionsEnvironmentVariable', 'on', 'off'],
    ['enableNodeCliInspectArguments', 'on', 'off'],
    ['enableEmbeddedAsarIntegrityValidation', 'off', 'on'],
    ['onlyLoadAppFromAsar', 'off', 'on'],
    ['loadBrowserProcessSpecificV8Snapshot', 'on', 'off'],
    ['grantFileProtocolExtraPrivileges', 'on', 'off'],
    ['wasmTrapHandlers', 'off', 'on'],
  ].map((row, i) => [i, ...row] as const))('number %i is %s, and is named when it is %s', (i, name, is, wanted) => {
    const flipped = GOOD.slice(0, i) + (is === 'on' ? '1' : '0') + GOOD.slice(i + 1)
    expect(wrongIn(flipped)).toEqual([`${name}: ${is}, and should be ${wanted}`])
  })

  it('fails what Electron ships before anything is flipped', () => {
    expect(wrongIn('101100011')).toHaveLength(7)
  })

  it('fails a fuse it does not know, one Electron removed, and one that is not there', () => {
    expect(wrongIn(`${GOOD}1`)).toEqual([expect.stringMatching(/^number 9: a fuse this does not know/)])
    expect(wrongIn(`r${GOOD.slice(1)}`)).toEqual(['runAsNode: Electron has removed it'])
    expect(wrongIn(GOOD.slice(0, 8))).toEqual(['wasmTrapHandlers: this Electron does not have it'])
  })
})
