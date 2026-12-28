import { useEffect } from 'react'

/** What the phone sends the page when its Back is pressed (`MainActivity.java`, KV-329). */
export const BACK = 'kinvue:back'

/**
 * Has the phone's Back do what the screen's own way back does, for as long as `go` is given.
 * Null where the screen has none: the phone then locks the app and leaves it.
 */
export function useBack(go: (() => void) | null): void {
  useEffect(() => {
    if (go === null) return
    const back = (e: Event): void => {
      // Taken: the phone hears that it was, and stays.
      e.preventDefault()
      go()
    }
    window.addEventListener(BACK, back)
    return () => window.removeEventListener(BACK, back)
  }, [go])
}
