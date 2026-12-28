import { useEffect, useId, useState } from 'react'
import { useFocusWhenShown } from '@kinvue/ui/focus'
import { JOIN_POLL_MS } from '@kinvue/core/sync/protocol'
import type { PairingState } from '../pairing'
import type { CaregiverClient } from '../phone'
import { useBack } from './back'
import NameForm from './NameForm'
import { BUTTON, FIELD, PRIMARY } from './sizes'

/** The steps that move on by asking the relay. */
const asks = (step: PairingState['step']): boolean =>
  step === 'joining' || step === 'code' || step === 'matched'

/**
 * Pairing with a check-in computer (KV-318), over `caregiver/pairing.ts`, which decides
 * everything: this draws the step it is on and passes on what the caregiver says. While one
 * is open the relay is asked every `JOIN_POLL_MS`, and no slower: the check-in computer
 * closes a pairing that stalls (KV-283).
 *
 * The code step says to compare by voice. Read out over the same relay — in a message this
 * phone was handed — a code proves nothing, since whoever is between could change that too.
 */
export default function Pair({
  client,
  opened,
  onDone,
}: {
  client: CaregiverClient
  /** What was already under way when the app was opened. */
  opened: PairingState
  /** Back to the check-ins; `paired` when there is a new share among them. */
  onDone: () => void
}): React.JSX.Element {
  const [state, setState] = useState(opened)
  const [failed, setFailed] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const heading = useFocusWhenShown<HTMLHeadingElement>(state.step)
  const { step } = state
  // Where there is a Back to press on the screen; the form has its own.
  useBack(step === 'closed' || step === 'unreadable' ? onDone : null)

  useEffect(() => {
    if (!asks(step)) return
    let gone = false
    let timer: ReturnType<typeof setTimeout>
    // One at a time, each a while after the last has answered: a slow relay is not asked twice.
    const poll = async (): Promise<void> => {
      try {
        const next = await client.pairing.poll()
        if (gone) return
        setState(next)
        setFailed(null)
      } catch (e) {
        console.error('Could not go on with the pairing.', e)
        if (gone) return
        setFailed('This phone could not go on with the pairing just now. It keeps trying.')
      }
      timer = setTimeout(() => void poll(), JOIN_POLL_MS)
    }
    timer = setTimeout(() => void poll(), JOIN_POLL_MS)
    return () => {
      gone = true
      clearTimeout(timer)
    }
  }, [client, step])

  const act = async (work: () => Promise<PairingState>): Promise<void> => {
    setBusy(true)
    setFailed(null)
    try {
      setState(await work())
    } catch (e) {
      console.error('Could not change the pairing.', e)
      setFailed('That did not work just now, and nothing has been changed. Try again.')
    } finally {
      setBusy(false)
    }
  }
  const stop = (
    <button
      type="button"
      disabled={busy}
      onClick={() => void act(() => client.pairing.cancel())}
      className={BUTTON}
    >
      Stop pairing
    </button>
  )

  return (
    <main className="mx-auto max-w-xl px-5 py-8">
      <h1 ref={heading} tabIndex={-1} className="text-2xl font-semibold">
        {TITLE[step]}
      </h1>
      {step === 'none' && (
        <Start client={client} onStarted={setState} onBack={onDone} />
      )}
      {step === 'joining' && (
        <div className="mt-4 space-y-4">
          <p role="status">
            {state.heard
              ? 'Waiting for their check-in computer to answer. Keep this open.'
              : 'Asking the relay. Keep this open.'}
          </p>
          <p className="text-(--color-muted)">Pairing {state.pairing}</p>
          {stop}
        </div>
      )}
      {(step === 'code' || step === 'matched') && (
        <div className="mt-4 space-y-4">
          <p className="text-4xl font-semibold tracking-widest tabular-nums">{state.code}</p>
          {step === 'code' ? (
            <>
              <p>
                Call them, or be beside them, and have them read out the code on their screen.
                Both have to be the same. Do not go by a code sent in a message.
              </p>
              <div className="flex flex-wrap gap-3">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void act(() => client.pairing.compared(true))}
                  className={PRIMARY}
                >
                  They are the same
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void act(() => client.pairing.compared(false))}
                  className={BUTTON}
                >
                  They are different
                </button>
              </div>
            </>
          ) : (
            <p role="status">
              Waiting for them to approve this phone at their computer. What they share is
              theirs to choose there.
            </p>
          )}
          {stop}
        </div>
      )}
      {step === 'paired' && (
        <div className="mt-4 space-y-4">
          <p>Their check-ins will come to this phone.</p>
          <NameForm client={client} share={state.share} name={null} onNamed={onDone} />
        </div>
      )}
      {(step === 'closed' || step === 'unreadable') && (
        <div className="mt-4 space-y-4">
          <p>{state.words}</p>
          <div className="flex flex-wrap gap-3">
            {step === 'unreadable' ? (
              stop
            ) : (
              <button type="button" onClick={() => setState({ step: 'none' })} className={PRIMARY}>
                Start again
              </button>
            )}
            <button type="button" onClick={onDone} className={BUTTON}>
              Back
            </button>
          </div>
        </div>
      )}
      {failed !== null && (
        <p role="alert" className="mt-4">
          {failed}
        </p>
      )}
    </main>
  )
}

