// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import type { SessionRecord } from '@kinvue/core/session/types'
import { DEMO_PERSON_ID } from '@kinvue/core/session/people'
import { session } from '../../core/tests/helpers'
import ConfirmRemoval from '../renderer/components/ConfirmRemoval'
import DeletedThereLines from '../renderer/components/DeletedThereLines'
import { DELIVERY_REFRESH_MS } from '../renderer/components/DeliveryLine'
import { type DeletedThere, deletedLines, deletedThereToo } from '../shared/sharing'

/** What is said of the phones a deletion reaches, before it is made and after (KV-325). */

type Viewer = DeletedThere['viewers'][number]
const viewer = (name: string, over: Partial<Viewer> = {}): Viewer => ({
  shareId: `share-${name}`, name, done: 0, waiting: 0, stuck: null, ...over,
})
const there = (deletions: number, ...viewers: Viewer[]): DeletedThere => ({ known: true, deletions, viewers })

let deletedOn: ReturnType<typeof vi.fn<(personId: string) => Promise<DeletedThere>>>
beforeEach(() => {
  vi.useFakeTimers()
  deletedOn = vi.fn(() => Promise.resolve(there(0)))
  Object.defineProperty(window, 'kinvue', { configurable: true, value: { deletedThere: deletedOn } })
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})
const settle = (ms = 0) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))

describe('deletedLines', () => {
  it('says of each phone what may still be on it, and only then that it is done', () => {
    expect(
      deletedLines(there(3, viewer('Ana', { done: 2, waiting: 1 }), viewer('Ben', { done: 3 }), viewer('Cy'), viewer('Di', { waiting: 2 }))),
    ).toEqual([
      "1 check-in deleted here may still be on Ana's phone. The phone deletes it when it next collects from the relay.",
      "Ben's phone says it has deleted the 3 check-ins deleted here that it was sent.",
      "2 check-ins deleted here may still be on Di's phone. The phone deletes them when it next collects from the relay.",
    ])
  })

  it('does not promise a phone will delete what the relay is not taking for it, and says why', () => {
    const [line] = deletedLines(there(1, viewer('Ana', { waiting: 1, stuck: 'full' })))
    expect(line).toMatch(/^1 check-in deleted here may still be on Ana's phone\. /)
    expect(line).not.toContain('next collects')
  })

  it('says it cannot tell, but only when something was deleted', () => {
    expect(deletedLines({ known: false, deletions: 1, viewers: [] })).toEqual([
      'This computer cannot tell just now whose phones still have the check-ins deleted here.',
    ])
    expect(deletedLines({ known: false, deletions: 0, viewers: [] })).toEqual([])
    expect(deletedLines(there(0, viewer('Ana')))).toEqual([])
  })
})

describe('deletedThereToo', () => {
  it('names every phone it reaches, and nobody when there is none', () => {
    expect(deletedThereToo(there(0))).toBeNull()
    expect(deletedThereToo(there(0, viewer('Ana')))).toBe(
      "What was sent to Ana's phone is deleted there too, when it next collects from the relay. " +
        'Until then it is still there, and what has been seen cannot be unseen.',
    )
    expect(deletedThereToo(there(0, viewer('Ana'), viewer('Ben'), viewer('Cy')))).toContain(
      'the phones of Ana, Ben and Cy is deleted there too, when each next',
    )
  })
})

describe('the lines under the controls that delete', () => {
  const some = [session({ id: 'a' })]

  it('reads again while a phone may still have one, and stops once none does', async () => {
    deletedOn.mockResolvedValue(there(1, viewer('Ana', { waiting: 1 })))
    render(<DeletedThereLines personId="test-person" sessions={some} />)
    await settle()
    expect(document.body.textContent).toContain("may still be on Ana's phone")
    deletedOn.mockResolvedValue(there(1, viewer('Ana', { done: 1 })))
    await settle(DELIVERY_REFRESH_MS)
    expect(document.body.textContent).toContain("Ana's phone says it has deleted the check-in deleted here")
    await settle(DELIVERY_REFRESH_MS * 3)
    expect(deletedOn).toHaveBeenCalledTimes(2)
  })

  it('reads again when the history changes, which may be a deletion', async () => {
    const { rerender } = render(<DeletedThereLines personId="test-person" sessions={some} />)
    await settle()
    expect(document.body.textContent).toBe('')
    deletedOn.mockResolvedValue(there(1, viewer('Ana', { waiting: 1 })))
    rerender(<DeletedThereLines personId="test-person" sessions={[]} />)
    await settle()
    expect(document.body.textContent).toContain("may still be on Ana's phone")
  })

  it('says it cannot tell when it cannot be read, rather than nothing', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    deletedOn.mockRejectedValue(new Error('no'))
    render(<DeletedThereLines personId="test-person" sessions={some} />)
    await settle()
    expect(document.body.textContent).toContain('cannot tell just now')
  })
})

describe('the confirmation, before anything is deleted', () => {
  const confirm = async (sessions: SessionRecord[], personId = 'test-person'): Promise<string> => {
    render(
      <ConfirmRemoval
        sessions={sessions}
        personId={personId}
        name="Pat"
        which={{ kind: 'all' }}
        onExport={() => Promise.resolve(null)}
        onCancel={() => undefined}
        onFailure={() => undefined}
        onDone={() => undefined}
      />,
    )
    await settle()
    return document.body.textContent ?? ''
  }
  const real = session({ id: 'a', capturedAt: '2026-09-20T09:00:00.000Z' })

  it('says whose phones it reaches', async () => {
    deletedOn.mockResolvedValue(there(0, viewer('Ana')))
    expect(await confirm([real])).toContain("What was sent to Ana's phone is deleted there too")
  })

  it('says nothing of phones when nobody is sent them', async () => {
    expect(await confirm([real])).not.toContain('phone')
  })

  it('says it cannot tell when it cannot', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    deletedOn.mockResolvedValue({ known: false, deletions: 0, viewers: [] })
    expect(await confirm([real])).toContain('cannot tell just now whose phones these are on')
    cleanup()
    deletedOn.mockRejectedValue(new Error('no'))
    expect(await confirm([real])).toContain('cannot tell just now whose phones these are on')
  })

  it('does not ask for the demo, which is sent to nobody', async () => {
    const seeded = session({ id: 's', capturedAt: '2026-09-20T09:00:00.000Z', seeded: true })
    expect(await confirm([seeded], DEMO_PERSON_ID)).not.toContain('phone')
    expect(deletedOn).not.toHaveBeenCalled()
  })
})
