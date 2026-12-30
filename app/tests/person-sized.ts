import { expect } from 'vitest'

/** Tailwind's text sizes, smallest first; the path's floor is `text-lg`, 18px. */
const SIZE = /\btext-(xs|sm|base|lg|xl|2xl|3xl|4xl)\b/
const AT_LEAST_18PX = new Set(['lg', 'xl', '2xl', '3xl', '4xl'])

/**
 * Nothing on the cared-for person's path under the path's own sizes (KV-20):
 * every button at least 48px tall (`min-h-12`, or an answer's `min-h-16`), and
 * every piece of text on screen set at 18px or more — by its own class or by
 * the nearest ancestor's within `root`.
 *
 * A field typed into, a line pressed to open and a box to tick with its label are held to the
 * same height, and what can be pressed or typed in to an edge that shows (KV-355).
 *
 * Asserted by presence, not absence (review of #196). Checking only that no
 * `text-sm` appears passed a line with no size class at all, which inherits
 * the page's 16px: under the floor, and green. Text that is only spoken
 * (`sr-only`) has no size anyone sees, so it is not held to one.
 *
 * By class because jsdom lays nothing out; the numbers behind the classes are
 * the decision in `app/renderer/components/person.ts`.
 */
export function expectPersonSized(root: Element): void {
  expect(root.querySelectorAll('button').length).toBeGreaterThan(0)
  expect(checkPersonSized(root)).toBeGreaterThan(0)
}

/** The same of whatever is drawn, which may be nothing: how many pieces of text were checked. */
export function checkPersonSized(root: Element): number {
  const EDGE = /\bborder-2 .*border-\(--color-(control|ink)\)/
  for (const button of root.querySelectorAll('button')) {
    expect(button.className, button.textContent ?? '').toMatch(/\bmin-h-1[26]\b/)
    expect(button.className, button.textContent ?? '').toMatch(EDGE)
  }
  for (const line of root.querySelectorAll('summary')) {
    expect(line.className, line.textContent ?? '').toMatch(/\bmin-h-12\b/)
  }
  for (const field of root.querySelectorAll<HTMLInputElement>('input, textarea, select')) {
    if (field.type === 'checkbox') {
      expect(field.className).toMatch(/\bsize-6\b/)
      expect(field.closest('label')?.className, 'the label of a box to tick').toMatch(/\bmin-h-12\b/)
      continue
    }
    // A box of several lines is taller than that by them.
    if (field instanceof HTMLTextAreaElement) expect(field.rows, field.id).toBeGreaterThan(1)
    else expect(field.className, field.id).toMatch(/\bmin-h-12\b/)
    expect(field.className, field.id).toMatch(EDGE)
    expect(AT_LEAST_18PX, field.id).toContain(SIZE.exec(field.className)?.[1])
  }

  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  let checked = 0
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const text = node.textContent?.trim() ?? ''
    const parent = node.parentElement
    if (text === '' || parent === null || parent.closest('.sr-only') !== null) continue
    let size: string | undefined
    for (let at: Element | null = parent; at !== null; at = at.parentElement) {
      size = SIZE.exec(at.getAttribute('class') ?? '')?.[1]
      if (size !== undefined || at === root) break
    }
    expect(size === undefined ? 'no size (16px)' : `text-${size}`, `"${text}"`).toSatisfy(
      (found: string) => AT_LEAST_18PX.has(found.replace('text-', '')),
    )
    checked++
  }
  return checked
}
