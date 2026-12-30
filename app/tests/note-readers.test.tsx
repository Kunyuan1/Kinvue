// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import QuestionFlow from '@renderer/components/QuestionFlow'
import { NOTE_ASKING, noteLine, type NoteReaders } from '../shared/sharing'
import { expectPersonSized } from './person-sized'

/**
 * Who will be able to read the pain note, said as it is written (KV-355): KV-32 decided it, and
 * the threat model's T11 rests on it. Whose names main gives is `sharing.test.ts`'s to check.
 */

const PAT = 'test-person'
const to = (names: string[], over = false): NoteReaders => ({ known: true, over, names })
const HERE = 'Anyone who looks at the check-ins on this computer can read'

describe('who will be able to read a pain note, in words', () => {
  it('names everyone given it, as the person named them, and whoever is at this computer', () => {
    expect(noteLine(to(['Ana']))).toBe(`Ana will be able to read what you write here. ${HERE} it too.`)
    expect(noteLine(to(['Ana', 'Ben']))).toMatch(/^Ana and Ben will be able/)
    expect(noteLine(to(['Ana', 'Ben', 'Cy']))).toMatch(/^Ana, Ben and Cy will/)
  })

  it('says who can read it here where it is shared with nobody, and never that nobody else can', () => {
    expect(noteLine(to([]))).toBe(`${HERE} what you write here.`)
    expect(noteLine(to([], true))).toBe(`${HERE} what you write here.`)
    expect(noteLine(to([]))).not.toMatch(/only|nobody/i)
  })

  it('says it is not sent once sharing has ended, and that it would be if sharing went on (review of #356)', () => {
    expect(noteLine(to(['Ana', 'Ben'], true))).toBe(
      'Sharing has ended, so this is not being sent to Ana and Ben now. If sharing starts again, ' +
        `Ana and Ben will be able to read it. ${HERE} it too.`,
    )
  })

  it('never reads as nobody when it cannot be told, nor as something that will pass', () => {
    const line = noteLine({ known: false })
    expect(line).toMatch(/cannot tell whose phones .+ Anyone you share your pain note with may be able/)
    expect(line).toContain(HERE)
    expect(line).not.toMatch(/just now/)
  })
})

describe('the question about pain (KV-355)', () => {
  let noteReaders: ReturnType<typeof vi.fn<(personId: string) => Promise<NoteReaders>>>
  beforeEach(() => {
    noteReaders = vi.fn<(personId: string) => Promise<NoteReaders>>(() => Promise.resolve(to(['Ana'])))
    Object.defineProperty(window, 'kinvue', { configurable: true, value: { noteReaders } })
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
  })
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  const flow = (accessChanges = 0, personId: string | null = PAT): React.JSX.Element => (
    <QuestionFlow
      onDone={() => undefined}
      onCancel={() => undefined}
      submitting={false}
      failure={null}
      personId={personId}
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
  const read = noteLine(to(['Ana']))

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
    expect(noteReaders.mock.calls).toEqual([[PAT]])
    // The box itself, and what is said over it (review of #356).
    expectPersonSized(document.body)
  })

  it('says it is being checked until it is known, and that it cannot be told when it cannot', async () => {
    let fail: (e: Error) => void = () => undefined
    noteReaders.mockReturnValue(new Promise((_, reject) => (fail = reject)))
    render(flow())
    toNote()
    expect(screen.getByText(NOTE_ASKING)).toBeTruthy()
    fail(new Error('gone'))
    await settle()
    expect(screen.getByText(noteLine({ known: false }))).toBeTruthy()
  })

  it('says it cannot tell where nobody is said to be answering, and asks nothing', async () => {
    render(flow(0, null))
    await settle()
    toNote()
    expect(screen.getByText(noteLine({ known: false }))).toBeTruthy()
    expect(noteReaders).not.toHaveBeenCalled()
  })

  it('never shows one person’s readers as another’s, even for a moment (review of #356)', async () => {
    const drawn = render(flow())
    await settle()
    toNote()
    expect(screen.getByText(read)).toBeTruthy()
    noteReaders.mockReturnValue(new Promise(() => undefined))
    drawn.rerender(flow(0, 'someone-else'))
    expect(screen.queryByText(read)).toBeNull()
    expect(screen.getByText(NOTE_ASKING)).toBeTruthy()
  })

  it('names nobody where nobody is given it', async () => {
    noteReaders.mockResolvedValue(to([]))
    render(flow())
    await settle()
    toNote()
    expect(screen.getByText(noteLine(to([])))).toBeTruthy()
  })

  it('asks again when who has access changed, keeping what it said, and drops an answer from before', async () => {
    const drawn = render(flow())
    await settle()
    toNote()
    const answers: ((now: NoteReaders) => void)[] = []
    noteReaders.mockImplementation(() => new Promise((r) => answers.push(r)))
    drawn.rerender(flow(1))
    drawn.rerender(flow(2))
    expect(screen.getByText(read)).toBeTruthy()
    answers[1]?.(to([]))
    await settle()
    answers[0]?.(to(['Ana']))
    await settle()
    expect(screen.queryByText(read)).toBeNull()
  })
})
