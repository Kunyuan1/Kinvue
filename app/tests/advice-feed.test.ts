import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CaptureGuidance } from '@kinvue/core/capture/guidance'
import { createAdviceFeed } from '../main/advice-feed'
import { createValidationLog } from '../main/validation-log'

const SIT_BACK: CaptureGuidance = { message: 'Sit back a little.', settlingArtefact: false }

describe('createAdviceFeed (KV-234)', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  const start = (): {
    feed: ReturnType<typeof createAdviceFeed>
    sent: (string | null)[]
    close: () => void
    printed: string[]
    report: (advice: CaptureGuidance | null, forMs: number) => void
  } => {
    const sent: (string | null)[] = []
    let open = true
    const printed: string[] = []
    const log = createValidationLog(Date.now(), (line) => void printed.push(line))
    const feed = createAdviceFeed({
      send: (line) => void sent.push(line),
      open: () => open,
      now: () => Date.now(),
      log,
    })
    return {
      feed,
      sent,
      printed,
      close: () => void (open = false),
      report: (advice, forMs) => {
        for (let ms = 0; ms < forMs; ms += 30) {
          feed.offer(advice)
          vi.advanceTimersByTime(30)
        }
      },
    }
  }

  it('takes a line down when the camera goes quiet, with no report to prompt it', () => {
    const { feed, sent, report } = start()
    report(SIT_BACK, 1_000)
    expect(sent).toEqual([SIT_BACK.message])

    vi.advanceTimersByTime(1_000)
    expect(sent).toEqual([SIT_BACK.message, null])
    feed.stop()
  })

  it('sends nothing once the capture is over', () => {
    const { feed, sent, report } = start()
    report(SIT_BACK, 1_000)
    feed.stop()
    vi.advanceTimersByTime(5_000)

    expect(sent).toEqual([SIT_BACK.message])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('sends nothing for a report that comes after the capture is over', () => {
    // The camera's release is not waited on for ever, and it reports until it is done.
    const { feed, sent, report } = start()
    feed.stop()
    report(SIT_BACK, 2_000)

    expect(sent).toEqual([])
  })

  it('sends nothing to a window that has gone', () => {
    const { feed, sent, close, report } = start()
    close()
    report(SIT_BACK, 1_000)

    expect(sent).toEqual([])
    feed.stop()
  })

  it('puts what the person was shown in the log', () => {
    const { feed, printed, report } = start()
    report(SIT_BACK, 1_000)
    feed.stop()

    expect(printed.join('\n')).toContain('shown "Sit back a little."')
  })
})
