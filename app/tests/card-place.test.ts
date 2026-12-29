import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CARD_WAITING, type CardShown } from '../main/card-page'
import { type CardFrame, type CardPlace, createCardPlaces, type FrameMaker } from '../main/card-place'

/** Which card's window is there, seen or gone (KV-340, reviews of #341), over stand-in windows. */

const card = (code: string): CardShown => ({ code, address: 'https://relay.example', madeOn: 'today' })

function setUp() {
  const places = createCardPlaces()
  const frames: {
    url: string
    /** The page it last loaded. */
    page: string | null
    seen: boolean
    gone: boolean
    press: () => void
    /** Closed by the person. */
    close: () => void
    /** How often the system's dialog was asked for, and that dialog over. */
    prints: number
    finish: (ok: boolean, why: string) => void
  }[] = []
  /** The `i`th window opened, there by now. */
  const at = (i: number): (typeof frames)[number] => {
    const f = frames[i]
    if (f === undefined) throw new Error(`No window ${String(i)}.`)
    return f
  }
  const fails = { make: false, load: false }
  const make: FrameMaker = ({ url, onPrint, onClosed }) => {
    if (fails.make) throw new Error('no window')
    const f: (typeof frames)[number] = {
      url,
      page: null,
      seen: false,
      gone: false,
      press: onPrint,
      close: () => frame.destroy(),
      prints: 0,
      finish: () => undefined,
    }
    frames.push(f)
    const frame: CardFrame = {
      load: () => {
        if (fails.load) return Promise.reject(new Error('not loaded'))
        f.page = places.pageAt(url)
        return Promise.resolve()
      },
      show: () => void (f.seen = true),
      hide: () => void (f.seen = false),
      destroy: () => {
        f.gone = true
        f.seen = false
        onClosed()
      },
      isDestroyed: () => f.gone,
      print: (done) => {
        f.prints += 1
        f.finish = done
      },
    }
    return frame
  }
  const open = async (): Promise<CardPlace> => {
    const place = await places.open(make)
    if (place === null || place === 'printing') throw new Error(`Not opened: ${String(place)}`)
    return place
  }
  /** A card made and shown, as the first of two. */
  const first = async () => {
    expect(await (await open()).show(card('AAAA'))).toBe(true)
    return at(0)
  }
  return { places, frames, at, fails, make, open, first }
}

beforeEach(() => void vi.spyOn(console, 'error').mockImplementation(() => undefined))
afterEach(() => void vi.restoreAllMocks())

describe('a place for a card', () => {
  it('is opened unseen and blank, and seen once it has the card', async () => {
    const t = setUp()
    const place = await t.open()
    expect(t.at(0)).toMatchObject({ seen: false, page: CARD_WAITING })
    expect(await place.show(card('AAAA'))).toBe(true)
    expect(t.at(0).seen).toBe(true)
    expect(t.at(0).page).toContain('AAAA')
  })

  it('hides the card before while the relay is asked, and is rid of it once there is another', async () => {
    const t = setUp()
    const old = await t.first()
    const place = await t.open()
    expect(old).toMatchObject({ seen: false, gone: false })
    expect(await place.show(card('BBBB'))).toBe(true)
    expect(old.gone).toBe(true)
    expect(t.places.pageAt(old.url)).toBeNull()
  })

  it('gives the card before back when it still works, and not when it may be void', async () => {
    const t = setUp()
    const old = await t.first()
    ;(await t.open()).drop(true)
    expect(old).toMatchObject({ seen: true, gone: false })
    expect(t.at(1).gone).toBe(true)
    // Back as it was: it can be printed, and said to have been.
    old.press()
    old.finish(true, '')
    expect(old.page).toContain('Sent to the printer')
    expect(old.page).toContain('AAAA')
    ;(await t.open()).drop(false)
    expect(old.gone).toBe(true)
  })

  it.each(['make', 'load'] as const)('is none when its window fails to %s, and the card before is back', async (what) => {
    const t = setUp()
    const old = await t.first()
    t.fails[what] = true
    expect(await t.places.open(t.make)).toBeNull()
    expect(old).toMatchObject({ seen: true, gone: false })
    t.fails[what] = false
    expect(await (await t.open()).show(card('BBBB'))).toBe(true)
    expect(old.gone).toBe(true)
  })

  it('says when the card could not be shown, and leaves no window without one', async () => {
    const t = setUp()
    const place = await t.open()
    t.fails.load = true
    expect(await place.show(card('AAAA'))).toBe(false)
    expect(t.at(0).gone).toBe(true)
    expect(t.places.pageAt(t.at(0).url)).toBeNull()
  })

  // Each at an address of its own: one reloading as another opened was answered with its page.
  it('answers each window with its own page alone', async () => {
    const t = setUp()
    const old = await t.first()
    await t.open()
    expect(t.at(1).url).not.toBe(old.url)
    expect(t.places.pageAt(old.url)).toContain('AAAA')
    expect(t.places.pageAt(t.at(1).url)).toBe(CARD_WAITING)
    expect(t.places.pageAt('kinvue-card://card/')).toBeNull()
  })
})

describe('printing', () => {
  // Review of #341: its dialog left open, it printed a card the relay had made void.
  it('keeps a new place from opening until it is over, and touches nothing', async () => {
    const t = setUp()
    const old = await t.first()
    old.press()
    expect(await t.places.open(t.make)).toBe('printing')
    expect(old.seen).toBe(true)
    expect(t.frames).toHaveLength(1)
    old.finish(false, 'cancelled')
    expect(old.page).toContain('Nothing was printed')
    expect(await (await t.open()).show(card('BBBB'))).toBe(true)
  })

  it('does not outlast its window', async () => {
    const t = setUp()
    const old = await t.first()
    old.press()
    old.close()
    expect(await (await t.open()).show(card('BBBB'))).toBe(true)
  })

  it('is asked once at a time, and never of a window hidden for the next card', async () => {
    const t = setUp()
    const old = await t.first()
    old.press()
    old.press()
    expect(old.prints).toBe(1)
    old.finish(true, '')
    await t.open()
    old.press()
    expect(old.prints).toBe(1)
  })
})
