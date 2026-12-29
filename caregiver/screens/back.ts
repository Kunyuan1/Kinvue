import { useEffect, useRef } from 'react'

/** What the phone sends the page when its Back is pressed (`MainActivity.java`, KV-329). */
export const BACK = 'kinvue:back'

/** Every way back there is on the screen, the last one drawn at the end. */
const drawn: object[] = []

/**
 * Has the phone's Back do what a way back on the screen does. The last one drawn is the only one
 * asked, so a screen inside another goes back once and not twice (review of #331). `go` is null
 * where that one is disabled: nothing goes back then, not the one before it either, and the phone
 * locks the app and leaves it, as it does where there is none.
 */
export function useBack(go: (() => void) | null): void {
  const latest = useRef(go)
  useEffect(() => {
    latest.current = go
  }, [go])
  // Once, however often `go` is made anew: put back at the end, it would pass for the last drawn.
  useEffect(() => {
    const me = {}
    drawn.push(me)
    const back = (e: Event): void => {
      if (e.defaultPrevented || drawn.at(-1) !== me || latest.current === null) return
      // Taken: the phone hears that it was, and stays.
      e.preventDefault()
      latest.current()
    }
    window.addEventListener(BACK, back)
    return () => {
      window.removeEventListener(BACK, back)
      drawn.splice(drawn.indexOf(me), 1)
    }
  }, [])
}
