// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import type { Removal } from '@kinvue/core/session/lifecycle'
import type { SessionRecord } from '@kinvue/core/session/types'
import { DEMO_PERSON_ID } from '@kinvue/core/session/people'
import { session } from '../../core/tests/helpers'
import ConfirmRemoval from '../renderer/components/ConfirmRemoval'
import DeletedThereLines, { DELETED_REFRESH_MOST_MS } from '../renderer/components/DeletedThereLines'
import { ASK_AGAIN_MS } from '../main/outbox-send'
import { DELIVERY_REFRESH_MS } from '../renderer/components/DeliveryLine'
import { type DeletedThere, deletedLines, deletedThereToo, type OnPhones } from '../shared/sharing'

/** What is said of the phones a deletion reaches, before it is made and after (KV-325). */

type Viewer = DeletedThere['viewers'][number]
const viewer = (name: string, over: Partial<Viewer> = {}): Viewer => ({
  shareId: `share-${name}`, name, done: 0, waiting: 0, stuck: null, ...over,
})
const there = (deletions: number, ...viewers: Viewer[]): DeletedThere => ({ known: true, deletions, viewers })

let deletedOn: ReturnType<typeof vi.fn<(personId: string) => Promise<DeletedThere>>>
let onPhones: ReturnType<typeof vi.fn<(personId: string, which: Removal) => Promise<OnPhones>>>
beforeEach(() => {
  vi.useFakeTimers()
  deletedOn = vi.fn(() => Promise.resolve(there(0)))
  onPhones = vi.fn(() => Promise.resolve({ known: true, names: [] }))
  Object.defineProperty(window, 'kinvue', { configurable: true, value: { deletedThere: deletedOn, onPhones } })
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
      deletedLines(there(3, viewer('Ana', { done: 2, waiting: 1 }), viewer('Ben', { done: 3 }), viewer('Cy'), viewer('Di', { waiting: 2 }))).map(({ shareId, line }) => [shareId, line]),
    ).toEqual([
      ['share-Ana', "1 check-in deleted here may still be on Ana's phone. The phone deletes it when it next collects from the relay."],
      ['share-Ben', "Ben's phone says it has deleted the 3 check-ins deleted here that it was sent."],
      ['share-Di', "2 check-ins deleted here may still be on Di's phone. The phone deletes them when it next collects from the relay."],
    ])
  })

  it('does not promise a phone will delete what the relay is not taking for it, and says why', () => {
    const { line } = deletedLines(there(1, viewer('Ana', { waiting: 1, stuck: 'full' })))[0]!
    expect(line).toMatch(/^1 check-in deleted here may still be on Ana's phone\. /)
    expect(line).not.toContain('next collects')
  })

  it('says it cannot tell, but only when something was deleted', () => {
    expect(deletedLines({ known: false, deletions: 1, viewers: [] })).toEqual([
      {
        shareId: null,
        line: 'This computer cannot tell just now whose phones still have the check-ins deleted here.',
      },
    ])
    expect(deletedLines({ known: false, deletions: 0, viewers: [] })).toEqual([])
    expect(deletedLines(there(0, viewer('Ana')))).toEqual([])
  })
})

