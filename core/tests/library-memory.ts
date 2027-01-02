/**
 * Watches libsodium's own memory (KV-391), which it copies every key and text through, for
 * what is left there. Both apps' tests use it, each on the build its app ships. Handed the
 * library rather than importing it: nothing under `core/` loads one.
 *
 * A search once everything is done is not enough (review of #392). The allocator writes over
 * the first bytes of what it is given back and hands it out again, so a library that wiped
 * nothing could still show no whole key. So each piece of memory is read **as it is freed**,
 * before the allocator has it, and the whole of it is searched at the end for what never was.
 */

interface Library {
  HEAPU8: Uint8Array
  _malloc(size: number): number
  _free(at: number): void
}

/** What the allocator may have written over at the front of a copy: two pointers, or four. */
const BOOKKEEPING = 16
const SHORTEST = 32

export interface Watch {
  /**
   * Of `secrets`, those `left` in the library's memory, and those `unseen`: never there while
   * it worked, so that finding none of them left says nothing.
   */
  found(secrets: Record<string, Uint8Array>): { left: string[]; unseen: string[] }
  stop(): void
}

export function watchLibrary(sodium: unknown): Watch {
  const lib = (sodium as { libsodium: Library & Record<string, unknown> }).libsodium
  const before = { ...lib }
  const held = new Map<number, number>()
  const worked: Buffer[] = []
  const unwiped: Buffer[] = []
  const copy = (at: number, size: number): Buffer => Buffer.from(lib.HEAPU8.slice(at, at + size))

  for (const [name, call] of Object.entries(before)) {
    if (!name.startsWith('_') || typeof call !== 'function') continue
    lib[name] = (...args: unknown[]): unknown => {
      const result: unknown = call(...args)
      for (const [at, size] of held) worked.push(copy(at, size))
      return result
    }
  }
  lib._malloc = (size) => {
    const at = before._malloc(size)
    held.set(at, size)
    return at
  }
  lib._free = (at) => {
    const freed = copy(at, held.get(at) ?? 0)
    if (freed.some((byte) => byte !== 0)) unwiped.push(freed)
    held.delete(at)
    before._free(at)
  }

  return {
    found(secrets) {
      const memory = Buffer.from(lib.HEAPU8)
      const left: string[] = []
      const unseen: string[] = []
      for (const [name, bytes] of Object.entries(secrets)) {
        const secret = Buffer.from(bytes)
        if (secret.length < SHORTEST) throw new Error(`${name}: too short to search for`)
        const rest = secret.subarray(BOOKKEEPING)
        if (memory.includes(rest) || unwiped.some((freed) => freed.includes(rest))) left.push(name)
        if (!worked.some((during) => during.includes(secret))) unseen.push(name)
      }
      return { left, unseen }
    },
    stop() {
      Object.assign(lib, before)
    },
  }
}
