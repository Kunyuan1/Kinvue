import { REQUEST_WINDOW_MS } from '@kinvue/core/sync/protocol'
import type { ShareState } from './share-states'

/**
 * Where a recovery card's countdown stands, by what the relay has answered and not by the time
 * alone (review of #345): an app opened after the end has yet to ask, and on asking is usually
 * told that sharing ended as it should.
 *
 * - `to-come`: the time has not come.
 * - `due`: it has, and no answer since says either way. One that never came is no sign of
 *   anything wrong with the ending.
 * - `unsettled`: the relay has answered since, and did not show that sharing ended. Since the
 *   end by the relay's clock too, which may be behind this phone's by as much as it lets one be.
 */
export type CardStage = 'to-come' | 'due' | 'unsettled'

export function cardStage(
  endsAt: number,
  { answer }: Pick<ShareState, 'answer'>,
  now: number,
): CardStage {
  if (now < endsAt) return 'to-come'
  const answered = answer?.was.kind === 'received' || answer?.was.kind === 'ended-unconfirmed'
  return answered && answer.at >= endsAt + REQUEST_WINDOW_MS ? 'unsettled' : 'due'
}
