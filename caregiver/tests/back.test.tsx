// @vitest-environment jsdom
import { useState } from 'react'
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BACK } from '../screens/back'
import BackButton from '../screens/BackButton'

/** Whether the page took it. */
const back = (): boolean => {
  let untaken = true
  act(() => void (untaken = window.dispatchEvent(new Event(BACK, { cancelable: true }))))
  return !untaken
}
afterEach(cleanup)

describe('one screen inside another, each with a way back (review of #331)', () => {
  it('goes back in the last one drawn alone, and in the one before it once that has gone', () => {
    const outer = vi.fn()
    const inner = vi.fn()
    const screens = (inside: boolean): React.JSX.Element => (
      <>
        <BackButton onClick={outer} />
        {inside && <BackButton onClick={inner} />}
      </>
    )
    const { rerender } = render(screens(true))
    expect(back()).toBe(true)
    expect([outer.mock.calls.length, inner.mock.calls.length]).toEqual([0, 1])
    rerender(screens(false))
    expect(back()).toBe(true)
    expect([outer.mock.calls.length, inner.mock.calls.length]).toEqual([1, 1])
  })

  it('keeps to the last one drawn though the first is drawn again, with a new way to go', () => {
    const inner = vi.fn()
    const went: number[] = []
    let again = (): void => undefined
    const Outer = (): React.JSX.Element => {
      const [n, setN] = useState(0)
      again = () => setN(n + 1)
      return <BackButton onClick={() => went.push(n)} />
    }
    const { rerender } = render(<><Outer /><BackButton onClick={inner} /></>)
    act(() => again())
    expect(back()).toBe(true)
    expect(inner).toHaveBeenCalledTimes(1)
    expect(went).toEqual([])
    // And once it is alone, it goes the way it was last given.
    rerender(<><Outer /></>)
    expect(back()).toBe(true)
    expect(went).toEqual([1])
  })

  it('goes nowhere while the last one drawn is disabled, as its button does', () => {
    const outer = vi.fn()
    const inner = vi.fn()
    render(<><BackButton onClick={outer} /><BackButton disabled onClick={inner}>Not now</BackButton></>)
    expect(back()).toBe(false)
    expect(outer).not.toHaveBeenCalled()
    expect(inner).not.toHaveBeenCalled()
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Not now' }).disabled).toBe(true)
  })
})
