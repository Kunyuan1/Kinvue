import { describe, expect, it } from 'vitest'
import { watchLibrary } from './library-memory'

/** The watch itself (KV-391), on a stand-in for the library that frees in one of three ways. */
function library(clean: (chunk: Uint8Array) => void) {
  const HEAPU8 = new Uint8Array(4096)
  let next = 64
  const libsodium = {
    HEAPU8,
    _malloc: (size: number) => (next += size) - size,
    // What an allocator does: its own bookkeeping, over the first bytes of what it is given.
    _free: (at: number) => void HEAPU8.fill(7, at, at + 8),
    _work: () => 0,
  }
  const use = (bytes: Uint8Array): void => {
    const at = libsodium._malloc(bytes.length)
    HEAPU8.set(bytes, at)
    libsodium._work()
    clean(HEAPU8.subarray(at, at + bytes.length))
    libsodium._free(at)
  }
  return { libsodium, use, reuse: () => void HEAPU8.fill(9) }
}
const secret = Uint8Array.from({ length: 32 }, (_, i) => i + 1)
const wipe = (chunk: Uint8Array): void => void chunk.fill(0)
const leave = (): void => undefined

describe('the watch on a library’s memory (KV-391)', () => {
  it('finds nothing left by one that wipes', () => {
    const lib = library(wipe)
    const watch = watchLibrary(lib)
    lib.use(secret)
    expect(watch.found({ secret })).toEqual({ left: [], unseen: [] })
  })

  it('finds what one left, though the memory was used again since', () => {
    const lib = library(leave)
    const watch = watchLibrary(lib)
    lib.use(secret)
    lib.reuse()
    expect(watch.found({ secret })).toEqual({ left: ['secret'], unseen: [] })
  })

  it('finds what stands there and was never freed', () => {
    const lib = library(wipe)
    const watch = watchLibrary(lib)
    lib.use(secret)
    lib.libsodium.HEAPU8.set(secret, 2048)
    expect(watch.found({ secret }).left).toEqual(['secret'])
  })

  it('says so when a secret never went through the memory it watched', () => {
    expect(watchLibrary(library(wipe)).found({ secret })).toEqual({ left: [], unseen: ['secret'] })
  })

  it('refuses to search for next to nothing', () => {
    const watch = watchLibrary(library(wipe))
    expect(() => watch.found({ empty: new Uint8Array(0) })).toThrow('empty: too short')
  })

  it('puts the library back as it was', () => {
    const { libsodium } = library(wipe)
    const before = { ...libsodium }
    watchLibrary({ libsodium }).stop()
    expect({ ...libsodium }).toEqual(before)
  })
})
