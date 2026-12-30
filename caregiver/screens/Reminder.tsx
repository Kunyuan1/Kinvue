import { useEffect, useId, useRef, useState } from 'react'
import type { DailyReminder, Reminding } from '../reminder'
import { BUTTON, FIELD } from './sizes'

/** As the caregiver's own clock has it. */
export function timeWords(at: string): string {
  const [hour = 0, minute = 0] = at.split(':').map(Number)
  return new Date(2000, 0, 1, hour, minute).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
}

/**
 * The daily reminder to look (KV-43): off until it is turned on here. What it opens is this
 * screen, whose first lines say how everyone is.
 */
export default function Reminder({ reminder }: { reminder: DailyReminder }): React.JSX.Element {
  const [is, setIs] = useState<Reminding | null>(null)
  const [typed, setTyped] = useState('18:00')
  const [changing, setChanging] = useState(false)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState<string | null>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const field = useId()

  useEffect(() => {
    let gone = false
    const read = (): void => {
      if (document.visibilityState !== 'visible') return
      reminder.read().then(
        (now) => {
          if (gone) return
          setIs(now)
          setFailed(null)
        },
        (e: unknown) => {
          console.error('Could not read the daily reminder.', e)
          if (!gone) setFailed('Whether the reminder is on could not be read just now.')
        },
      )
    }
    read()
    // Back from the phone's settings, where it may have been allowed or not.
    document.addEventListener('visibilitychange', read)
    return () => {
      gone = true
      document.removeEventListener('visibilitychange', read)
    }
  }, [reminder])

  const change = async (to: () => Promise<Reminding>): Promise<void> => {
    setBusy(true)
    setFailed(null)
    try {
      setIs(await to())
      setChanging(false)
      // What was pressed is gone, and what it came to is read from here.
      heading.current?.focus()
    } catch (e) {
      console.error('Could not change the daily reminder.', e)
      setFailed('That could not be saved just now. The reminder may be as it was.')
    }
    setBusy(false)
  }

  const at = is?.at ?? null
  return (
    <section aria-labelledby={`${field}-heading`} className="mt-10">
      <h2 id={`${field}-heading`} ref={heading} tabIndex={-1} className="text-xl font-semibold">
        Daily reminder
      </h2>
      {is !== null && (
        <p className="mt-2">
          {at === null
            ? 'Off. This phone can remind you once a day to look at the check-ins.'
            : is.allowed
              ? `On, every day at about ${timeWords(at)}.`
              : `Set for ${timeWords(at)}, but it will not appear: this phone does not let Kinvue ` +
                'show notifications. Allow them in the phone’s settings, under Kinvue.'}
        </p>
      )}
      <p className="mt-2 text-sm text-(--color-muted)">
        It comes every day, whether or not there is a new check-in, so it is no sign of how
        anyone is. It shows no names. The phone may give it up to an hour late, or later while it
        saves battery. If the phone is off at that time, it comes once it is on again, within four
        hours, or else the next day.
      </p>
      {failed !== null && (
        <p role="alert" className="mt-2">
          {failed}
        </p>
      )}
      {(at === null || changing) && (is !== null || failed !== null) ? (
        <form
          className="mt-3"
          onSubmit={(e) => {
            e.preventDefault()
            void change(() => reminder.set(typed))
          }}
        >
          <label htmlFor={field}>What time?</label>
          <input
            id={field}
            type="time"
            required
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            // What was pressed for this is gone with it, so the focus comes here.
            autoFocus={changing}
            // The browser's own clock is drawn on it, black unless told the page is dark.
            className={`scheme-dark ${FIELD}`}
          />
          <div className="mt-3 flex flex-wrap gap-3">
            <button type="submit" disabled={busy} className={BUTTON}>
              {at === null ? 'Remind me every day' : 'Save the time'}
            </button>
            {changing && (
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setChanging(false)
                  heading.current?.focus()
                }}
                className={BUTTON}
              >
                Keep it as it was
              </button>
            )}
          </div>
        </form>
      ) : (
        at !== null && (
          <div className="mt-3 flex flex-wrap gap-3">
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setTyped(at)
                setChanging(true)
              }}
              className={BUTTON}
            >
              Change the time
            </button>
            <button type="button" disabled={busy} onClick={() => void change(() => reminder.off())} className={BUTTON}>
              Turn it off
            </button>
          </div>
        )
      )}
    </section>
  )
}
