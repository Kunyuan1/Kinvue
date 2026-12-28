import { useLayoutEffect, useRef } from 'react'

/**
 * Moves focus to what the returned ref is set on when it appears, and again
 * whenever `key` changes — a screen opening, a question changing, a capture
 * turning into its failure. Without it the press that opened the screen leaves
 * focus on a button that is gone, and a screen reader starts again from the
 * top of a page that has changed under it.
 *
 * Only for a screen changing, never for something arriving on one: the
 * countdown and the framing advice are announced, not focused, so nothing
 * moves the person's place while they are being filmed.
 *
 * A layout effect, so focus moves in the commit that draws the screen. A
 * passive one ran a moment later, and in between focus was wherever the screen
 * left it — on the setup screen, its first button, which took `autoFocus` in
 * that commit and was read before the heading (review of #196).
 */
export function useFocusWhenShown<T extends HTMLElement>(key?: unknown): React.RefObject<T | null> {
  const ref = useRef<T>(null)
  useLayoutEffect(() => {
    ref.current?.focus()
  }, [key])
  return ref
}