describe('deletedThereToo', () => {
  it('names every phone it reaches, and nobody when there is none', () => {
    expect(deletedThereToo([])).toBeNull()
    expect(deletedThereToo(['Ana'])).toBe(
      "What was sent to Ana's phone is deleted there too, when it next collects from the relay. " +
        'Until then it is still there, and what has been seen cannot be unseen.',
    )
    expect(deletedThereToo(['Ana', 'Ben', 'Cy'])).toContain(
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

  it('keeps each line its own as others come and go (review of #326)', async () => {
    const [ana, ben] = [viewer('Ana', { waiting: 1 }), viewer('Ben', { waiting: 1 })]
    deletedOn.mockResolvedValue(there(1, { ...ana, waiting: 0 }, ben))
    render(<DeletedThereLines personId="test-person" sessions={some} />)
    await settle()
    const bens = screen.getByText(/Ben's phone/)
    deletedOn.mockResolvedValue(there(1, ana, ben))
    await settle(DELIVERY_REFRESH_MS)
    // The same element, not Ana's words put into it: a live region says what changed.
    expect(screen.getByText(/Ben's phone/)).toBe(bens)
    expect(screen.getByText(/Ana's phone/)).toBeTruthy()
  })

  it('reads less and less often for a phone that never collects, down to every five minutes (review of #326)', async () => {
    deletedOn.mockResolvedValue(there(1, viewer('Ana', { waiting: 1 })))
    render(<DeletedThereLines personId="test-person" sessions={some} />)
    await settle()
    let reads = 1
    for (const wait of [1, 2, 4, 8].map((n) => n * DELIVERY_REFRESH_MS).concat(Array(3).fill(DELETED_REFRESH_MOST_MS) as number[])) {
      await settle(wait - 1)
      expect(deletedOn).toHaveBeenCalledTimes(reads)
      await settle(1)
      reads += 1
      expect(deletedOn).toHaveBeenCalledTimes(reads)
    }
    expect(DELETED_REFRESH_MOST_MS).toBe(ASK_AGAIN_MS)
  })

  it('says a read that failed as that, claiming no deletion, and tries again (review of #326)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    deletedOn.mockRejectedValue(new Error('no'))
    render(<DeletedThereLines personId="test-person" sessions={some} />)
    await settle()
    expect(document.body.textContent).toContain('cannot tell just now whether a phone still has')
    deletedOn.mockResolvedValue(there(0))
    await settle(DELIVERY_REFRESH_MS)
    expect(document.body.textContent).toBe('')
    await settle(DELETED_REFRESH_MOST_MS * 2)
    expect(deletedOn).toHaveBeenCalledTimes(2)
  })
})

describe('the confirmation, before anything is deleted', () => {
  // `which` is made anew each time, as the dashboard makes it.
  const step = (sessions: SessionRecord[], personId = 'test-person', id?: string) => (
    <ConfirmRemoval
      sessions={sessions}
      personId={personId}
      name="Pat"
      which={id === undefined ? { kind: 'all' } : { kind: 'one', id }}
      onExport={() => Promise.resolve(null)}
      onCancel={() => undefined}
      onFailure={() => undefined}
      onDone={() => undefined}
    />
  )
  const confirm = async (sessions: SessionRecord[], personId?: string): Promise<string> => {
    render(step(sessions, personId))
    await settle()
    return document.body.textContent ?? ''
  }
  const disabled = (name: string): boolean => screen.getByRole<HTMLButtonElement>('button', { name }).disabled
  const real = session({ id: 'a', capturedAt: '2026-09-20T09:00:00.000Z' })

  it('says whose phones it reaches', async () => {
    onPhones.mockResolvedValue({ known: true, names: ['Ana'] })
    expect(await confirm([real])).toContain("What was sent to Ana's phone is deleted there too")
    expect(onPhones.mock.calls).toEqual([['test-person', { kind: 'all' }]])
  })

  it('cannot be confirmed until it has said so, or that it cannot tell (review of #326)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    for (const end of ['told', 'failed'] as const) {
      let tell: () => void = () => undefined
      onPhones.mockReturnValue(
        new Promise((done, fail) => {
          tell = () => (end === 'told' ? done({ known: true, names: ['Ana'] }) : fail(new Error('no')))
        }),
      )
      await confirm([real])
      expect(disabled('Delete')).toBe(true)
      expect(disabled('Keep them')).toBe(false)
      tell()
      await settle()
      expect(document.body.textContent).toMatch(end === 'told' ? /deleted there too/ : /cannot tell just now/)
      expect(disabled('Delete')).toBe(false)
      cleanup()
    }
  })

  it('asks again of other check-ins, and not each time it is drawn (review of #326)', async () => {
    const two = session({ id: 'b', capturedAt: '2026-09-21T09:00:00.000Z' })
    const { rerender } = render(step([real, two], 'test-person', 'a'))
    await settle()
    rerender(step([real, two], 'test-person', 'a'))
    await settle()
    expect(onPhones).toHaveBeenCalledTimes(1)
    onPhones.mockReturnValue(new Promise(() => undefined))
    rerender(step([real, two], 'test-person', 'b'))
    await settle()
    expect(onPhones).toHaveBeenLastCalledWith('test-person', { kind: 'one', id: 'b' })
    expect(disabled('Delete')).toBe(true)
  })

  it('says nothing of phones when nobody is sent them', async () => {
    expect(await confirm([real])).not.toContain('phone')
  })

  it('says it cannot tell when it cannot', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    onPhones.mockResolvedValue({ known: false, names: [] })
    expect(await confirm([real])).toContain('cannot tell just now whose phones these are on')
    cleanup()
    onPhones.mockRejectedValue(new Error('no'))
    expect(await confirm([real])).toContain('cannot tell just now whose phones these are on')
  })

  it('does not ask for the demo, which is sent to nobody', async () => {
    const seeded = session({ id: 's', capturedAt: '2026-09-20T09:00:00.000Z', seeded: true })
    expect(await confirm([seeded], DEMO_PERSON_ID)).not.toContain('phone')
    expect(onPhones).not.toHaveBeenCalled()
    expect(disabled('Delete')).toBe(false)
  })
})
