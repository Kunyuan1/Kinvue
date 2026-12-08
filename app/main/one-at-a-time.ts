/**
 * A queue of one: each piece of work given to the function this returns starts once every
 * piece before it has finished, whether or not those succeeded (KV-280, review of #281).
 * For a store whose writes go through one temporary file, so no write renames another's
 * half-written file, and whose checks and writes must not interleave.
 *
 * `core/session/store.ts` keeps its own: core imports nothing from `app/`.
 */
export function oneAtATime(): <T>(work: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve()
  return <T>(work: () => Promise<T>): Promise<T> => {
    const run = tail.then(work, work)
    tail = run.catch(() => undefined)
    return run
  }
}
