import { useId, useState } from 'react'
import {
  ANSWER_STEPS,
  answeredCount,
  draftToAnswers,
  type AnswerDraft,
} from '@kinvue/core/session/answers'
import type { SubmitFailure } from '@kinvue/core/capture/failure'
import type { CheckInAnswers } from '@kinvue/core/session/types'
import { MAX_PAIN_NOTE_LENGTH } from '@kinvue/core/session/validate'
import { useNoteLine } from './access'
import {
  PERSON_BUTTON,
  PERSON_CHOICE,
  PERSON_NOTE,
  PERSON_PRIMARY,
  useFocusWhenShown,
} from './person'

/**
 * The four questions, asked one at a time.
 *
 * **Addressed to the cared-for person**, like the capture screen and unlike
 * everywhere else in the app. They are the one answering; the caregiver reads
 * the result later.
 *
 * One question per screen, with large targets and no free text until the last
 * one. The reader may be 82 and may be doing this at seven in the morning, so
 * nothing here depends on precision of memory, on remembering what was asked
 * before — or on tapping the button they meant. Every answer stays visible and
 * changeable, and every question can be gone back to: `mood` is a scorer input,
 * so a mis-tap is not cosmetic, and the flow was previously forward-only on the
 * screen least able to afford that.
 *
 * Nothing can be skipped. `CheckInAnswers` has no way to say "not asked", so
 * a missing answer would have to arrive as one of the real ones: as `true`, it
 * fires `skipped-meal` on a question nobody put to them; as `false`, it says
 * "skipped meals no" on the card for a meal nobody asked about. Either is an
 * answer invented. See `core/session/answers.ts`.
 *
 * Sized for that reader and walkable without a mouse (KV-20): each question
 * takes focus as it opens, its answers are a group named by it, and the one
 * chosen says so in a mark as well as an outline — never in colour alone.
 */

/**
 * What the person is told when their answers cannot be stored (KV-7).
 *
 * The reading itself is held in the main process, so what fails here is
 * almost always the reading having gone rather than anything about the
 * answers — and none of it is about them.
 */
const SUBMIT_FAILURE: Record<SubmitFailure, string> = {
  'no-capture': 'That reading is no longer available. Taking a new one is the way forward.',
  // The one submit failure that retrying cannot fix, so it is the one that
  // must not say "try again" (KV-13). The file will fail to parse identically
  // every time until a new history is started, and the answers are held in the
  // main process meanwhile — so this says what is wrong and where the way out
  // is, and stops. The way out is the dashboard's *Start a new history* (KV-98),
  // one screen away. This screen is read by the person being measured too, so it
  // points there for whoever looks after the computer rather than asking them to
  // do it, and it carries no path: the dashboard names the file, and names where
  // it went once it is set aside.
  'store-unreadable':
    'The saved check-in history could not be opened, so this check-in has not been stored. ' +
    'Nothing already saved has been changed. Whoever looks after this computer can start ' +
    'a new history from the main screen.',
  // Says nothing about taking a new reading, deliberately. Every untagged
  // write failure lands here — a full disk, a permission — and `createCheckIn`
  // refiles the held reading on exactly that path, so the
  // answers and the capture are both still submittable. Sending the person to
  // the camera would spend a good 30-second reading and four answers to fail
  // in the same way (KV-7).
  //
  // Since KV-75 this bucket also holds capture-path tags, which `ON_SUBMIT`
  // routes here because this screen has no words for them. The refiling
  // argument above does not cover those — it is about untagged write failures
  // — but the sentence still holds for them, because it names no cause: the
  // check-in was not saved, which is true of any failure here. That is the
  // property KV-80 gave the capture screen's `unknown`, which used to blame
  // the camera. Keep it: a cause belongs in its own entry, never in this one.
  //
  // A corrupt store used to land here too, and that was the bug KV-13's review
  // caught: retrying clears a full disk, never an unparseable file. It has its
  // own entry above.
  unknown: 'The check-in could not be saved. Trying again is worth a go.',
}

/** Add a fifth question to `ANSWER_STEPS` and this follows it. */
const TOTAL = ANSWER_STEPS.length

