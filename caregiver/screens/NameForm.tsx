import { useId, useState } from 'react'
import type { CaregiverClient } from '../phone'
import { FIELD, PRIMARY } from './sizes'

/**
 * Who a share is from, typed by the caregiver (KV-318). A person's name never leaves the
 * check-in computer (KV-32), so this phone cannot know it, and says so: two caregivers may
 * call one person different things.
 */
export default function NameForm({
  client,
  share,
  name,
  onNamed,
}: {
  client: Pick<CaregiverClient, 'rename'>
  share: string
  name: string | null
  onNamed: () => void
}): React.JSX.Element {
  const id = useId()
  const [typed, setTyped] = useState(name ?? '')
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)

  const save = async (): Promise<void> => {
    setBusy(true)
    setProblem(null)
    try {
      const result = await client.rename(share, typed)
      if (result.ok) onNamed()
      else setProblem(result.words)
    } catch (e) {
      console.error('Could not keep the name.', e)
      setProblem('The name could not be saved. Nothing has been changed.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        if (!busy) void save()
      }}
    >
      <label htmlFor={`${id}-name`}>
        What you call them
        <input
          id={`${id}-name`}
          type="text"
          autoComplete="off"
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          aria-describedby={`${id}-hint`}
          aria-invalid={problem !== null}
          className={FIELD}
        />
      </label>
      <p id={`${id}-hint`} className="mt-2 text-sm text-(--color-muted)">
        Kept on this phone only. Their name is not sent with their check-ins.
      </p>
      {problem !== null && (
        <p role="alert" className="mt-2">
          {problem}
        </p>
      )}
      <button type="submit" disabled={busy} className={`mt-4 ${PRIMARY}`}>
        Save the name
      </button>
    </form>
  )
}
