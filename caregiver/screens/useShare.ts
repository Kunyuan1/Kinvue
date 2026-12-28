import { useCallback, useEffect, useRef, useState } from 'react'
import type { CaregiverClient, ShareListed, ShareShown } from '../phone'
import type { Received } from '../receive'
import { storageWords } from './words'

/**
 * How often a shown share asks the relay for more. The check-in computer sends within
 * moments of a check-in, so this is how late one can be seen by someone watching. Asking
 * hands nothing over when nothing is new, so it leaves no time in the person's list of when
 * this phone fetched (KV-311).
 */
export const ASK_EVERY_MS = 5 * 60 * 1000

/** One share while it is on the screen: what is held, and what asking for more came to. */
export interface OnScreen {
  /** Null until it has been read. */
  held: ShareShown | null
  answer: { was: Received; at: number } | null
  /** The phone's own storage failing, in words. */
  failed: string | null
  asking: boolean
  ask: () => Promise<void>
  ended: boolean
}

/**
 * Reads a share, and asks the relay for more for as long as it is drawn: the latest day and
 * the history are the same share asked after in the same way (KV-321).
 */
export function useShare(client: CaregiverClient, share: ShareListed, now: () => number): OnScreen {
  const { id } = share
  const [held, setHeld] = useState<ShareShown | null>(null)
  const [answer, setAnswer] = useState<OnScreen['answer']>(null)
  const [failed, setFailed] = useState<string | null>(null)
  const [asking, setAsking] = useState(false)
  const ended = share.ended || held?.ended === true

  /** The one running, which another ask joins: two would end each other's "Asking…". */
  const running = useRef<Promise<void> | null>(null)
  const askOnce = useCallback(async (): Promise<void> => {
    setAsking(true)
    let problem: string | null = null
    try {
      const was = await client.receive(id)
      setAnswer({ was, at: now() })
    } catch (e) {
      console.error('Could not receive check-ins.', e)
      problem = storageWords(e)
    }
    // Read whatever became of asking: what is held is shown beside what went wrong.
    try {
      setHeld(await client.read(id))
    } catch (e) {
      console.error('Could not read what is held.', e)
      problem = storageWords(e)
    }
    setFailed(problem)
    setAsking(false)
  }, [client, id, now])
  const ask = useCallback((): Promise<void> => {
    running.current ??= askOnce().finally(() => {
      running.current = null
    })
    return running.current
  }, [askOnce])

  // Reading an ended share is what deletes check-ins an app killed as it ended left behind
  // (T12, review of #319), and tries again a removal that failed. Nothing of it is drawn.
  useEffect(() => {
    if (!ended) return
    client.read(id).catch((e: unknown) => console.error('Could not tidy an ended share.', e))
  }, [client, id, ended])

  useEffect(() => {
    if (ended) return
    let gone = false
    void client
      .read(id)
      .then((first) => {
        if (!gone) setHeld((now) => now ?? first)
      })
      // Said by `ask`, which reads it again.
      .catch(() => undefined)
    // Only while it is seen (review of #319): what a hidden app fetched at 3 in the morning
    // the person's list would show as fetched then, with nobody looking.
    const askIfSeen = (): void => {
      if (document.visibilityState === 'visible') void ask()
    }
    askIfSeen()
    const timer = setInterval(askIfSeen, ASK_EVERY_MS)
    // Back from another app: what was drawn may be hours old.
    document.addEventListener('visibilitychange', askIfSeen)
    return () => {
      gone = true
      clearInterval(timer)
      document.removeEventListener('visibilitychange', askIfSeen)
    }
  }, [client, id, ended, ask])

  return { held, answer, failed, asking, ask, ended }
}