export default function QuestionFlow({
  onDone,
  onCancel,
  submitting,
  failure,
  personId,
  accessChanges = 0,
  name = null,
}: {
  onDone: (answers: CheckInAnswers) => void
  onCancel: () => void
  submitting: boolean
  failure: SubmitFailure | null
  /** Who is answering, so the note can say who will be able to read it (KV-355). */
  personId: string | null
  /** Counts up when who has access may have changed. */
  accessChanges?: number
  /**
   * Whose answers these are, where more than one person takes readings
   * (KV-18): said with each question, so a reading taken as the wrong person
   * is seen while it can still be left. Null with one person: nothing changes.
   */
  name?: string | null
}): React.JSX.Element {
  const [draft, setDraft] = useState<AnswerDraft>({})
  const [step, setStep] = useState(0)
  const note = useId()
  const readers = useNoteLine(personId, accessChanges)

  const answer = (patch: AnswerDraft): void => {
    setDraft({ ...draft, ...patch })
    // Decided by which step this is, not by which field was patched: the last
    // question opens the note and so stays put, and an answer changed on a
    // step gone back to still moves forward from there.
    if (step < TOTAL - 1) setStep(step + 1)
  }

  const finish = (): void => {
    const answers = draftToAnswers(draft)
    // Null only if a question is unanswered, which the flow does not allow —
    // but submitting a partial set is the one outcome worth being sure of.
    if (answers !== null) onDone(answers)
  }

  const done = answeredCount(draft)
  const counted = `Question ${Math.min(step + 1, TOTAL)} of ${TOTAL}`
  // Read with each question's heading, which it describes.
  const position = name === null ? counted : `${counted}, for ${name}`

  return (
    <section className="mx-auto max-w-xl">
      {step === 0 && (
        <Question position={position} title="How are you feeling today?">
          <Choice chosen={draft.mood === 'good'} onClick={() => answer({ mood: 'good' })}>
            Good
          </Choice>
          <Choice chosen={draft.mood === 'ok'} onClick={() => answer({ mood: 'ok' })}>
            All right
          </Choice>
          <Choice chosen={draft.mood === 'low'} onClick={() => answer({ mood: 'low' })}>
            Low
          </Choice>
        </Question>
      )}

      {step === 1 && (
        <Question position={position} title="How did you sleep?">
          <Choice chosen={draft.sleep === 'well'} onClick={() => answer({ sleep: 'well' })}>
            Well
          </Choice>
          <Choice chosen={draft.sleep === 'ok'} onClick={() => answer({ sleep: 'ok' })}>
            All right
          </Choice>
          <Choice
            chosen={draft.sleep === 'poorly'}
            onClick={() => answer({ sleep: 'poorly' })}
          >
            Badly
          </Choice>
        </Question>
      )}

      {step === 2 && (
        // Asked about a meal skipped, not whether they have eaten "today": at
        // 8am "not yet" was breakfast still to come, and it counted the same as
        // a missed day (KV-16). This means the same at any hour.
        <Question position={position} title="Have you skipped any meals since yesterday?">
          <Choice
            chosen={draft.skippedMeal === false}
            onClick={() => answer({ skippedMeal: false })}
          >
            No
          </Choice>
          <Choice
            chosen={draft.skippedMeal === true}
            onClick={() => answer({ skippedMeal: true })}
          >
            Yes
          </Choice>
        </Question>
      )}

      {step === 3 && (
        <Question position={position} title="Are you in any pain today?">
          {/* Still on screen once answered: "No" was as final as a mis-tap on
              any other question, and this is the one that decides whether the
              note is even offered. */}
          <Choice
            chosen={draft.painReported === false}
            onClick={() => answer({ painReported: false })}
          >
            No
          </Choice>
          <Choice
            chosen={draft.painReported === true}
            onClick={() => answer({ painReported: true })}
          >
            Yes
          </Choice>

          {draft.painReported === true && (
            <div className="text-left">
              <label htmlFor={note} className={PERSON_NOTE}>
                If you would like to say where, you can. It is not required.
              </label>
              {/* In ink, not muted, and before the box, so it is read before anything is
                  written; and read out with the box. */}
              <p id={`${note}-readers`} aria-live="polite" className="mt-2 text-lg">
                {readers}
              </p>
              {/* Capped where the caller can see it rather than at the process
                  boundary, which rejects the whole check-in for a note that is
                  too long and cannot say which of the five answers was the
                  problem. `draftToAnswers` trims, so a note that fits here
                  fits there. */}
              <textarea
                id={note}
                aria-describedby={`${note}-readers`}
                value={draft.painNote ?? ''}
                onChange={(e) => setDraft({ ...draft, painNote: e.target.value })}
                maxLength={MAX_PAIN_NOTE_LENGTH}
                rows={3}
                className="mt-2 w-full rounded-lg border-2 border-(--color-control) bg-(--color-raised) p-3 text-lg"
              />
            </div>
          )}
        </Question>
      )}
      {step === 3 && (
        <>
          {/* Said aloud as well as shown: focus stays on the answer just
              pressed, so without a live region a screen reader would not hear
              that the questions are over, or that Finish has appeared below.
              Yes finishes them too, and opens the note — which a sighted reader
              sees and a screen reader would not hear of (review of #196). The
              spoken-only parts are `sr-only`: on screen, Finish and the box
              say themselves.

              Outside the answers' group, and with no margin while empty: inside
              it, the empty region still took the group's spacing, and the row
              below sat 12px lower on this question than on the other three
              (review of #196). */}
          <p aria-live="polite" className={`mt-3 text-center empty:mt-0 ${PERSON_NOTE}`}>
            {draft.painReported === false && (
              <>
                Good. That is everything.
                <span className="sr-only"> Finish is below.</span>
              </>
            )}
            {draft.painReported === true && (
              <span className="sr-only">
                That is everything. Below is a box to say where, if you would like to; it is
                not required. Finish is after it.
              </span>
            )}
          </p>
        </>
      )}

      {/* An alert: it appears after Finish, where focus already is, and a
          screen reader would otherwise read on as though it had been saved. */}
      {failure !== null && (
        <p
          role="alert"
          className="mt-6 rounded-lg border border-(--color-line) p-4 text-center text-lg text-(--color-elevated)"
        >
          {SUBMIT_FAILURE[failure]}
        </p>
      )}

      <div className="mt-8 flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-wrap items-center gap-4">
          {step > 0 && (
            <button type="button" onClick={() => setStep(step - 1)} className={PERSON_BUTTON}>
              Back
            </button>
          )}
          {/* A button the size of the others, not a small underlined link: it
              sits under the answers, and a target too small to hit on purpose
              is one hit by accident instead. */}
          <button type="button" onClick={onCancel} className={PERSON_BUTTON}>
            Not now
          </button>
        </div>

        {done === TOTAL && (
          <button type="button" onClick={finish} disabled={submitting} className={PERSON_PRIMARY}>
            {submitting ? 'Saving…' : 'Finish'}
          </button>
        )}
      </div>
    </section>
  )
}