const TITLE: Record<PairingState['step'], string> = {
  none: 'Follow someone',
  joining: 'Pairing',
  code: 'Compare the code',
  matched: 'Waiting for their yes',
  paired: 'Paired',
  closed: 'Not paired',
  unreadable: 'A pairing this app cannot read',
}

/** Where a pairing starts: what was read to the caregiver, from the check-in computer. */
function Start({
  client,
  onStarted,
  onBack,
}: {
  client: CaregiverClient
  onStarted: (state: PairingState) => void
  onBack: () => void
}): React.JSX.Element {
  const id = useId()
  const [address, setAddress] = useState('')
  const [pairing, setPairing] = useState('')
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  useBack(busy ? null : onBack)

  const start = async (): Promise<void> => {
    setBusy(true)
    setProblem(null)
    try {
      const started = await client.pairing.start(address, pairing)
      if (started.ok) return onStarted(started.state)
      setProblem(started.words)
    } catch (e) {
      console.error('Could not start the pairing.', e)
      setProblem('The pairing could not be started just now. Nothing has been changed.')
    }
    setBusy(false)
  }

  return (
    // Not the browser's own check, whose bubble a webview may never draw: `relayAddress` says
    // what is wrong with an address, in words (review of #319).
    <form
      noValidate
      className="mt-4 space-y-5"
      onSubmit={(e) => {
        e.preventDefault()
        if (!busy) void start()
      }}
    >
      <p>
        On their check-in computer, under Sharing check-ins, someone starts a pairing. It shows
        the two things to type here, and lasts ten minutes.
      </p>
      <label className="block" htmlFor={`${id}-address`}>
        The relay’s address
        <input
          id={`${id}-address`}
          type="url"
          inputMode="url"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          value={address}
          onChange={(e) => setAddress(e.target.value)}
          className={FIELD}
        />
        <span className="mt-1 block text-sm text-(--color-muted)">It starts with https://</span>
      </label>
      <label className="block" htmlFor={`${id}-pairing`}>
        The pairing’s letters and numbers
        <input
          id={`${id}-pairing`}
          type="text"
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          value={pairing}
          onChange={(e) => setPairing(e.target.value)}
          className={FIELD}
        />
      </label>
      {problem !== null && <p role="alert">{problem}</p>}
      <div className="flex flex-wrap gap-3">
        <button type="submit" disabled={busy} className={PRIMARY}>
          Start pairing
        </button>
        {/* Not while one is starting: it would open behind the list, with nobody asking it. */}
        <button type="button" disabled={busy} onClick={onBack} className={BUTTON}>
          Back
        </button>
      </div>
    </form>
  )
}
