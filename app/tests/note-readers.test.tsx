// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import QuestionFlow from '@renderer/components/QuestionFlow'
import { type AccessNow, NOTE_ASKING, noteLine, type ViewerShown } from '../shared/sharing'

/**
 * Who will be able to read the pain note, said as it is written (KV-355): KV-32 decided it, and
 * the threat model's T11 rests on it.
 */

const PAT = 'test-person'
const viewer = (name: string, more: Partial<ViewerShown> = {}): ViewerShown => ({
  shareId: `share-${name}`,
  personId: PAT,
  name,
  painNote: true,
  approvedAt: '2026-12-01T09:00:00.000Z',
  ending: false,
  ...more,
})
const access = (viewers: ViewerShown[], over = false): AccessNow => ({ known: true, over, viewers, offers: [] })

describe('who will be able to read a pain note, in words', () => {
  it('names everyone given it, as the person named them', () => {
    expect(noteLine(access([viewer('Ana')]), PAT)).toBe('Ana will be able to read what you write here.')
    expect(noteLine(access([viewer('Ana'), viewer('Ben')]), PAT)).toMatch(/^Ana and Ben will be able/)
    expect(noteLine(access([viewer('Ana'), viewer('Ben'), viewer('Cy')]), PAT)).toMatch(/^Ana, Ben and Cy will/)
  })

  it('names nobody who is not sent it: without the note, being removed, or another person’s', () => {
    const others = [
      viewer('Ben', { painNote: false }),
      viewer('Cy', { ending: true }),
      viewer('Dee', { personId: 'someone-else' }),
    ]
    expect(noteLine(access([viewer('Ana'), ...others]), PAT)).toMatch(/^Ana will be able/)
    expect(noteLine(access(others), PAT)).toBeNull()
    expect(noteLine(access([]), PAT)).toBeNull()
  })

  it('says it is not sent now, and to whom, once the relay says sharing has ended', () => {
    expect(noteLine(access([viewer('Ana')], true), PAT)).toBe(
      'Sharing has ended, so this is not being sent to Ana now.',
    )
    expect(noteLine(access([viewer('Ana', { painNote: false })], true), PAT)).toBeNull()
  })

  it('never reads as nobody when it cannot be told', () => {
    expect(noteLine({ known: false, words: 'Not just now.' }, PAT)).toMatch(/cannot tell just now who/)
    expect(noteLine(access([]), null)).toMatch(/cannot tell just now who/)
  })
})

describe('the question about pain (KV-355)', () => {
  let sharingAccess: ReturnType<typeof vi.fn<() => Promise<AccessNow>>>
  beforeEach(() => {
    sharingAccess = vi.fn<() => Promise<AccessNow>>(() => Promise.resolve(access([viewer('Ana')])))
    Object.defineProperty(window, 'kinvue', { configurable: true, value: { sharingAccess } })
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
  })
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  const flow = (accessChanges = 0): React.JSX.Element => (
    <QuestionFlow
      onDone={() => undefined}
      onCancel={() => undefined}
      submitting={false}
      failure={null}
      personId={PAT}
      accessChanges={accessChanges}
    />
  )
  const toNote = (): HTMLElement => {
    for (const name of ['Good', 'Well', 'No', 'Yes']) {
      fireEvent.click(screen.getByRole('button', { name }))
    }
    return screen.getByRole('textbox')
  }
  const settle = (): Promise<void> => act(async () => { await Promise.resolve() })
  const read = 'Ana will be able to read what you write here.'

  it('says who will be able to read the note before its box, and with it to a screen reader', async () => {
    render(flow())
    await settle()
    // Not before there is a note to write.
    expect(screen.queryByText(read)).toBeNull()
    toNote()
    const box = screen.getByRole('textbox', { name: /If you would like to say where/, description: read })
    expect(screen.getByText(read).compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // As they type, too.
    fireEvent.change(box, { target: { value: 'left hip' } })
    expect(screen.getByText(read)).toBeTruthy()
    expect(sharingAccess).toHaveBeenCalledTimes(1)
  })

  it('says it is being checked until it is known, and that it cannot be told when it cannot', async () => {
    let fail: (e: Error) => void = () => undefined
    sharingAccess.mockReturnValue(new Promise((_, reject) => (fail = reject)))
    render(flow())
    toNote()
    expect(screen.getByText(NOTE_ASKING)).toBeTruthy()
    fail(new Error('gone'))
    await settle()
    expect(screen.getByText(/cannot tell just now who will be able to read this/)).toBeTruthy()
  })

  it('says nothing where nobody is given it', async () => {
    sharingAccess.mockResolvedValue(access([viewer('Ana', { painNote: false })]))
    render(flow())
    await settle()
    toNote()
    expect(document.body.textContent).not.toMatch(/Ana|able to read|Checking/)
  })

  it('asks again when who has access changed, keeping what it said, and drops an answer from before', async () => {
    const drawn = render(flow())
    await settle()
    toNote()
    const answers: ((now: AccessNow) => void)[] = []
    sharingAccess.mockImplementation(() => new Promise((r) => answers.push(r)))
    drawn.rerender(flow(1))
    drawn.rerender(flow(2))
    expect(screen.getByText(read)).toBeTruthy()
    answers[1]?.(access([]))
    await settle()
    answers[0]?.(access([viewer('Ana')]))
    await settle()
    expect(screen.queryByText(read)).toBeNull()
  })
})