/**
 * One question. Its heading takes focus as it opens, so a screen reader reads
 * the new question rather than starting again from the top, and the keyboard
 * goes on from there to its answers; its position ("Question 2 of 4") is read
 * with it. Each question is its own mount, so going Back focuses too.
 */
function Question({
  position,
  title,
  children,
}: {
  position: string
  title: string
  children: React.ReactNode
}): React.JSX.Element {
  const heading = useFocusWhenShown<HTMLHeadingElement>()
  const positionId = useId()
  const titleId = useId()
  return (
    <div>
      <p id={positionId} className={`text-center ${PERSON_NOTE}`}>
        {position}
      </p>
      <h2
        ref={heading}
        id={titleId}
        tabIndex={-1}
        aria-describedby={positionId}
        className="mt-6 text-center text-2xl font-semibold"
      >
        {title}
      </h2>
      <div role="group" aria-labelledby={titleId} className="mt-6 space-y-3">
        {children}
      </div>
    </div>
  )
}

/**
 * Deliberately large: the person answering may not have a steady hand — 64px
 * tall, 20px text (KV-20). `chosen` is what makes an answer correctable — the
 * button stays on screen showing what was tapped, and tapping another one
 * replaces it. It shows three ways at once — a tick, the outline, the weight —
 * and is `aria-pressed` for a screen reader; an outline alone is what a
 * low-vision reader misses.
 */
function Choice({
  chosen,
  onClick,
  children,
}: {
  chosen: boolean
  onClick: () => void
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={chosen}
      className={`${PERSON_CHOICE} justify-between ${
        chosen
          ? 'border-(--color-ink) font-semibold'
          : 'border-(--color-control) hover:border-(--color-muted)'
      }`}
    >
      <span>{children}</span>
      {chosen && <span aria-hidden="true">✓</span>}
    </button>
  )
}
