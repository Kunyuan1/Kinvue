/**
 * How often the relay may be asked, held in the main process (KV-311, #36's T4). Each
 * request tells the relay when this computer is on, and costs the household's relay the
 * work, so code in the page must not be able to make them without end (T8).
 *
 * A burst goes at once, so nothing a person does here waits; past it, one goes each
 * `everyMs`, and the rest wait their turn rather than being refused, which the screen
 * would have to tell apart from the relay not answering. How many can wait is bounded where
 * the calls are made (`call-queue.ts`), not here: one call can make several requests, so a
 * rate held on calls would not be one on requests. It is asked before a request is signed,
 * so one that waited is not signed with an old time.
 */
export interface AskLimit {
  /** Resolves when one more request may go. */
  turn(): Promise<void>
}

export interface AskRate {
  /** How many may go at once, after a quiet spell. */
  burst: number
  /** How long until one more may, once the burst is spent. */
  everyMs: number
}

/**
 * What the page can have asked. A limit of this size each for a pairing, for removals, and
 * for everything else (`Asker` in `sharing.ts`), so none waits because of another (review
 * of #312): together at most thirty at once, and then three a second.
 */
export const PAGE_ASKS: AskRate = { burst: 10, everyMs: 1000 }

/**
 * What the outbox sends: on its own allowance, so a page asking without end cannot hold up
 * a check-in. Its burst is a pass over several viewers with full mailboxes, at four posts
 * each. Limited because the page can start a pass too, by changing who is sent to.
 */
export const OUTBOX_ASKS: AskRate = { burst: 40, everyMs: 1000 }

export function createAskLimit(
  { burst, everyMs }: AskRate,
  /** A clock that only goes forward: the computer's own can be set back, and would hold a turn. */
  now: () => number = () => performance.now(),
  wait: (ms: number) => Promise<void> = (ms) => new Promise((done) => setTimeout(done, ms)),
): AskLimit {
  /** When the allowance would be whole again if nothing more were asked. */
  let whole = -Infinity
  return {
    turn: async () => {
      const at = now()
      whole = Math.max(whole, at) + everyMs
      const early = whole - at - burst * everyMs
      if (early > 0) await wait(early)
    },
  }
}
