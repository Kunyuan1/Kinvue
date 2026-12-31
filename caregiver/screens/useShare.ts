import { useCallback, useEffect, useSyncExternalStore } from 'react'
import type { CaregiverClient, ShareListed } from '../phone'
import { ASK_EVERY_MS, type ShareState, type ShareStates } from './share-states'

/** The longest a timer runs for: past it, a browser fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1

/**
 * Only while it is seen (review of #319): what a hidden app fetched at 3 in the morning the
 * person's list would show as fetched then, with nobody looking.
 */
const seen = (): boolean => document.visibilityState === 'visible'

/** One share while it is on the screen. */
export interface OnScreen extends ShareState {
  ask: () => Promise<void>
  toldCalledOff: () => Promise<void>
  lookAgain: () => Promise<void>
  ended: boolean
  /** With `ended`: the caregiver stopped following, and nothing says that sharing ended. */
  left: boolean
}

/**
 * A share, asked after for as long as it is drawn: the latest day and the history are the same
 * share asked after in the same way (KV-321).
 */
export function useShare(client: CaregiverClient, states: ShareStates, share: ShareListed): OnScreen {
  const { id } = share
  const state = useSyncExternalStore(states.subscribe, () => states.of(id))
  const ended = share.ended || state.held?.ended === true
  const left = share.left ?? (state.held?.ended === true && state.held.left === true)

  // Reading an ended share is what deletes check-ins an app killed as it ended left behind
  // (T12, review of #319), and tries again a removal that failed. Nothing of it is drawn.
  useEffect(() => {
    if (!ended) return
    client.read(id).catch((e: unknown) => console.error('Could not tidy an ended share.', e))
  }, [client, id, ended])

  useEffect(() => {
    if (ended) return
    states.open(id)
    let timer: ReturnType<typeof setTimeout>
    // Not at once when another screen has just asked: it is due when it would have been.
    const whenDue = (): void => {
      if (seen() && states.dueIn(id) <= 0) void states.ask(id)
      const due = states.dueIn(id)
      timer = setTimeout(whenDue, due > 0 ? Math.ceil(due) : ASK_EVERY_MS)
    }
    whenDue()
    // Back from another app: what was drawn may be hours old.
    const back = (): void => {
      if (seen()) void states.ask(id)
    }
    document.addEventListener('visibilitychange', back)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', back)
    }
  }, [states, id, ended])

  // As a recovery card's countdown runs out, so what is said of it does not stay in the future
  // until the next ask happens by (review of #345). The ask after it, five minutes on, is late
  // enough for the relay's clock to have come to it too (`cardStage`).
  const endsAt = state.card?.kind === 'in-use' ? state.card.endsAt : null
  useEffect(() => {
    if (ended || endsAt === null) return
    let timer: ReturnType<typeof setTimeout>
    const next = (): void => {
      const due = states.cardDueIn(id)
      if (due === null) return
      timer = setTimeout(() => {
        if (seen()) void states.ask(id)
        next()
      }, Math.min(Math.ceil(due), MAX_TIMER_MS))
    }
    next()
    return () => clearTimeout(timer)
  }, [states, id, ended, endsAt])

  const ask = useCallback(() => states.ask(id), [states, id])
  const toldCalledOff = useCallback(() => states.toldCalledOff(id), [states, id])
  const lookAgain = useCallback(() => states.lookAgain(id), [states, id])
  return { ...state, ask, toldCalledOff, lookAgain, ended, left }
}
