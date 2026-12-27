/**
 * Sharing's calls, one at a time (review of #312). Two things past `oneAtATime`, both
 * because the page can make these calls without end (#36's T8), and each can now wait its
 * turn at the relay (`ask-limit.ts`):
 *
 * - **Only so many wait.** Past `maxWaiting` a call is refused, not queued, so a page
 *   cannot build a backlog that the person's own next step then waits behind.
 * - **Some go next**, before any call waiting and after only the one running. Removing a
 *   viewer does: it is immediate (#31), and what T1 rests on. Not counted against the limit,
 *   so it is never refused for a backlog either.
 */
export interface CallQueue {
  /** Runs `work` after every call before it; rejects if too many wait already. */
  add<T>(work: () => Promise<T>): Promise<T>
  /** Runs `work` next, after others that go next. */
  next<T>(work: () => Promise<T>): Promise<T>
}

/** Said to a page that queued too many: the screen says it as not reached, and nothing changed. */
export const TOO_MANY_WAITING = 'Sharing is still working through earlier requests. Try again shortly.'

export function createCallQueue(maxWaiting: number): CallQueue {
  const first: (() => Promise<void>)[] = []
  const rest: (() => Promise<void>)[] = []
  let running = false

  const run = async (): Promise<void> => {
    if (running) return
    running = true
    for (let job = first.shift() ?? rest.shift(); job !== undefined; job = first.shift() ?? rest.shift()) {
      await job()
    }
    running = false
  }

  const into = <T>(lane: (() => Promise<void>)[], work: () => Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      // Settles the caller's promise and never rejects itself, so one failure stops nothing.
      lane.push(async () => {
        try {
          resolve(await work())
        } catch (err) {
          reject(err instanceof Error ? err : new Error(String(err)))
        }
      })
      void run()
    })

  return {
    add: (work) =>
      rest.length >= maxWaiting ? Promise.reject(new Error(TOO_MANY_WAITING)) : into(rest, work),
    next: (work) => into(first, work),
  }
}
