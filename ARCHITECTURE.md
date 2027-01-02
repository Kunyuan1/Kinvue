# Architecture

`README.md` describes *what* the system does and where the code lives. This file is the
*why* — the decisions that are load-bearing, and what they cost. Read it before changing
the scoring model, the baseline, or where the API key lives.

---

## Why a rule engine and not a trained model

The obvious-looking version of this project trains a classifier on "days before something
went wrong" and reports a risk probability. We are not doing that, and not because it would
be more work.

- **There is no labelled data.** Nobody has a dataset of older adults' daily vitals
  annotated with what happened next. Building one is a longitudinal study.
- **Training on synthetic data would launder a guess into a number.** A model fit to data
  we invented would produce confident probabilities whose only real content is the
  assumptions we wrote into the generator. A rule that says "HRV is 41% below their usual"
  makes the same assumption *visible* instead of hiding it behind a number.
- **The output has to be explainable to a family member,** not to a data scientist. A
  caregiver deciding whether to drive over needs to know *what* changed. `firedRules` is
  that, directly, with the values in the sentence.
- **Rules are testable.** `core/tests/scoring.test.ts` pins the behaviour that matters,
  including the specific combination the product exists to catch. A model would need an
  evaluation harness and a dataset before it could be said to work at all.

The honest framing, and the one to use wherever the project is described: this is a transparent
heuristic over a real physiological signal, not a predictive model. The technical
substance is in the real-time video pipeline the SDK provides and in the baseline
comparison — not in the arithmetic of the scorer.

**If this is ever revisited**, the path is: collect real sessions with caregiver-confirmed
outcomes, then use them to *calibrate the existing rule thresholds*, which are currently
judgement. That is a much smaller and more defensible step than fitting a classifier.

---

## Why the baseline is per-person

Population reference ranges are the wrong comparison for this user. A resting pulse of 88
is unremarkable for one 80-year-old and a meaningful change for another; a fixed threshold
flags the first person every single morning and never flags the second. Either failure
destroys the product — the first through alarm fatigue, the second by missing the thing it
exists to catch.

So every vitals rule compares against `computeBaseline(history)` and nothing else. Two
consequences follow, and both are deliberate:

1. **The app is useless on day one and says so.** Below `MIN_BASELINE_SESSIONS` the
   verdict is `insufficient-signal`, not `normal`. Reporting "normal" from no baseline
   would be a lie told in the reassuring direction, which is the worse direction.
2. **The scored session is excluded from its own baseline.** A reading averaged into the
   mean it is compared against pulls that mean toward itself and understates every
   deviation. `scoreSession` takes `history` separately for exactly this reason, and a
   test pins it.

Pulse and breathing are compared in standard deviations rather than percentages, so a
person with naturally variable readings is not flagged for ordinary variation.
`MIN_SD_FRACTION_OF_MEAN` floors the sd so an unusually consistent fortnight cannot make
every subsequent reading a 6-sigma event.

**The window is counted in usable sessions, not days, and has no age bound** (KV-99). It is
the trailing 14 usable check-ins however old. For someone who checks in daily that is a
fortnight; for someone who checks in rarely it can reach back a year, and then a slow
drift — seasonal, or a gradual change in the person — reads as a deviation instead of
moving the baseline with it. That is a known cost, taken deliberately. Bounding the window
by age as well needs a horizon nobody has evidence for yet, and that alone is why it waits
on the calibration #22 will do against confirmed outcomes. It is not that a bound is
dangerous in itself: a *short* one would let a bad fortnight empty an established baseline,
the failure KV-72 removed, but a long one floored so it never takes the usable set below
`MIN_BASELINE_SESSIONS` would not. Only the number is missing. A test with a long, sparse
history pins today's behaviour until then, and the dashboard says how far back the usual
reaches — a card, when its own had gone stale (KV-154, below) —
so the cost is visible to the caregiver and not only written down here.

**Both directions** (KV-9). The question is "does this look like their normal", and a pulse
or breathing rate that falls well below their usual is as much an answer as one that rises.
Until KV-9 only the rise could fire: a real check-in with a pulse of 80 against a usual of 97
(compared, `n` of 5) produced nothing, and a person whose usual drifted upward got an app
that stopped noticing them come down. So `pulse-low` and `breathing-low` mirror the rules
for a rise, with the same threshold (z ≥ 2), curve (full at z ≥ 4) and peak weights. That
avoids inventing numbers only calibration (#22) can supply. The mirroring is exact, so it
cuts both ways: that same 80, at z of about −1.2, still fires nothing, as +1.2 would not.

HRV stays one-directional, and that is a different kind of reason, not an exception to the
first. A pulse or breathing rate is compared as "their normal" because either direction away
from it is a change a caregiver would want to see, and nothing about the number says which
way is worse. HRV is not read that way anywhere in this app: `hrv-drop` exists because falling
HRV tracks stress, illness onset and poor sleep, and a rise carries no such reading. So its
direction is part of what the rule means, where for the rates the direction is only which
side of their usual the reading landed.

---

## Why `insufficient-signal` is a first-class verdict

Three different situations produce it: the capture was too short, the SDK's own confidence
was too low, or there is not yet enough history. All three mean the same thing to the
caregiver — *we cannot tell you today* — and none of them should be rendered as a green
tick.

A fourth produces it as of KV-12: the camera measured something and **nothing rated it**.
A rate can arrive carrying a value and a timestamp and nothing else — no confidence, no
stable flag — and scoring that would present a number as reliable on the grounds that
nothing said otherwise.

The card says which one happened, because they are different things for a caregiver to be
told and collapsing them hides which. The four sentences, verbatim, are the ones in
`UNUSABLE_SUMMARY` (two more replace the first where it was not the camera, KV-347):

| Reason | What the card says |
|---|---|
| Nothing measured | *"The camera ran but no reading came out of it, so this check-in is not being compared."* |
| Capture too short | *"The camera did not run for long enough to use, so this check-in is not being compared."* |
| Nothing rated it | *"The camera did not say how reliable this reading was, so this check-in is not being compared."* |
| Rated, and poor | *"The camera reading was not clear enough to use, so this check-in is not being compared."* |

Each states its own consequence rather than describing the failure and stopping — the
consequence is the part a caregiver acts on. The reason is picked in that order, which is
not the order of the thresholds: a capture cut short is reported as short even when it
also arrived unrated, because the duration explains the missing rating and is the one
thing the person in front of the camera could have done differently.

The verdict is withheld; the reading is not. The rate is still shown, because it is real
— what is withheld is the comparison against their usual, which is the part that would
treat an unvouched-for number as reliable.

**That rule is capture-wide, and one level down it had a hole** (KV-79). A capture's
confidence is the average over the metrics that reported one, so as soon as *one* metric was
rated the capture counted as rated, and an unrated metric beside it rode on that number: a
pulse rated 0.9 carried a breathing rate nothing had rated past the gate and into
`breathing-elevated`, which quoted it to the caregiver. So once either rate is rated, each
rate reports its newest reading that carried a confidence **of its own** — asked of the
reading, not the metric, since a metric that rated one reading and then sent a bare one would
otherwise report the bare value on the other's number — and a rate with no such reading is
dropped before any rule can see it. **Only when something was rated**: when nothing was, the
rule above stands and the reading is shown with the verdict withheld. A capture where only
pulse was rated therefore becomes a pulse-only capture, and `hasScorableVitals` can now turn
on a confidence judgement, not only on which readings arrived.

HRV is outside this in both directions. Whether an HRV reading ever carries a confidence has
not been seen on this hardware, so it is never dropped — that would remove `hrv-drop` on no
evidence — and, on the same evidence, its rating decides nothing: it neither triggers the
drop nor counts in the capture's confidence, which would otherwise delete a real pulse and
breathing rate or carry them into a rule on HRV's number. Whether a metric whose own
confidence is *poor* should be dropped too is a separate, threshold question, and still open.

A dropped rate shows as `—`, the same as one the camera never produced, and #87 does not
name it either: it was not measured, so it is not a gap in the comparison. That is accepted,
not solved — the mirror of inventing a number is silently erasing one. And it compounds,
through the per-metric gate below (KV-71): on hardware where breathing habitually arrives
unrated beside a rated pulse, breathing's own `n` never reaches
`MIN_BASELINE_SESSIONS`, so breathing is never compared at all, and nothing on screen says
so. That is the intended outcome — a usual should not be built from readings nothing vouched
for — but it is silent, and it is also the capture that runs to `DEFAULT_CAPTURE_SECONDS`
every time, waiting for a rating that does not come.

The tempting shortcut is to score the four questions alone when the camera reading fails
and call the result `normal`. That would quietly redefine what the flag means, on exactly
the days the measurement failed, without telling anyone. The rules that fired are still
shown in this state; only the verdict is withheld.

**With one exception, added in KV-71: a rule that quotes "their usual" does not fire
until that metric has at least `MIN_BASELINE_SESSIONS` readings of its own.** Until then
`scoreSession` ran every rule before the maturity check, so a card could say *"1 of 3
check-ins needed before daily comparisons start"* and, in the next sentence, *"Breathing
was 16 breaths/min, above their usual 15"*. Both halves on screen, one denying the other.

**Counted per metric, not per card, and the distinction is the whole of it.**
`Baseline.sessions` counts sessions that produced *some* reading, and a capture routinely
produces some vitals and not others — `Vitals` says so, and HRV is the standing example.
Three sessions can therefore back a pulse mean and a single breathing reading, and gating
on the session count would let the card quote "their usual 15 breaths/min" off one
morning. `Stat.n` is the count that actually backs the number being quoted. It can never
exceed `Baseline.sessions`, so the per-metric gate subsumes the card-level one rather
than sitting beside it, and `scoreSession` does not filter the rule list at all.

The comparison at that point is not merely early, it is meaningless. `stat` reports an
`sd` of 0 for a sample of one, so `MIN_SD_FRACTION_OF_MEAN` floors it at 2% of the mean
and that floor becomes the scale the z is measured against — a one-session baseline
cannot produce a small z, because nothing about the person is setting the spread. The
floor was written to stop an unusually consistent fortnight making every reading a
6-sigma event; applied to a sample with no spread because it has one member, it
manufactures the deviation it is meant to damp.

So the answer rules still fire and the reading is still shown. What is withheld is the
comparison, which is the part there is no evidence for.

**What KV-71 did not reach was the verdict** (KV-87). `flag` is a sum of the rules that
fired, and a rule held back contributes nothing — so a card read *"Looks normal — A normal
day for them"* on a real check-in whose pulse was 101.5 against a usual of 82, because pulse
had two readings of its own and three are needed. The rule was right not to fire; "Looks
normal" is still an active claim that the check-in was compared with their usual, and for
pulse it was not. That is the reassuring-and-wrong direction, reached by suppressing a
comparison rather than by making one. And it is the ordinary state of a young baseline on
this hardware, not a corner: pulse arrived in three captures of five and HRV in none.

So a metric **measured at this check-in** with no usual — the same `canBeCalledUsual` that
holds its rule back, asked from the other side — changes the verdict:

| Would have been | Now | The card says |
|---|---|---|
| `normal` | `insufficient-signal` | "Only partly compared with their usual", then which metric, how many readings it had of how many needed, and that the check-in is therefore not being called normal |
| `elevated` | `elevated`, unchanged | the same gap, without the last clause |

`elevated` stands because it rests on what *was* compared: withholding it would hide an
answers-only amber — pain and no food — whenever pulse happened to be thin, trading a real
signal for a missing one. A metric that produced **nothing** at this check-in changes
nothing; it is not a gap in the comparison. An unusable capture or a baseline still learning
writes nothing either, since its summary already says nothing was compared.

`Assessment.uncomparedMetrics` stores the metric, the two counts and what the thin history
averaged, and `uncomparedDisclosure` composes the sentence where the card is shown, as the
seeded disclosure is — the wording can change without rescoring history. A verdict scored
before KV-87 has no such field, and says that it was not recorded rather than reading as
"none". A withheld verdict still claims a comparison of the other metrics, so the seeded
disclosure shows on it too, whether or not a rule fired.

**The thin history's average is quoted, as evidence and not as "their usual".** The card
already shows *Pulse 102 bpm*; a sentence giving only "2 of the 3 readings" withholds the one
number that makes 102 mean something. So it reads *"it had 2 of the 3 readings needed to
know it (those 2 averaged 82 bpm)"*. That is not what KV-71 forbids. KV-71 forbids calling a
two-reading mean *their usual* — "above their usual 82 bpm" off one morning. Stating the
evidence and its weakness in one breath is the opposite claim, in the same idiom as the
seeded disclosure. A single reading is quoted as that reading, not as an average.

**Which metric a rule compares is stated once, on the rule** (`Rule.compares`). The seeded
disclosure's rule set (`BASELINE_RULE_IDS`) and the gaps (`uncomparedMetrics`) are both
derived from it, so a new comparison rule cannot reach one and miss the other: missing the
second would reopen this ticket's hole silently, with a green card and no note. The gap test
is `canBeCalledUsual`, the gate every comparison rule passes first — not every guard after
it. A rule can still decline past that gate (`zRule` on a spread of 0, `hrvDrop` on a usual
mean of 0), and such a reading is neither compared nor named. That needs a usual of exactly
0. Closing it properly means `Rule.evaluate` reporting "could not look" apart from "looked
and found nothing", which is a change to every rule, not to this.

---

## Why no sentence on a card says "today"

Every sentence the scorer writes — the summary, and each fired rule's title and
explanation — is frozen into the record when the check-in is scored, and shown later under
the card's date. So "Pulse was 95 bpm today" beneath "Sat, Sep 12" is false a week on, in
the one place meant to be read literally (KV-93). None of them says when relative to now:
the card's date says when, and the answer rules anchor to "the check-in" ("At the check-in
they reported being in pain") so that a reported answer still reads as something said that
day, not a standing fact. A test fails on any relative time word in any of them.

The alternative was to keep the copy date-free and have the card add "today" when the
check-in really was today in the person's zone — `localDateOf` can prove that. It reads
more naturally on the one card most often looked at, minutes after the check-in, and that
is its real advantage. It was not taken: every sentence would need a with-today and a
without-today form, some of them composed in the renderer rather than in `core/`, and the
date-free form is true on every card, including today's. New card copy follows the same
rule — #100's "still learning" sentence included.

### What an old card says once the scorer has changed (KV-138)

KV-93 fixed the words for cards scored after it. A card scored before kept saying "Today
looks like a normal day for them" under its date. And more than wording could be stale: a
stored assessment was shown exactly as stored, forever, so every later fix to what a card
*claims* — KV-9's falls, KV-72's refused captures, KV-79's unrated readings, KV-87's
uncompared metrics — skipped every card already there.

Decided by the owner: **the verdict stands, the words are composed now, and drift is
said.** `present` (in `core/scoring`) builds what a card shows:

- **The flag and the fired rules are kept as scored**, severities included. They are what
  the app told the caregiver that day, and history stays a record of that.
- **The summary is composed from facts the record keeps** — flag, fired rules, baseline
  count and, for a withheld verdict, *why* it was withheld — by the one function
  `scoreSession` writes it with, so a card scored now composes to exactly what it stored by
  construction, not by a mirror kept in step by hand. The reason is stored
  (`Assessment.withheld`) rather than asked of today's predicates, which can give a
  different reason under the same flag: a card stored as "still learning" must not start
  saying the camera gave an unrated reading. A record from before the reason was stored is
  read from what it kept — its gap list, or its summary, one of a closed set of sentences
  kept verbatim for this. The scaffold's one catch-all sentence names no single reason, so
  it is kept as written, less its "today", and drift asks only whether today's scorer would
  still call the capture unusable.
- **Rules are reworded, never re-decided.** An answer rule that still fires on those
  answers is evaluated again for its words. Anything else — a comparison rule, whose usual
  is not stored, or a rule today's engine no longer fires or no longer has — keeps its own
  text, run through a frozen table of exactly what KV-93 changed, and the one " today,"
  KV-93 removed from comparison explanations.
- **When today's scorer would say something different, one line says so**: a different
  verdict ("Scored again now, it would read “Not enough to say”, because there was not yet
  enough history to compare it (1 of 3 usable check-ins before it)"), the same verdict with different rules ("…it would also note slept poorly"),
  or the same withheld verdict for a different reason ("…it would say instead: “…”"). The
  second is not optional: a rule that fires or stops firing changes what a card says even
  when the flag does not, and on the owner's history two cards drift only that way.
  Rescoring uses the same person's check-ins before the card, so it compares against the
  same history it had. The line states that observation and no cause: today only a rule
  change produces it, since history is append-only, but a restored backup would too.

  **A card with no drift line is not stale, and that is checked, not assumed.** The card
  that raised this read "Looks normal" on a breathing rate of 5.4, and the ticket assumed
  today's scorer would flag it. It does not: its history holds one reading of 39.8, which
  widens the spread to 7.8, so 5.4 against a usual of 15.9 is about 1.35 spreads out, short
  of `Z_FIRES_AT`. That is a question about one outlier and the spread, not about old
  cards.
- **KV-87's "was not recorded" note** no longer sits on every pre-KV-87 card. The gaps are
  found by scoring the card again against the same history, and the note appears only
  when there is one.
- **Seeded cards are scored as they are shown** (KV-103) inside `present` itself, so no
  caller has to have done it first and a seeded card never drifts.

Not done, deliberately: rescoring on display and showing that instead. A past verdict
would then change after a caregiver had read and acted on it, and history would stop
being a record of what was said.

### A card still learning describes its own check-in (KV-100)

The still-learning sentence was a live status — *"2 of 3 check-ins needed before daily
comparisons start"* — stored in the record and shown under its date forever. Read newest
first, it sat at the bottom of a dashboard, under every card that had since compared. It
now says what that check-in had: *"Not yet enough history to compare this check-in (2 of 3
usable check-ins before it)."* Where the person is *now* belongs in one live place, the
dashboard header (#17). Older cards get the sentence too, composed from their stored count
by KV-138's display-time composition, and the drift line quotes it.

The count is of **usable** check-ins since KV-72, which was right for the mean and hid the
refusals: someone who had done six check-ins was told two. So the refusals the baseline
left out are counted (across the whole history, not the window) and stored beside it, and
the card says so — *"4 check-ins before this one could not be used, so they are not
counted."* Check-ins rather than "camera readings", since a capture that measured nothing had
none; "before this one" rather than "earlier", which KV-93's guard bans.

**Why on the card, when the live count moves to the header.** The clause explains the
card's *own* number, which is frozen with it: "2 of 3 then" is a fact about that check-in,
and so is how many refusals sat behind it. The live question — why the count *today* is
lower than the check-ins done — is #17's header's to answer, from the same stored fact.

**One number for four reasons**, where `UNUSABLE_SUMMARY` insists on telling them apart.
That rule is for the refused card itself, which says which failure happened; the count sits
on a *different* card and only has to say that some check-ins did not count. Each of them
still says why on its own card, further down.

A card scored before the count existed says nothing about refusals: unknown, not "none".
Its drift line treats the count as unknown too — it compares against today's sentence
without the refusal clause — so a record's missing field is never reported as the scorer
answering differently.

### How far back the usual reaches, and when a card's had gone stale (KV-154)

The window is the trailing 14 usable check-ins however old (KV-99), so "their usual" can
mean the past fortnight, the past year, or a fortnight that ended months ago — and nothing
on screen said which. Bounding the window by age waits on #22; *showing* it needs no tuned
number, since it is the `capturedAt` range of the window the code already has. The
baseline records it (`span`), and each assessment stores it (`baselineSpan`).

Two facts, said in two places — decided by the owner in review of #158, after the first
version put one sentence on every card:

- **How far back the usual reaches is said once, live, in the dashboard header** — *"Margaret's
  usual is the last 14 usable check-ins reaching back 6 weeks."* (`usualReachStatus`),
  once comparisons have started and it reaches past four weeks. At a regular cadence it is
  the same on every card — twice a week puts the fourteen over six weeks for good — so a
  line on each card would be sixteen copies of one fact, and stop being read.
- **A card says so only when its own usual had gone stale** — *"Their usual here is 14
  check-ins, the most recent of them 8 months before this one."* (`staleUsualDisclosure`) —
  when the gap before that check-in is past four weeks *and* longer than the stretch the
  usual itself covers. That separates the case the ticket exists for, fourteen daily
  check-ins in January compared with one in September, from fourteen spread over the same
  months, which one "reaches back" distance could not. A regular cadence never meets it:
  monthly check-ins leave a month's gap after a year-long usual.

- **Four weeks** (`USUAL_SPAN_NOTE_AFTER_DAYS`) is twice the fortnight the window stands for
  with daily check-ins. It decides only whether a line appears; nothing is scored or
  withheld differently, so it is a presentation choice rather than #22's horizon.
- **Worded never to overstate, and to say a year as a year**: weeks under two calendar
  months, whole calendar months under a year, then "over a year". A card's note is measured
  from its check-in, so it holds under the card's date; the header's to now.
- **An older card** gets its span by scoring again against the same history, as its gaps do
  — only when that rescore counts the sessions the card did. Otherwise the history has
  changed under it, and a stored count beside a rescored span would be a pair that never
  held; nothing is said.
- **Not on a seeded card** (KV-103), not where nothing leaned on the baseline, and not when
  every check-in behind the card was seeded — the seeded note already says so, and the
  stale note would count invented check-ins as check-ins. Where both appear, the stale note
  comes second, as the *when* to the seeded note's *what*.

### Where the baseline is now: one live line, and a label of its own (KV-17)

A real person checking in twice a week waits over a week for three usable check-ins, and
until then the dashboard said only "Not enough to say" — the same words as a capture the
camera could not use. Decided by the owner, and adjusted in review:

- **One live line at the top while the baseline is learning** — *"Still learning
  Margaret's usual — 2 of 3 usable check-ins so far."* — computed from the history as it
  is now (`learningStatus`), so it is never stale. It is the one place that says where the
  person *is*; every card says only what its own check-in had (KV-100). It also answers the
  live half of KV-100's question, when some check-ins could not be used: *"4 check-ins
  could not be used, so they are not counted."*
- **It stays through 3 of 3.** Comparisons start with the check-in *after* the third
  usable one, so at 3 of 3 nothing has been compared yet; the line says *"Margaret's usual
  is ready — 3 of 3 usable check-ins so far. The next check-in will be the first compared
  with it."* and goes away only once one has been. Nothing for a person with no check-ins,
  where the seed prompt is the page, and never on seeded data: the demo seeds twelve
  days, so a seeded store is always past it.
- **A card withheld because the baseline was learning is labelled "Too early to
  compare"**, not "Not enough to say". The owner's ticket said "Still learning"; review
  moved it, because the label is shown under the card's date for good and "still
  learning" is a claim about the app *now* — the failure KV-100 removed from the sentence
  beneath it. "Too early to compare" is a fact about that check-in, as "Looks normal" is.
  "Not enough to say" now heads two things: a check-in whose capture could not be used,
  and one only partly compared because a metric had no usual of its own (KV-87), whose
  summary and note say which. The label comes from the stored reason (KV-138's
  `withheld`, or an older record's summary); a card whose reason cannot be recovered keeps
  "Not enough to say". The drift line compares and quotes the labels, not just the flags.
- **The card counts "before it"**, the header "so far": *"(1 of 3 usable check-ins
  before it)"* under a header reading *"2 of 3 … so far"* is two counts of different
  things, said so, rather than resting on the word "then".

---

## Why the trend is a view of the baseline, not a second opinion (KV-4)

A card says whether one check-in looked different; what a caregiver cannot do by eye is see
the weeks around it. The dashboard draws one metric at a time — pulse, breathing rate or
HRV, chosen above the chart — over the window the latest usable check-in was scored
against, with that check-in marked and the usual it was compared with drawn behind it.

- **It draws what the scorer used, from the same code.** The points are
  `baselineWindow` of the check-ins before the latest, exported from `core/baseline` so the
  window has one definition; the line is `computeBaseline`'s mean for them, drawn only where
  `canBeCalledUsual` would let a rule quote it. So the chart never shows a usual the card
  below declined to use (KV-71), and its label is rounded the way the rules round, so it
  quotes the card's number. Where there is no usual yet it says so under the chart, per
  metric — HRV routinely has fewer readings than pulse — which is #17's constraint.
- **What is not a point says so.** A capture the scorer refused is left off — a point on a
  line has no "not being compared" beside it, the way its card does (KV-12) — and counted
  in a sentence. A check-in that did not measure the metric is a gap, never a zero. Seeded
  days are hollow, with a key, and counted: never plotted as if measured (KV-8).
- **What the chart spans, and what it counts, follow what is drawn** (review of #162). The
  title counts readings and check-ins apart — *"HRV, ms: 3 readings over the last 14
  check-ins."* — since they differ whenever a metric goes unmeasured, and says "at the latest
  check-in" only when the one reading is the latest's. "The last" and "the latest" are said
  only while no check-in in the stretch or after it was refused; otherwise the title counts
  *"5 check-ins that could be used"*, since the last 5 usable are not the last 5 (second
  review of #162). Refusals are counted from the first point drawn to the latest, so the
  number follows the metric on screen; a lone first point looks back to the check-in before
  it, since a first week of failed captures is exactly when the chart must not be silent. **A refusal newer than the latest point is said first**: the
  chart is read before the cards, and its newest point is then not their newest check-in.
- **The usual is still drawn when the latest check-in did not measure the metric**, though
  that check-in's card says it could not be compared (KV-87). Considered in review of #162
  and kept: the line is a fact about their history, not a comparison the chart is making,
  and the note under it says the latest was not measured — a missing reading is not drawn as
  one near the usual.
- **A band where nothing is flagged is drawn, and the scale never shrinks inside it**
  (KV-165). Scaled to the window alone, a calm fortnight (pulse 71 to 74 around 72, where
  nothing fires until about 3 bpm out) filled the plot top to bottom under a card saying "A
  normal day for them": the amber-versus-red argument, made in pixels. The band is where a
  reading falls with no comparison rule firing, built by `usualRangeOf` in `rules.ts` from
  the rules' own constants: the usual ± 2 of the floored spread for pulse and breathing, and
  for HRV, whose only rule is a drop, from 25% below the usual upward. There is none where
  the rules would not run.
  - **Labelled for what it is, not "usual"** (review of #168): *"pulse not flagged between
    67 and 75 bpm"*, *"HRV not flagged at 26 ms or above"*. The line already spends "usual"
    on the mean, and for HRV "usual" would call 500 ms typical. The numbers are rounded
    inward, so every one named fires nothing; rounded to nearest, the demo's key named 76 bpm
    while a card called 76 above usual.
  - **It is the latest's.** The latest point is inside exactly when no comparison rule fired
    on it. Every other day was scored against the check-ins before its own day, so its card
    can disagree with where it sits (seen on the demo). A note says so, with the count, only
    when a day on the chart actually disagrees; drawing a band per day would be noise.
  - **Quiet, with edges that can be seen.** The fill is background; its dashed
    `--color-muted` edges carry the contrast (over 6:1, where the fill alone was 1.12:1).
  - **The axis always reaches the whole band.** Before there is a usual it uses
    `narrowestRangeAround` the points (±4% for pulse and breathing, ±25% for HRV), so a
    baseline still being learned is not drawn louder than a mature one. Ticks are whole
    units, three to five where a step gives that, otherwise as many as keep three or more.
  - It is worked out from the same history as the usual line, so it does not settle #94,
    which is about the card's words and waits on a real card.
- **Severity is not plotted.** The flag is not a number; the metric is.
- **Placed by date**, so a gap in the check-ins shows as one (KV-154's stale usual, drawn).
  **One point a day** (KV-170): the day's latest reading, where the day is the one it was
  taken on, in its own zone. Placed by time alone, several readings on one day — a retake
  after a poor capture, a bad day checked twice — landed a pixel apart and drew as a
  near-vertical zig-zag, the day looking far more eventful than a day of one. The day's
  other readings are in the hover and the table, and a note says how many days had more
  than one. The usual, the band and the title still count every reading: the chart draws
  fewer points, not fewer check-ins. A reading with no local day — no zone, or one this
  device cannot read — is a day of its own, never merged into another on a guess.
  - **A day is a run, not a date** (review of #262): readings in time order on the same
    local date, one after another, so a trip west that goes 22nd, 21st, 22nd is three
    days in the order they were taken. Every count of days in the notes, and of seeded
    points in the legend, is of what is drawn. No day is seeded and measured at once,
    because no trend is: a person's records are picked by `recordsOf`, a seeded day is
    the demo's (KV-252), and the store refuses a record under the demo's id that is not
    seeded (review of #263).
  - **Weighed, and kept: the latest can hide a worse reading** (review of #262). A retake
    of 72 after an 85 draws as a calm 72, and the chart is read before the cards. The
    latest is drawn because it is what the cards lead with, and the 85 is not lost: its
    own card is below, with its own verdict, and the hover and the table list it. A
    whisker or a ring on such a day was considered and is not here; it would be the
    first mark on the chart that is not a reading or the usual.
  - **The axis still reaches every reading**, drawn or not, so a value the hover or the
    table quotes is on the scale beside it. The cost is headroom above the line on a day
    whose higher reading is hidden.
- **Shaped in `core/trend`, sentences included**, because the caregiver's own client (#42)
  needs the same series and will not run this renderer. So are the value axis
  (`axisTicks`) and every word and number on it: the reading's label, unit and rounding
  (`READING_LABEL`, `READING_UNIT`, `readingText` in `core/scoring`) are the card's readings
  row's too, so a chart never quotes 74.6 beside a card saying 75, or "breaths/min" beside
  "br/min" (review of #162). A date is shown in the zone it was taken through `knownZone`,
  which every such reader uses: an empty or unknown zone makes `Intl` throw, and the chart,
  drawn above the cards, would have taken them with it. The renderer only draws: a small
  hand-written SVG rather than a chart library, keeping the runtime dependencies at three
  (decided by the owner), with a hover readout and a table view of the same points. A
  fourth came later for something no hand could write: libsodium, for the sealed box
  KV-33 chose (KV-231).

---

## Why the answers may raise a flag on their own

Decided in KV-10: **a day can read `elevated` on the answers alone, with nothing wrong on
camera.** This is not the shortcut the section above rules out. That one is about a capture
that *failed*, where scoring the answers and calling the day `normal` would misstate what
was measured. This is about a capture that *worked* and saw nothing unusual.

Six of the thirty-six answer combinations do it today, and every one includes pain; five
of the six are pain with a meal skipped. A person in pain who has skipped a meal is having a day
worth a look whatever their pulse was, and the camera cannot see either. `elevated` means
"worth a look", not "something is wrong with their body", so a flag that rests on what they
said rather than on what was measured stays inside both lines the product does not cross:
it names no condition, and it is not an alert.

What made this a decision rather than an accident is that it is now pinned.
`core/tests/scoring.test.ts` lists the six combinations that flag, so a weight change that
adds or removes one fails a test and has to be argued for. The weights themselves are
still judgement (#22).

**Poor sleep weighs, lightly** (KV-91). Until then, "slept poorly" without pain produced
nothing at all: no severity and no line on the card. `poor-sleep` now fires at 0.05, and
that weight does two different things:

- **It adds no answers-only flag.** Without pain the answers reach 0.5 at most, so under
  0.1 it cannot; the six combinations above are still six.
- **It can tip a day the camera already has near the line.** The scorer sums every fired
  rule, camera ones included, so a day whose other rules sum to between 0.55 and 0.6
  becomes `elevated` when they also slept poorly — an HRV drop of about 46–49% against
  their usual, for instance. That is intended: a real drop plus a bad night is a better
  amber than the drop alone. A test pins the band, both that it exists and that nothing
  below it moves.

It also changes the card's headline on a day where it is the only thing that fired: "Broadly
normal, with one thing worth noting" rather than "A normal day for them", as any fired rule
does. The headline counts what the card lists — "two things", "three things" — since three
rules can fire under the threshold (KV-227).

That made *one* answer visible, not the question. "Slept well" and "slept ok" still fired
nothing, so a card with no sleep line could not tell them apart — or from a record written
before this rule existed. Making an answer visible by giving it a rule also gives it weight,
which is the wrong tool for the job.

**So every card now shows all four answers, apart from the rules** (KV-110): *"Answers:
mood all right · sleep badly · skipped meals no · pain no"*. The answers are shown whatever they
were; the fired rules below them say what counted. They are labels, not sentences: sentences
repeated the rule titles word for word on the cards that matter, and "they said" put words in
the mouth of seeded data nobody spoke. The values are the person's own choices from the
questions, with no "today" (the card's date says when), and a stored value the tables have no
words for reads "not recorded" rather than vanishing. `describeAnswers` in
`core/session/answers.ts` writes them, so the caregiver's client will say the same.

That leaves `poor-sleep` without the job it was added for. **It keeps its 0.05 on the case
above, not on visibility**: a bad night tips a camera day already within 0.05 of the
threshold, and cannot add an answers-only flag. `rules.ts` says so beside the weight. If that
case stops holding, the rule can go without hiding anything. `low-mood` and the meal rule never
had visibility as their reason: they were scoring rules from the start, and KV-10 decided
which answer combinations they may flag.

What this does not settle: that the camera finds it much harder to raise a flag than the
questions do. **No single camera rule flags a day except an HRV drop of half or more.** A
pulse or breathing rule carries half its peak the moment it fires at 2 standard deviations
— 0.225 for pulse, 0.20 for breathing — and caps at 0.45 and 0.40 at 4, in either direction
(KV-9). So one rate, however far out, cannot reach 0.6 alone. **Two camera rules together
can**: pulse and breathing each 3 standard deviations out sum to about 0.64, and a quarter
drop in HRV beside breathing at 3 to about 0.62. Both just past 2 sum to about 0.44, and do
not. `core/tests/scoring.test.ts` pins which camera-only days flag, so this paragraph and
the weights cannot drift apart silently. Whether one large vitals deviation should flag on
its own is the other half of the same balance; #9 answered only the direction, so the
magnitude question belongs with #22.

---

## Why the meal question asks about a skipped meal

Decided in KV-16. The question was *"Have you eaten today?"*, and "Not yet" fired
`not-eaten` at 0.30, the second-heaviest answer rule. At 8am "not yet" is breakfast still to
come; at 4pm it is a day without food. The rule could not tell them apart, so a morning
check-in carried a standing weight that had nothing to do with the person's day.

Two ways out were on the ticket: have the rule read the local hour and hold off before a
cutoff, or change the question so its answer means the same whenever it is asked. **The
question changed**: *"Have you skipped any meals since yesterday?"* A "no" at 8am and a "no"
at 4pm are the same fact, the rule stays a one-line read of an answer, and there is no
cutoff hour, which would have been one more tuned constant for #22 to defend. The context
sits where the person answering can see it rather than inside the scorer.

- **A new field, not a new meaning for the old one.** New check-ins store `skippedMeal`, and
  `skipped-meal` fires on `true`. A real check-in written before keeps `eatenToday`, and
  `not-eaten` still reads it: its verdict stands (KV-138), and "not yet" is not an answer to
  the new question, so it is never converted. `not-eaten` fires only on an explicit `false`
  (absent is not "no"), and never on a record that also carries `skippedMeal`: one question,
  one rule (review of #167). The type, `MealAnswer`, holds exactly one of the two.
- **A seeded day is read as the question asked now** (review of #167). It is generated data,
  and KV-103 already treats its verdict as a view of today's rules; the seed draws
  `skippedMeal` from the same number that drew `eatenToday`, so reading an old seeded record
  as `skippedMeal: !eatenToday` is exactly what a fresh seed writes. The store's `list` does
  it on the way out and never writes it back, so a demo seeded before KV-16 reads the same as
  one seeded since, rather than saying "Had not eaten yet" forever about nobody.
- **Weighed the same, 0.30 — kept, not re-argued.** The case for changing the question is
  that the old 0.30 often fired on nothing, so a skipped meal, a firmer fact, may deserve
  more. The weight stays because KV-10 decided which answer combinations may flag, and
  moving it would reopen that decision inside a wording change. Whether it should move is
  #22's, which owns the weights; until then the six combinations are the same six.
- **The card labels each record by the question it was asked**, with the button pressed:
  "skipped meals yes" or "skipped meals no" from KV-16 on, "eaten yes" or "eaten not yet"
  before it. Not "meals none skipped": nobody chose those words (review of #167).
- The process boundary requires `skippedMeal`: a check-in carrying only the old answer is
  rejected, not quietly converted.
- **`not-eaten` can go** once no real check-in from before KV-16 can be read: when every
  store in use has been started after it, or a migration has moved those records aside.
  Until then it is what keeps an old real card's verdict in its own words.

---

## Why Electron, and where the camera runs

The SmartSpectra SDK has no browser build. Supported targets are Android, Swift/iOS, C++
and Node/Electron, and the Node package binds a platform-specific native runtime through
`koffi` (FFI). A pure web app was therefore never available; Electron is the shortest path
that still lets the UI be written as a web app.

`externalizeDepsPlugin()` in `app/electron.vite.config.ts` keeps `@smartspectra/node-sdk`
out of the bundle. Bundling it breaks the native runtime lookup at require time. That line
is load-bearing. `app/tests/bundle.test.ts` builds the main process and the preload and holds
what each leaves to be loaded, since a new bundler can change that with no source edited.

**Vite 8 brought one** (KV-387): Rolldown and Oxc, in place of Rollup and esbuild. Three things
it did differently here:

- **It dropped `"use strict"`** from both, so code would have run as it never does in the
  tests: a write to a frozen object is ignored, not thrown. The configuration asks for strict
  mode, and the same test holds it.
- **It would put an empty object in the phone's page for any Node module asked for there**,
  where the call used to be left as it was, and fail. Nothing asks for one since libsodium
  0.9.0 (KV-391), and `caregiver/tests/shell.test.ts` holds that. 0.8.4 asked for Node's
  `crypto` where a browser has no secure random source. Run with no such source, both versions
  refuse to start: neither falls back to a weaker one.
- **It keeps comments** in the main process's file, which grew by about 145 kB for it. Left.

There are two copies of Rolldown in the tree. Vite's own builds both apps. electron-vite
brings an older one and calls it in one place, to read `electron.vite.config.ts` before the build
begins, so nothing it writes is in either app (read in electron-vite 6.0.0, review of #388).

### What the SDK actually emits

Recorded from a real capture (KV-1), because the reduction in `app/main/vitals.ts` was
written against the type definitions and got this wrong:

- **A metrics message carries whichever metrics were ready at that instant**, not all of
  them. Over one 60-second capture: 1309 messages carried breathing only, 118 cardio
  only, 90 both. Reading every vital off the final message therefore returns whatever
  that one happened to hold and silently drops the rest — which is exactly what the code
  did, and the scorer still found no reason to withhold, so nothing surfaced the loss.
- **Only the rate readings actually reported `stable` and `confidence`** —
  `cardio.pulseRate[]` and `breathing.rate[]`. The schema declares both on HRV too, but
  across that capture no HRV entry set either, so a rule keyed on "the last HRV the SDK
  marked stable" matched nothing. Note the limit of the evidence: a decoded message is a
  protobufjs instance whose proto3 defaults sit on the prototype, so "field absent" and
  "field present and zero" look identical unless you ask by own-property. Everything
  reading this stream has to ask that way, or a reading nobody took arrives as a
  confident zero.
- **Most of the stream is waveform, not rates.** Those 1517 messages held 53 pulse
  readings, 17 breathing rates and 30 HRV entries; the rest were trace points.
- **The first seconds of guidance are noise.** Every run so far — six of them, well lit
  and badly lit alike — emitted exactly 57 `kTooDark` hints between about 4s and 5s while
  the camera was still settling, and nothing after. Forwarding `validationStatus`
  straight to the person would tell them to turn on a light at the start of every
  check-in. #6 waits for a code to persist rather than ignoring a fixed opening window:
  exposure complaints have to hold for seconds before they are believed, framing advice
  only for a moment. A wall-clock window would have had to be calibrated against how long
  one particular camera takes to open, and would quietly stop working on a slower one.
- **It reports one code with each frame, `kOk` included**, 30 a second. Recorded in KV-234 from
  two captures of 64 and 90 seconds, by someone who sat too close and then moved. With more than
  one thing wrong it sent one of them for seconds at a time, and did not alternate from frame to
  frame. The most it changed in a second was four times.
- **The "too dark" burst is the camera's own doing, and not only at the start.** In the first
  it came 28 seconds in, as 57 reports again, in just under two seconds. At that moment the
  runtime logged that locking the exposure had collapsed the brightness, that the driver has no
  exposure lock, and that it went back to automatic. A shorter one, of 15, came later. The
  second had 57 again, 34 seconds in, with the same line in the log. So the picture can go
  nearly black under someone who has done nothing wrong.
- **The metrics arrive at different times.** In that capture the first breathing rate
  appeared at ~13s, the first pulse at ~20s, and the first HRV at ~34s. A 30-second
  capture can therefore end before HRV exists at all, which matters because HRV is the
  signal the scorer leans on hardest. The capture-length constants are not settled by one
  run on one person in one room; KV-63 owns that.

The reduction lives in `app/main/metrics.ts`, apart from the SDK plumbing, because
importing `@smartspectra/node-sdk` loads its native runtime through koffi at import time.
Splitting them keeps the reduction testable on any machine, including ones with no
runtime for their platform.

### Which advice the person is shown (KV-234)

`core/capture/guidance.ts` picks one line. It used to need one code without a break, and to
act only when a report came. Two problems reported in turn would have kept each other from ever
being said, and left whatever was on screen there. The screenshot that raised it, a nearly black
picture with "Sit back a little" under it, was most likely not that: a recorded capture did the
same while the camera darkened the picture itself, and the advice was still true. What that
capture did show was a line swapped for another for half a second, and back.

- **Each problem is timed on its own.** The SDK gives one code a frame, so another framing
  problem in between does not count against one. It is over once it has gone unreported for
  600 ms, even if the camera stalls and reports nothing: `app/main/advice-feed.ts` asks as time
  passes, and not only when the SDK speaks.
- **"Fine" takes back as much time as it was reported for**, so a shot that is mostly fine is
  left alone. Once a line is up its problem counts double, so one on the edge does not blink.
- **Exposure needs 3 s of being reported, and not 3 s since it first was.** Counted the second
  way, a burst was believed up to half a second after it had ended, and the recorded one was
  a frame short of that. It was 2.5 s until a burst of two seconds was recorded.
- **Until then the dark takes no line down, and helps none up.** Framing cannot be judged in it.
  A line can therefore outlast its problem by that long, if it was put right in the dark. Once
  believed, the dark comes before any framing advice, for the same reason.
- **Otherwise the line on screen stays until its problem is over**: one thing to do at a time.
  Between two framing problems there is no order, since which matters more is not known.
- **Time the app was held up is not silence.** Reports are timed as they reach the main process,
  not by the SDK's own timestamps: nothing says those share a clock with the timer that notices
  a silence. So no more than 200 ms passes between two calls, however late the second comes.

An earlier version looked back over a second and compared each problem's share of it. It took
four more tuned numbers, said the same of the recorded capture, and changed the line more often
on frames drawn at random, which are harsher than anyone moves. There, this one changes it about
once a minute. Both recorded captures are replayed in `core/tests/guidance.test.ts`. The second
ran on these rules: it said the room was dark while the light was off, and not during the
camera's own burst after it came on. *Left:* it is one person, one camera and one room.

### Capture stays in the main process (KV-1, settled on hardware)

The SDK's own docs note that `useCamera()` "captures in THIS process" and suggest the
renderer SDK's `useMediaStream()` for Electron. The renderer path emits a
`streamAvailable` `MediaStream`, so it looked like the only way to give the person a live
self-view — and framing is not a detail: the first two real captures produced **no
readings at all**, purely because the person could not see that their face was sitting at
the bottom of the frame. The SDK holds the webcam exclusively, so no second app can show
them either.

The cost of that path is the whole of *Why the API key lives in the main process*: the
renderer SDK is constructed with the key.

It turns out not to be a trade at all. The main-process SDK emits a `videoOutput` event
carrying each processed frame — the docs call it "mainly useful for the custom-input /
headless path", but it fires under `useCamera()`, confirmed by rendering those frames
live during a real capture. So the self-view can be fed from main, over the same kind of
one-way channel as `checkin:progress`, and the key never moves.

What that costs instead, now built in #3: frames are throttled to ten a second, sampled
down to 320px *as they are converted* — a full 1280×720 conversion followed by a resize
would be most of the work and all of it discarded, on the same loop that carries the
guidance — and encoded as JPEG by Electron's own `nativeImage`, on a one-way channel the
renderer can only listen to. It is display only — nothing writes
footage to disk, and the README's *no raw video is stored or transmitted* claim holds —
but it is the widest thing the bridge carries, and #29's Electron security baseline should
treat it as such. A pixel format the conversion does not handle costs the preview and
nothing else: the capture and its guidance carry on.

### How much to check before merging an Electron bump (KV-145)

CI launches Electron only on a bump of it, the SDK or koffi, and only far enough to load
the SDK's native runtime under it, on Linux with no window (KV-127). It also reports the
vendored Node and Chromium from `DEPS`, and fails when that Node is not the one
`tests/pins.test.ts` records, or when the binary it booted is not the pinned one. That
catches a runtime that no longer loads under the new Electron, on the runner's platform.
koffi is watched because the SDK takes it as a range, so it can move under an SDK that
did not, and a move of either is reported as needing the heavier level below whatever
Electron did: they are what a capture calls through (review of #266). It does not replace
the launch on the platform that ships, so every bump is launched before merging, and a
real capture is added only when its vendored Node or Chromium moved — read from the
installed binary, the artifact that ships, with `DEPS` at the two tags as a cross-check
(review of #153) — or on a minor or major release. The full check is expensive enough
that doing it on every patch would get it skipped on the one that mattered. Why each
level is enough:

- **A launch proves the SDK *loads*.** `app/main/index.ts` statically imports `./vitals`,
  which statically imports `@smartspectra/node-sdk`, whose import loads the native runtime
  through koffi — so a window on screen means it loaded. `app/tests/sdk-load.test.ts` pins
  both imports. **If either is ever deferred, the launch stops proving the load and the
  lighter level stops being enough**; that test fails first so the rule is revisited, not
  silently weakened.
- **The load does not depend on Node's version, for this stack.** koffi ships one
  Node-API binary per platform (`build/koffi/win32_x64/koffi.node`), stable across Node
  versions by design, and the SmartSpectra runtime beneath it is a plain shared library
  loaded over FFI, bound to no Node ABI. Electron's own module ABI
  (`process.versions.modules`, 150 on 45.x) is set by Electron and is not in `DEPS`. So
  `node_version` is not an ABI signal here. **If a non-Node-API native addon ever joins
  the tree, it becomes one**, and this rule must look at `process.versions.modules` too.
- **A capture proves what a launch cannot: the calls, and the frame path.** Only a capture
  calls into the SDK through koffi at run time, converts frames with Electron's
  `nativeImage`, and draws them in the renderer's preview. A `chromium_version` move puts
  the renderer end of that in question — the camera itself is opened by the SDK in main,
  not by Chromium.
- **A `node_version` move is a size signal, not an ABI one.** The point above settles that
  Node's version does not reach the SDK's load or its calls, which go through the same
  Node-API binary. But a patch that vendors a new Node is a larger release than one that
  does not, with more of Electron moved beside it — which is what a capture is for.
- **The frame path's own code is the gap, and it is accepted.** `nativeImage` is
  Electron's code, versioned by the tag rather than by `DEPS`, so a patch can change it
  with both versions identical, and the lighter level never reaches it: with no key there
  is no capture, and no frame is converted. It is accepted because of what a failure there
  costs — a frame the conversion cannot handle costs the preview and nothing else, as
  above, and the reading and its guidance carry on — and because the next real capture
  shows it. When a release's notes mention `nativeImage`, treat it as the heavier level.
- **A launch still catches what `DEPS` cannot see.** 44.4.3 → 44.4.4 changed 239 files
  with both versions byte-identical, one of them the `ready-to-show` fix behind KV-139.
  That is why the lighter level is a launch rather than nothing.
- **Every bump, at either level, runs `node app/scripts/page-network.ts`** (KV-294). The
  page's ways onto the network past its CSP are closed by Chromium's resolver rules and
  WebRTC policy, so whether they stay closed is Chromium's behaviour, which a bump can
  change, and nothing else re-checks it: the closure over TCP rests on Chromium resolving
  even an address it is given. The probe launches the built app on a scratch profile,
  tries each route it knows from the page, and exits 1 if any got out. It needs a window,
  so it is not in CI (review of #295).
- **At the heavier level, `npm run dist` is run too**, and the app it packs opened. It ends
  by reading the fuses back from that app (`app/scripts/fuses.ts`, review of #379): one that
  was never flipped builds and opens just the same, and a major is where they would move.

SDK bumps are outside these levels: every one gets a real capture, checked against the
privacy claims, because a release can change what a capture sends. 3.5.0 did change what one
*could* send (KV-385): read the new runtime's hosts, endpoints and upload messages against
the last one's too, since a capture shows only what this app's own requests set off.

**A bump whose notes name `safeStorage` is tried on a store the last version sealed.** One
that could not read it would lose a history with no check failing. Before 45 was taken, a
store sealed under 44.10.2 was opened under it, and then under 44 again (KV-377); and before
the asynchronous methods were (KV-378), one sealed by the synchronous ones, both ways too. On
Windows only, which is all that is packaged: the Keychain, and Linux's keyrings with the
`basic_text` and `unknown` cases `cipher.ts` allows for, seal by other code, and a build for
either needs the same trial there.

### No package runs a script when it is installed (KV-147)

Decided 2026-12-31. A package can have npm run a script of its own as it is installed, with
all that the person installing can do, before anything here has looked at it. **None may, on
any computer:** `.npmrc` has `ignore-scripts=true`.

The ticket began from the belief that npm 11 skips a script nobody has approved, which is
what its manual says. It does not. Tried on 11.19: it runs it and then warns that it is "not
yet covered", and only a package that is *denied* is skipped. npm 10, which Node 22 brings,
runs them all and says nothing. So they had been running, here and in CI, from the start.

Each of the packages that has one was read, and none needs it:

| Package | What its script does | Why it is not needed |
|---|---|---|
| `koffi`, under the SDK | Loads its prebuilt binary, and compiles one if that fails | It brings a binary for every platform the SDK runs on |
| `protobufjs`, under the SDK | Warns about how another package asks for it | It changes nothing |
| `esbuild` | Checks its binary, and fetches one if npm left it out | npm installs it as a package of its own |
| `electron-winstaller` | Copies one of its two 7-Zips | For Squirrel installers; ours is NSIS (KV-19) |
| `fsevents` | Compiles, on a Mac | It brings a binary |

A sixth, `@swc/core`, was used by nothing, and is gone. Installed both ways on Windows,
16,100 files and 16,098 were the same: the two that were missing are that copy of 7-Zip.
Without the scripts the installer builds, what it packs opens its window, and Electron loads
the SDK's runtime through koffi.

- **All off, and not a list of the denied.** npm's own list (`allowScripts`) is not read by
  npm 10, and a script that is new and on no list runs before any check of ours can see it.
- **What it costs is silence**, about a package that does need its script. So
  `tests/install-scripts.test.ts` holds each, the command npm would run for it and why it is not
  needed, and fails on another package or another command. koffi, without which the app does not
  start, is held to the script itself, so any change in it is read (review of #371), and is asked
  for its binary on each of the SDK's platforms and to load this computer's. In CI the test asks
  that none has run, and a change to `.npmrc` boots Electron with the SDK. *Left:* a script that
  changes under the same command in one of the others. The build shows it for esbuild and the
  tests for protobufjs; for the last two nothing does.
- **Our own hooks are off too**: npm passes over a `prebuild` or a `postinstall` of ours as
  quietly. There are none, and the same test keeps it so.
- *Not covered:* a package's code when it is used. The build runs vite, esbuild and
  electron-builder, and each could do as much (T9). Nor what someone installs elsewhere,
  with `npx` or `-g`.
- **Electron fetches its program the first time it is used**, by code of its own that npm has no
  part in, so this does not stop it. What it fetches, or finds in its cache, is held to the
  `checksums.json` in the package, and the package to the hash in the lockfile. A setting in the
  shell (`electron_use_remote_checksums`) would have it fetch the checksums too.

If one ever does need its script, that one alone can be run after each install, here and in CI,
with `npm rebuild <package> --ignore-scripts=false`. Tried on npm 11.19: it ran that package's and
no other's. The setting stays as it is.

### A known security problem is updated away, or judged (KV-375)

Decided 2027-01-01. `npm audit` listed 25 packages with one, two of them critical, and nothing
here had noticed. None was among what the apps or the relay need to run. They build, test and
lint, which is still someone's computer and CI (T9). Seventeen went with an update. The other
eight are one package and what it brings: electron-builder, whose newest release still asks
for the same.

- **What is left is judged by what the package does here.** `tar`, with 33 of them, unpacks
  the tools that make the installer, and electron-builder checks each against a checksum it
  carries. `minimatch` and `semver` read patterns and version numbers that are ours or
  electron-builder's own. The reasons are in `scripts/known-problems.ts`. `tar`'s rests on two
  settings, NSIS as the one target and `npmRebuild` off, and `app/tests/packaging.test.ts`
  holds both.
- **Each problem is read, and listed by its number.** At first a reason covered whatever came
  next in the same package (review of #376). One of `tar`'s 33 was already of another kind,
  about writing an archive, which the reason had not thought of. So a new one is open until
  someone has held the reason against it.
- **A reason covers only the copy electron-builder brings in.** The script follows the
  lockfile, and a copy that anything else can reach is not excused, since that is a use nobody
  judged.
- **A reason that excuses nothing any more is said, and fails nothing.** It excuses no problem
  that was not read, and failing would turn red the PR that fixed the last of them.
- **Not overridden.** npm can be told to install a newer `tar` under electron-builder than it
  asks for. That would try a major it was never built with, to fix what cannot be reached.
- **Each week, and on a PR that changes the lockfile.** Such a PR can bring a problem in, or a
  second way to a copy that was judged. On any other, a problem published that day would turn
  it red for something it did not do. *Left:* a PR that does change the lockfile can be red
  for one of those too.
- *Not covered:* a problem nobody has published, and anything npm does not install: Gradle's
  libraries, and the Chromium inside Electron beyond what is published against Electron
  itself. Electron is updated by hand (KV-145), and Dependabot offers only its newest major.

React moved with it, which Dependabot could not do alone. It never raises a `peerDependencies`
range, and a test wanted `ui/`'s to say exactly what the app's does. It now asks that `ui/`
takes the app's.

---

## Why `core/` has no framework imports

`core/` is plain TypeScript: no Electron, no React, no DOM. **ESLint enforces it** (KV-15):
`eslint.config.mjs` restricts `electron`, `react`, `react-dom`, `@renderer/*`, the
SmartSpectra SDK and **any import from `app/`** inside `core/**`, and `npm run lint` is
part of the check set the pre-commit hook and CI both run.

**And `core/` loads nothing dynamically** (KV-129). `no-restricted-imports` sees only static
forms, so `await import('@smartspectra/node-sdk')` or `require('electron')` walked past it:
lint green, and the suite needing hardware. Deferring the SDK's load is what someone reading
"it loads its native runtime at import time" might reach for, which is what made it the
likely accident. So `import()` and `import x = require()` are banned in `core/` in any
form, and `require()` and `createRequire()` by those names. That is simpler than listing
the banned packages a second time, and it covers a specifier no list could read, like
`import(name)`. `core/` never needed them.

**The guard is itself tested** (`tests/lint-boundary.test.ts`), because a linter bump that
quietly stopped the rule matching would pass lint with nothing to report. Each banned form is
linted at a virtual `core/` path; controls prove it is scoped to `core/` and that a file which
was never linted is not read as clean; and the resolved config is read back, so a group added
without a probe fails the build.

The last of those is the one that makes it a rule about direction rather than a list of
today's offenders. Banning the packages alone left the shortest route to them open: a
relative `../../app/main/metrics` is not any of the restricted names, and that module
imports the SDK, so a test touching the core file that imported it would need hardware.
It is also the likelier accident rather than the exotic one, because `@kinvue/core/*` is
a package name and `@renderer/*` a tsconfig alias, and `app/main` has neither — a
relative path is the only spelling available to someone who wants a type from it.
Type-only imports are restricted too — `import type` is erased and would not break the
suite, but a React type in a signature couples `core/` to the framework just as firmly,
and the next value import would then be a one-word change with nothing objecting.

It was enforced socially until then, which was the risk: the day it broke would be the
day the tests started needing a harness, and nothing would have announced it. The rule
buys two things.

**What the rule does not see:** a load spelled any other way. `require` and `createRequire`
are banned by name only (KV-129, above), so these all lint clean in `core/`:
`module.require('electron')`, `require.call(null, 'electron')`, `require` reached through
another name, `createRequire` imported under another name or called as
`m.createRequire(...)`, `process.getBuiltinModule(...)` and `process.dlopen`. That is the
honest edge of the guard: it catches someone adding a normal import, or reaching for the
usual dynamic one, which is the realistic case, not someone routing around it.

- **The rules are testable without a harness.** `npm test` runs in a plain node
  environment with no camera, no API key and no Electron. A suite that needed a window
  would not be run often enough to be worth having.
- **The scorer is portable.** If this ever becomes a phone app — which is the right shape
  for the real product, since the SDK has native iOS and Android SDKs — `core/` is the
  part that survives unchanged.

`core/session/store.ts` is the one exception: it imports `node:fs` and is main-process
only. It is kept in `core/` because it is a domain concern rather than an Electron one,
and the file says so at the top. Node built-ins are deliberately *not* restricted — the
rule bans frameworks and the SDK, not the platform — so that exception needs no carve-out
in the config. If `core/` is ever wanted in a browser, that is the line to revisit.

---

## Why the API key lives in the main process

`app/preload/index.ts` exposes named calls only, each on a channel of its own —
`listSessions`, `capture`, `submit` and the rest listed there — and deliberately no
generic `invoke(channel, ...)` passthrough. A generic
bridge hands the renderer the entire main process the moment any renderer code is
compromised, which for an app processing a person's physiological data is not a
theoretical concern worth accepting for the convenience.

The renderer additionally runs under a `default-src 'self'` CSP, so it cannot load remote
code or call out to a remote origin. Of what a CSP does not govern, WebRTC and DNS
prefetch reached the network from the built page when measured, and are closed in the
main process; every route tried is measured closed, which is not every route there is
(KV-294; #36's T8 says what is not covered).

**The Electron security baseline** (KV-29), before the app is packaged (#19) or networked
(Phase 5). The trust boundary is one decision, in `app/main/security.ts`, with no
Electron import so the plain suite tests it: *Kinvue's own page* is the built page at
`app://kinvue/index.html`, matched by protocol, host and path (KV-19; it was the built
`index.html`'s `file:` path until then), and in development the dev server's `http(s)`
origin. It is the only place the window may be and the only frame
IPC is answered for, and the window loads exactly the URL it is checked against. A dev
address that is not `http(s)` or a local file falls back to the built page and says so,
rather than matching on an opaque origin, which once made every URL without one "ours"
(review of #169).

**The dev boundary is deliberately looser.** It matches the whole dev-server origin, so
every path electron-vite serves is "ours", Vite's `/@fs/` route to files on disk included.
That is accepted because it is a developer's own machine running a developer's own server,
and nothing is packaged from it; the built app, which is what anyone else runs, is pinned to
one file. #19 replaced `file://` with `app://kinvue/` (*Packaging and distribution*); the
dev branch was re-read then and is unchanged — it is still the dev server's own origin, on
a developer's machine, and nothing is packaged from it.

Verified in the running
app, dev and built, by driving the page over a debugging port: the sandboxed preload
loads and IPC is answered; `require` and `process` are undefined; `window.open` returns
null; camera access is refused; and a page sent to another origin stays where it was.

Electron's security checklist, item by item:

| # | Item | Here |
|---|---|---|
| 1 | Only load secure content | Done: only the local page. There is no remote content to load. In development that page is a plain-`http` local origin, the looser case above. |
| 2 | No Node integration for remote content | Done: `nodeIntegration: false`. |
| 3 | Context isolation | Done: `contextIsolation: true`. |
| 4 | Process sandboxing | Done: `sandbox: true`, and `app.enableSandbox()` for any renderer that ever exists. The preload needs only `contextBridge` and `ipcRenderer`, and bundles the rest. A lint rule holds the window's security options to literals across `app/main/`, and `app/tests/security.test.ts` checks both are there, from the syntax tree. |
| 5 | Handle permission requests | Done: every request and every check is refused. The camera runs in main through the SDK, and the self-view reaches the page as pictures over IPC. |
| 6 | Keep `webSecurity` | Done: never turned off. |
| 7 | Content Security Policy | Done: `default-src 'self'` in `index.html`. `style-src` allows inline styles, which the charts' positioning uses. The routes past it that were measured to reach the network are closed in main (KV-294): Chromium resolves no name here (`resolverRules` in `app-page.ts`, set in `boot.ts`), which stops DNS prefetch and every WebRTC route over TCP, and every web contents sends WebRTC UDP only through a proxy, of which there is none. Measured from the built page before and after, by `app/scripts/page-network.ts`, run on every Electron bump; `app/tests/security.test.ts` holds both where they are set. A route nobody has found is not covered (T8). |
| 8 | No `allowRunningInsecureContent` | Done: never set. |
| 9 | No experimental features | Done: never set. |
| 10 | No `enableBlinkFeatures` | Done: never set. |
| 11 | `<webview>` without `allowpopups` | Not applicable: no `<webview>`, and `will-attach-webview` refuses one. |
| 12 | Verify `<webview>` options | Not applicable, as 11: none may be attached. |
| 13 | Limit navigation | Done: `will-navigate` (the main frame), `will-frame-navigate` (any frame) and `will-redirect` refuse anything not Kinvue's own page. A subframe is also refused by IPC and held by the CSP. |
| 14 | Limit new windows | Done: `setWindowOpenHandler` denies all. |
| 15 | No `shell.openExternal` on untrusted content | Done: one link out, Windows's camera privacy page for the setup screen (KV-19), through `openLink()` in `app/main/links.ts`, which takes a name from a fixed list and never an address from the page. A lint rule refuses `openExternal` and importing `shell` anywhere else in `app/main/`, and `tests/lint-main.test.ts` checks both fire (review of #193). |
| 16 | A current Electron | Done: pinned exactly, and each bump arrives alone and is launched before merge, with the page's network probe run on it (KV-131, KV-294; "How much to check before merging an Electron bump", KV-145). |
| 17 | Validate the IPC sender | Done: every handler is registered through `handle()`, which answers only the main frame (by identity, `event.sender.mainFrame`) of Kinvue's own page. A lint rule over all of `app/main/` refuses any other use of `ipcMain` (`handle`, `handleOnce`, `on`, `once`, a renamed import, `electron.ipcMain`), and `tests/lint-main.test.ts` checks it still fires. |
| 18 | Avoid `file://`, prefer a custom protocol | **Done (KV-19):** the built page is `app://kinvue/index.html`, registered as privileged (standard, secure), served from the built renderer and nothing else (`app/main/app-protocol.ts`), with the checks matching protocol, host and path rather than an origin Node cannot give it. Verified in the packaged app: the page cannot fetch `file://`, and a path climbing out of the renderer is a 404. |
| 19 | Electron fuses | **Done (KV-19)** on the packaged binary, read back from it at the end of every `npm run dist` (`app/scripts/fuses.ts`), which fails on one that is not as the configuration asks or that it does not know: run-as-node, `NODE_OPTIONS` and the inspector off; the app loaded only from its checked archive; cookies encrypted; no extra privileges for `file://`. The SDK's runtime sits outside that archive, which the check does not cover. A ninth, WebAssembly's trap handlers, is left as Electron ships it: electron-builder cannot set it, and it trades speed, not safety. |
| 20 | Do not expose Electron APIs to untrusted content | Done: the preload exposes named calls only (above), never `ipcRenderer` itself. |

**The SDK is a different matter, and this was wrong until a capture was measured.** The
claim here used to be that `enableTelemetry: false` made "no network calls of its own"
literally true. It does not. Every real capture opened an outbound TLS connection as the
session started — before any measurement existed — to an AWS-fronted endpoint, with
telemetry off; `cont-api.physiology.presagetech.com` is compiled into each platform runtime.
(KV-1 recorded it as `api.physiology…` by matching a substring: every occurrence in the
binary is prefixed `cont-`, `dev.cont-` or `test.cont-`, and there is one production host.) A
control process of the same shape without the SDK opened nothing, so it is the SDK.

**Measured properly since (KV-65), and most of it is reassuring.** Two Wireshark runs. The
first, two captures of different lengths, each from a fresh app launch:

| | 28s capture | 50s capture |
|---|---|---|
| Outbound | 55 kB | 66 kB |
| Inbound | ~2.05 MB | ~2.10 MB |
| TCP connections | 11 | 18 |
| Download connection, outbound | 34 kB | 28 kB |
| The other connections, outbound | 21 kB over 10 | 38 kB over 17 |
| **Per short connection** | **~2.1 kB** | **~2.2 kB** |

The last two rows are derived: total outbound less the download connection, over the
connections that are not it.

The second, one launch with two captures in it and then a third with Wi-Fi off — the run
that separates what happens per launch from what happens per capture. Frames are what
Wireshark counts; data is the TCP payload inside them; acknowledgements are frames that
carry no data at all:

| | Once, at launch | Capture A (40s) | Capture B (47s) |
|---|---|---|---|
| Connections | 3 | 12 | 14 |
| Outbound frames | 7.6 kB | 59.2 kB | 48.1 kB |
| of which data | 6.0 kB | 22.5 kB | 28.3 kB |
| of which acknowledgements | 0.8 kB | 34.0 kB | 16.6 kB |
| Inbound | 19 kB | 2.11 MB | 2.12 MB |

The video is not being uploaded. Fifty seconds of even heavily compressed 320px frames
would be megabytes; no capture in either run sent more than 66 kB of frames, and the most
data any capture sent was 28 kB. The traffic is overwhelmingly inbound, and **about 2 MB is
fetched at the start of every capture**, not once per launch: in the second run each capture
opened with its own ~2.03 MB download over a single connection lasting about half a second.
Only three small connections happen once per launch. Nothing crossed at all between the two
captures, while the questions were being answered, or after the second one ended.

**Why a capture cannot run offline — both candidates, per the SDK's own log.** With Wi-Fi
off, after two successful captures in the same launch, the third failed as
`kProcessingFailed` and the SDK logged, in this order: from `rest_api_client`, "Metrics
authorization failed. Status code: 0"; from `metric_gating_calculator`, "Authorization
server unavailable or returned error"; then, 1.5 seconds later, from `secure_model_loader`,
a cancelled load of `model_id=phasic-bp-inference`, followed by "Model load failed". So the
licence check gates measurement, and a model is loaded through a secure loader as each
capture starts — which is most likely what the per-capture 2 MB is. The log does not say
which of the two alone would have stopped the capture; it does show both in the path. For
the app that changes nothing, since either way a capture needs the network. For #36 it
means two obstacles to offline use rather than one: a model that is not kept between
captures, and an authorization that is never offline by design. `kProcessingFailed` (8)
still says nothing about the network, which is why the app decides from `net.isOnline()`
rather than from it (KV-104) — and on this run it named the connection correctly.

Nor does outbound scale like a stream of readings. During a capture the SDK opens a new TLS
connection every five seconds, plus a second series every fifteen whose requests run a
little larger — up to 4 kB of data — and none is held open: the longest connection in the
second run lasted under five seconds. In the first run the short connections stayed at about
2.1–2.2 kB each while the capture nearly doubled, which is what a fixed handshake plus a
small request looks like — a TLS 1.3 handshake alone is 1–2 kB client-side — and not what a
payload growing with the measurement looks like.

**The first run's 41 kB fixed term is acknowledgements.** Fitting its two points gives roughly
41 kB fixed plus 0.5 kB per second, and the fixed part is dominated by the download
connection. In the second run, 30.3 kB of that connection's 32.2 kB outbound was frames
carrying no data — the acknowledgements of 2 MB coming in — and the data it sent was 1.7 kB.
The same download at the next capture produced 14.4 kB outbound, 12.5 kB of it
acknowledgements. That is also why the first run's 34 kB to 28 kB drop on that connection
means nothing: it follows how a download happened to be acknowledged, not the capture.

**Those pings are a licence meter**, established from the runtime's own compiled-in
schema rather than by decrypting anything. This was read from 3.3.0's; what 3.5.0's adds is
below. The endpoints in its `smartspectra.dll` were `/v2/initialize`,
`/v2/metrics/authorize`, `/available-usage`, `/sync-usage` and
`/device_keys/{rotate,migrate}`, against one host, `cont-api.physiology.presagetech.com`.
Device identity is an ed25519 keypair. The graph carried a `usage_statistics_calculator`
and a `usage_sync_calculator`.

Its only upload-shaped message was:

```protobuf
package presage.physiology;
message UsageStatistics {
  utc_start_time_epoch
  utc_end_time_epoch
  map<string, MetricUsageStatistics> metrics   // { precision, out_freq, total_datapoints }
}
```

Counts, frequencies and timings — *how much* was measured per metric, never *what*. Every
other Presage protobuf in that runtime was local graph I/O: `Metrics`, `Trace`, `Insight`,
`StatusValue`, `RequestedMetrics`, the point and landmark types. None was shaped like a
request.

That is schema, not wire bytes, and the distinction is worth keeping: it establishes that
no measurement-upload schema exists in that binary, 3.3.0's, not that no such payload could
ever be built at runtime. It agrees with the traffic measurement from the other direction,
which is what makes it load-bearing.

**3.5.0's runtime does hold an upload, and Kinvue does not ask for what uses it** (KV-385).
Read the same way, from the strings in `smartspectra.dll`, it keeps every endpoint above and
the same `UsageStatistics`, and adds two things:

- **A "spot" path.** `SpotPreprocessedJsonCalculator`, `UploadPreprocessedSpotData` and
  `SpotMetricsRestCalculator` turn regions of the picture into numbers, upload them in
  chunks and poll for a result. The result is the new `PULSE_RATE_STRICT` and
  `BREATHING_RATE_STRICT`, measured by Presage rather than here. A new host,
  `medical.physiology.presagetech.com`, arrived with it.
- **SDK telemetry**, which 3.5.0's own types describe as session summaries and readiness
  reports. `enableTelemetry` is `false` here, as it was.

What keeps the first from running is which metrics are asked for. The runtime's own message
is that "strict and standard metrics cannot be requested in the same session", and Kinvue
asks for standard ones: breathing rate, pulse rate and HRV, each by name, in
`app/main/requested-metrics.ts`. It used to spread two lists the SDK keeps, which a release
could have added to with nothing here edited, and which also asked for an arterial pressure
trace nothing here read (review of #386). `app/tests/sdk-requests.test.ts` fails if anything
else in the app opens a session or asks for a metric. Presage's public pages say nothing of
the strict metrics or what they send, so this rests on the runtime's strings and, like the
rest of this section, not on decrypted traffic.

**An 81-second reading on 3.5.0 was recorded, and the position holds.** Not with Wireshark:
the connections Windows lists were read about twice a second, with the bytes the whole
computer sent and received.

- **38 connections, every one to `cont-api.physiology.presagetech.com`.** None to the
  `medical` host, whose addresses were looked up beforehand and watched for. None was opened
  once the reading had ended.
- **The whole computer sent 223 kB and received 2.6 MB** during it, whatever else was running
  included. Video would be megabytes. The 2 MB download at the start is still there.
- **More connections than KV-65 saw**: 14 in a 47-second capture then, and about 24 in the
  first 47 seconds here. Beside the one every five seconds is now a second about as often,
  where it was every fifteen. Around each, the computer sent a median of 2.9 kB, its own
  background included, against 2.1–2.2 kB per connection before: more requests of the same
  size, not a payload growing with the reading. What the extra ones carry is not known, nor
  whether the SDK or Presage's server changed, since 3.3.0 was not recorded the same way.

That reading still asked by the SDK's two lists. **Two more, 90 seconds each, asked for the
three by name**: 34 connections and 33, again all to `cont-api`, 19 of them in the first 47
seconds both times, and 252 kB and 304 kB sent by the whole computer from opening Kinvue to
closing it. Pulse and breathing came back in both, and HRV in the second. So the shorter list
can return all three; HRV missing from a reading is usual on this machine with either.

The limit of the method: a connection shorter than half a second, to an address not known
beforehand, could have been missed.

So the position is: the app writes and reads check-ins locally and uploads none of them, the
frames are processed on this machine and are not sent, a licence meter reports session times
and per-metric datapoint counts, and the capture cannot run offline. **From 3.5.0 the part
about the frames holds only while no `*_STRICT` metric is asked for**: for those, data drawn
from them is uploaded (KV-385, above). *When* the meter reports is only partly known: a
complete `UsageStatistics` carries the session's end time, so it can only be sent at or
after the end, and what the connections opened every few seconds *during* a capture carry —
quota polls, incremental syncs, keepalives — is not established. Phase 4 and 5 plan around
all of this, so it belongs in #36 rather than being discovered when sync is designed. (#32
decided what Kinvue itself sends to a viewer, under *What leaves the device*; the SDK's own
traffic was never in its gift.)

Intercepting the TLS with a proxy has not been tried, and whether the native runtime would
accept a proxy's certificate is unknown. It is the direct test of the gap above — what the
bytes are, not what the schema permits — and it is deferred rather than dismissed: two
independent lines of evidence are enough for the plan as it stands. If the gap ever matters
more than it does now, a proxy run or an answer from Presage is how it closes.

In development the key can come from `.env`, read at startup by `app/main/env.ts` and
only when the app is not packaged. It is deliberately not named with one of
electron-vite's `VITE_` prefixes: prefixed variables are replaced into the bundle at build
time, so the convenient-looking fix would write the key into `app/out/main` in plain text
and ship it. Reading it at runtime keeps it out of every built file.

**Which key a capture uses is `keySource`'s** (`app/main/api-key.ts`, KV-19). A
development build takes `SMARTSPECTRA_API_KEY` when it is set, and the key the setup screen
stored otherwise, so that screen works in development too. A packaged build takes only the
stored key and ignores the variable on purpose: one left in its environment could
otherwise override the key the dashboard replaces, or quietly meter another account
(review of #192). How the stored key is kept is *Packaging and distribution*, below.

**Vitals originate in the main process and nowhere else.** `capture` returns the reading
for display along with a `captureId`; `submit` takes that id, never the numbers. The
renderer can show a measurement but cannot hand one back, so a renderer bug cannot score
and store vitals that no camera produced. Everything else the renderer sends is validated
at runtime in `core/session/validate.ts` and rejected rather than repaired, because
whatever gets past that line is written into the permanent history — and, once remote
access exists, into someone else's view of it.

The held reading carries two more things the renderer cannot talk main out of. It belongs
to the person it was taken for, so a stale selection in the UI cannot file one person's
reading against another's baseline. And it expires: answers describe how someone is now,
so a reading left waiting past `PENDING_CAPTURE_TTL_MS` cannot be stored alongside answers
given later, which are kept without it (KV-347). Both are enforced in `core/session/checkin.ts`, which holds that state and is
tested without a camera or an Electron harness; `app/main` only wires it to IPC.

---

## Why a failed capture is still a check-in

A camera reading that produced nothing is a fact about the day, and the history has to
carry it (KV-7). The alternative — discarding it — makes a day the person sat down for
look exactly like a day they did not, and nobody can tell the two apart afterwards.

So an unusable capture goes through the questions like any other and is stored with
`insufficient-signal` as its verdict. The answers were still given; what is missing is the
measurement, and the card says which.

This matters more the further away the caregiver is. From the same room, a failed capture
is visible — someone watched it happen. From three hours away, a discarded one is
indistinguishable from silence, which the next section is about.

**The failures that are not this.** No API key — or a key the service rejects — is setup;
a camera another application is holding is hardware; and an SDK failure a lost connection
could explain, on a device that was offline when the capture started, is the connection
(KV-104). None is about the person, and each says so in its own words rather than arriving as
a raw error string. The first two are not stored as a check-in; the third is, once the
questions are answered (KV-347, below). `core/capture/failure.ts` tells them
apart by a tag carried inside the message, because an Error crossing IPC keeps nothing
else. The tag is also what keeps a *rejected* key from being reported as a busy camera: the
SDK only discovers it at session start, so it arrives on the same path as a real camera
fault and is told apart by the SDK's own error code, not by the call site guessing.

**A failure with no tag names no cause, and advises no retry** (KV-80). Every SDK call sits
inside a path that decides what its failure says, and every one that touches the camera or the
service is tagged with its own sentence. Setting the SDK up — the constructor and the event
registrations, before anything has asked for the camera — is mapped separately
(`setupFailure`): an account code says the app is not set up, and anything else stays
untagged, since naming the camera there would name a device nobody had opened. So what reaches
`unknown` on the capture screen is a fault inside the app: its own code, a tag that belongs to
the questions screen, or the SDK failing to be set up. None of that is the camera, and none of
it is cleared by trying again.

It used to say "Something went wrong with the camera. Trying again is worth a go." — a
confident wrong cause to the person being filmed, and wrong advice beside it. It now says that
something went wrong inside the app, that nothing is wrong on their side, and that whoever set
it up may need to look. A cause belongs in its own tagged entry, never in the one for having
none. A setup failure also tears the constructed session down, since the SDK warns that
`destroy()` owns process-global state and an undestroyed session could fail the next capture.

**A stop is the one rejection that does not cross IPC as a rejection** (KV-89). Electron logs
every rejection from an `ipcMain.handle` handler as "Error occurred in handler" with a stack
trace, so pressing Stop — the one thing the capture screen invites — printed ten lines of
fault, directly beneath the `[capture] camera release` line #86 added so a stuck camera would
be visible, on the path where that line is likeliest to matter. `checkin:capture` therefore
resolves a cancellation as a value (`app/shared/capture-reply.ts`) and the preload turns it
back into a rejection carrying the same tag, so the screen classifies it exactly as before —
though the rejection is a bare `Error` now, not Electron's `Error invoking remote method …`
wrapping. Only cancellation: every other capture failure is a fault and still reaches the log as one.
Making every failure a value would change the contract of every handler and hide the faults
the log exists for; what `app/main` logs, and where, is still #86's open question. The module
sits in `app/shared/`, not `core/`: it exists because of how Electron logs a handler, which is
not a domain concern, and `core/` is meant for clients that have no `ipcMain` (#38).

Being offline does not make every failure the connection. Only the codes a connection could
produce are relabelled; a camera held by a video call is still the camera, offline or not,
because naming the connection over it would send someone to reconnect only to be told about
the camera on the next try. And a capture the SDK fails outright after measuring something is
not stored on any path, offline or not — that has not changed.

**An offline capture that measured nothing is kept, and says it was the connection** (KV-347).
KV-104 made it a failure, since "the camera ran but no reading came out of it" named the wrong
cause. That argued for a different card, not for losing the day, and the day was lost: the
person had sat down, and as the capture failed they were never asked the questions. It now hands
back its empty vitals with `noReading: 'offline'` beside them, whether it ran to its ceiling or
the SDK failed at once, which is how the one offline machine measured behaved (`keptOffline`).
The person is told it was the connection and not how they sat, and is offered the questions
first, since another try gains nothing until it is back.

**Except as a retake of a good reading**, which it does not replace: it says nothing against the
one before it, so there it is still a failure, and that reading waits for its answers. The
dashboard keeps it on screen through any retake that fails or is stopped. It used to be dropped
from there as the retake began, though main still held it.

**A reading too old for its answers is dropped, and the answers are kept** (KV-347). It is a
timer, and none of the failures above: the camera measured well, they answered, and a clock ran
out. The TTL is right — a reading must not be stored beside answers about a different moment —
but "these two cannot be one check-in" is not "neither exists". So the check-in is stored with
no reading and `noReading: 'expired'`. How long the camera ran is kept, since it did run.

- **While it waits on the dashboard, it says once it is too old**, and offers a new reading or
  the questions without it. Somebody already answering is not interrupted: they have done the
  part that is left, and it is kept whichever they would have chosen. They are told once it is
  saved, and that another reading can be taken.
- **Answers that came too late are dated by when they were given**, in the zone they were given
  in, and the record says so with `datedBy: 'answers'`. It is apart from `noReading`, which says
  why there is no reading: an offline capture answered an hour later has its own reason, and is
  dated by the answers all the same.

**Neither counts as a reading anywhere.** Both are `nothing-measured` to the scorer, so they
feed no baseline and no rule, and are counted with the refused check-ins. `noReading` changes
one sentence, the card's:

| `noReading` | What the card says |
|---|---|
| `offline` | *"The computer was offline when a reading was tried, and one needs the internet, so this check-in is not being compared."* |
| `expired` | *"Too long passed between the reading and these answers to keep the two together, so only the answers were kept and this check-in is not being compared."* |

It is a field of its own and not two more values of `withheld`: a widened field makes an older
reader refuse the record, and with it the history (KV-181), where one it does not know is left
behind. For the same reason its value is checked only as text: a reason a later version adds is
read as if there were none, and the card falls back on the camera's sentence. It is shared, or
a viewer's card would blame the camera. A phone from before it shows the sentence it was sent,
because the rules version is newer than its own.

**What is still not kept.** A reading nobody answered for: nothing says that whoever sat there
meant it as a check-in, or that they did not walk away from it, and the answers are what a day
with no reading would be made of. "Not now" is the same choice, made with a button. And a
capture that failed for any other reason: the key, the camera, the service.

---

## Why a day with no check-in is said, and not scored (KV-346)

Decided and built 2026-12-29, the first half of #44. From the same room a skipped check-in is
obvious; from far away it is silence, which is easily taken for a quiet day. So the dashboard
and the caregiver's phone say when it has been **longer than usual since the last check-in**.

- **Usual is this person's own**, as everything else here is. The rule (`core/session/gap.ts`)
  takes the last 14 gaps between the days they checked in on, and calls usual the number of
  days that covers all but one in ten of them. Somebody who checks in twice a week has not
  missed the days between, and one stay in hospital does not hide the next fortnight. Under six
  gaps, a week of check-in days, it says nothing. All three numbers are judgement, not evidence.
- **It is said of ordinary skipped days, and that is the trade** (review of #348). For somebody
  who checks in daily and whose habit never changes, one skipped day is enough. Simulated over
  200,000 days each: skipping one day in fifty at random, it begins about once in 53 days; one
  in ten, once in 18; one in two, once in 21. The most is once in ten days, for exactly every
  tenth day skipped. Asking for a day more than usual would all but silence it, once in 180 days
  for one in ten, and a daily person's whole day without a check-in, which is what #44 is about,
  would go unsaid. What makes it bearable is that it is a plain sentence with its own numbers,
  and not a notice. If caregivers learn to pass over it, this is the first number to change.
- **Only once a whole day has gone by.** It counts calendar days where the person is, never
  hours: today is not over, so a check-in due today is not late. A sentence that came at noon
  because they are usually done by ten would be the real-time alert this is not (#43).
- **It gives its numbers**: how many days, what is usual, and how often that held.
- **A fact about the days, never about the person.** It is no verdict, has no severity or
  colour, and neither the scorer nor the baseline reads it. No word of it says *missed*, *late*
  or *should*: a skipped day is not a failure of theirs, and the dashboard is read at the
  computer they check in at. It guesses at no reason.
- **A capture the camera could not use counts as a check-in.** They sat down for it.
- **An invented day counts for nothing**, so the demo never says it.
- **A record with no zone it can read ends the count**, since which day it was is not known.

**The phone says it only when it could know.** The relay has to have answered, with nothing
missing or held aside, and it is judged as of that answer: with no signal, the phone already
says that there may be newer. How many days it has been is counted from now all the same, since
it stands beside a date and the answer can be days old when the app is come back to (review of
#348). Even then a check-in nobody took and one that was not sent look the same from there, so
it says both, with a computer switched off as an example and not as the only cause. A person's
line in the list, too short for that, says that none since has *reached this phone*.

**Neither app says it over a check-in that was deleted, as far as it knows of one.** They did
check in, and deleting it is their own (KV-31). The phone says nothing when the last check-in to
come was deleted since. The dashboard says nothing when any was deleted after the last one here
was taken, until the next: when a deleted check-in was taken is not kept (KV-21), so it could be
the one that ended the gap. Without that, somebody who checked in and then deleted it would read
on their own screen, a moment later, that they were off their pattern.

*Its limits:*

- **It does not know weekdays.** For somebody who checks in only from Monday to Friday, three
  days is usual, so a missed Wednesday is not said until Saturday. Learning a weekly pattern
  needs more weeks than it has reason to wait for.
- **After a second long gap in fourteen, the longer one is usual** until it is far enough back.
- **A phone never learns of a check-in deleted before it was sent** (T12), so it can say this
  though they did check in. It is not told, and nor is the caregiver: the words allow for one
  that was not sent, and do not say that one can be deleted.
- **On the dashboard, deleting an old check-in quiets it too**, until the next one is taken.
- **On a phone, usual starts from the check-ins the share began with** (KV-32): up to 14 usable
  ones before the latest, so it can speak within days of pairing. Where there were fewer, it is
  quiet until there are enough.
- **Some days are counted as having none when the person did sit down**: a reading nobody
  answered for, and a capture that failed for any reason but the connection (above, KV-347).
- **The history counts the days between check-ins and says no more of them.** Whether an earlier
  gap was a long one is not said once it is over.

*Seen outside the tests:* the built app over a scratch history, and the phone's screens in a
browser over a real relay, answering and then stopped. Not seen on a phone, in the Android app,
or with a screen reader.

---

## Why a JSON file and not SQLite

One record per person per day. At that size a single JSON file is not a compromise — it is
the correct amount of machinery, and it avoids rebuilding a native module against
Electron's ABI, which is a genuine way to lose an afternoon.

Writes go through a temp file and a rename, so a crash mid-write cannot truncate the
history. Losing one day's check-in is recoverable; losing the baseline that every
comparison depends on is not.

**The temp file is flushed to the disk before it is renamed** (KV-223, `replaceFile` in
`core/session/replace.ts`). A crash of the app never needed that; a power cut does. A file
system may record the rename before the text it names, so an unflushed write could come back
from a power cut as `sessions.json` empty or full of zeros — and an empty file is read as a
first run, which is the silent-empty outcome the rest of this section refuses. Flushed
first, the worst a power cut leaves is the history as it was before that write. The key
file and the relay's file are written the same way. This is from how NTFS and ext4 order
the two, not from a power cut staged on hardware.

**After the rename the folder is flushed too, where a folder can be** (review of #247). A
rename lost to a power cut is the earlier file, complete — one check-in gone for a write
that added one, but for a write that took something out, a check-in deleted or a viewer's
sharing ended at the relay, the earlier file is the one that still holds it. Windows has no
flush for a folder, so there that gap stays: a removal made in the moments before a power
cut can come back. A write that fails removes its temp file, which holds everything the
file would have under a name nothing else reads or expires. And a history set aside
(`moveAside`) has its copy flushed before the original is removed, since that copy is the
only one there will be.

**No earlier copy of the history is kept beside it** (decided in KV-223). With the flush,
the app's own writes cannot produce the empty file a copy would be there for. And a copy
would still hold a check-in the caregiver had just deleted (KV-21), until the next write
replaced it — "removed" said on screen and not yet true on disk. A zero-byte file is
therefore still read as a first run, as below: there is nothing beside it to prefer, and a
set-aside file beside it means the caregiver already chose to start again.

**A file that exists and cannot be parsed is refused, not recovered from.** `read` raises
`UnreadableStoreError`, and because `append` is read-modify-write, that refusal is what
keeps the history intact: a read answering "empty" for a file it could not parse would push
one record onto nothing and rename that over the original — losing everything on the one
path where the app already knew something was wrong. It is also the
reassuring-and-wrong direction this product avoids everywhere else. Someone with months of
check-ins would be shown none, with nothing to say anything was amiss.

The cost is real and worth stating plainly: this is **fatal to reads and writes both**, so
until a new history is started no history can be shown and no new check-in can be stored.
`submit` reads history before scoring, so a corrupt file is discovered *after* the capture
ran and the questions were answered — which is why the error is tagged `store-unreadable`
rather than left to classify as `unknown`, whose copy invites a retry that cannot succeed.
Two cases are deliberately not refused: a **missing** file, which is the ordinary first run,
and a **zero-byte** file, which is the one corruption holding no history to protect.
**The way out is the caregiver's choice, and it keeps the bytes** (KV-98). The dashboard
offers *Start a new history* under the store's sentence, for an unreadable file only. It
sets the file aside beside itself as `sessions.json.unreadable-<local date>` and names where
it went. Setting aside is an exclusive copy followed by removing the original, not a rename:
`rename` silently replaces whatever is at its destination, and the copy fails instead, so an
earlier set-aside file can never be overwritten (`-2`, `-3` for more the same day). A plain
note, `sessions.json.unreadable-README.txt`, is written beside them once, so they still mean
something after the notice on screen is gone.

It is never automatic — code that quietly set a file aside would be the silent-empty
fallback this section rejects — and it re-checks at the press: a file that has become
readable since the error was shown is left where it is, and the dashboard says so. A press
that fails leaves the button on screen, since the history is no less unreadable than before.
Three cases get no button. A file that cannot be opened at all (`UnreachableStoreError`,
KV-95), because whatever holds it may hold it against a move too. That reasoning is right
for a file another program has open, which does clear by itself; it is not right for a broken
permission — `EACCES` after a restore, say — which does not, and whose only pointer is the
sentence's "its permissions may need checking". If that turns up in practice it wants its own
tag and a way out; it is not assumed away here. A history written by a
**newer version** of the app (`NewerStoreError`), because it is a whole history rather than a
broken one: set aside, it would be stranded, since the newer version installed again would
find no file and start from nothing. And anything untagged. The set-aside file is not
offered back; it is left for someone technical to look at.

**An older build refuses a newer file outright, and there is no migration path.** The
file's `version` is read, not decoration: a version this code does not write is refused
with a message naming both. That makes bumping `FILE_VERSION` a one-way door — anyone who
downgrades afterwards is locked out of their own history until they install the newer
version again. The dashboard says so, and deliberately offers no *Start a new history* for
it (KV-98): the file is whole, and the newer version reads it as it is.
That is the deliberate choice, on the grounds that misreading a newer file as though it
were this one is the quieter and worse failure, but it is a real contract and the cost
lands on a person, not a developer. KV-30 decided there is no migration that rewrites
records: each record now says its own format, and a history holding one in a format this
build does not know is refused the same way as a newer file — see *What a record carries on
its own*.

`SessionStore` is an interface for exactly one reason: it is the seam to swap when the
size assumption stops holding.

How the file is protected at rest — encrypted with the operating system's key, the two
ways it can fail to open, and what it does not cover — is decided under *Planning for
remote access*, in *The check-in device's own data at rest (KV-175)*, beside the threat
rows it answers.

---

## Why the demo history is seeded, and why it is labelled

The product compares a reading against weeks of that person's own history, and a new
install has none. To develop the dashboard with a baseline behind it — and to show it to
anyone — the app can seed an invented fortnight for one persona, with real captures
stacked on top.

This is a shortcut, and the response to a shortcut is to disclose it rather than disguise
it. Every seeded record carries `seeded: true`, `SessionCard` renders that label, and
seeding only happens when someone asks for it. Anyone who finds a hidden fake baseline
learns not to trust the real numbers either.

The label has to cover the verdict as well as the records, because until KV-18 (below) the
dashboard recorded every check-in against the demo persona, so a real capture taken after
seeding was compared with the invented fortnight — which clears `MIN_BASELINE_SESSIONS` on
its own. That card's vitals are real. Nothing else about it would distinguish "HRV is 41%
below their usual" computed from measurements from the same sentence computed from numbers
nobody measured.

So the baseline carries how many of its sessions were seeded and the assessment carries
that count, which `seededBaselineDisclosure` turns into a sentence wherever the card makes
a claim resting on them — a verdict, or a withheld verdict whose fired rules still quote
"their usual". An unusable capture compared nothing with anything and says nothing. The
count is what is stored rather than the prose, so the wording can be corrected without
rescoring history, and a record written before the count existed reports that instead of
reading as "none": absent is unknown, not zero (KV-53).

The alternative was to drop seeded records from a real session's baseline, which is
cleaner in principle. It was rejected when seeded records held no verdict of their own, on
the grounds that the fortnight then existed *only* to be a baseline for a real capture, and
removing it from that role would leave the dashboard with nothing scored to develop against.

**KV-103 weakened that argument, and the conclusion survives it.** Seeded days now carry
verdicts of their own, so excluding them from a real capture's baseline would no longer
leave the dashboard empty — twelve scored demo cards would remain. What it would still lose
is a real capture on the demo persona being compared at all: that capture's baseline would
be empty, so it would read "not yet enough history to compare this check-in" for its first
three check-ins, and
the one verdict built on live readings would stop being demonstrable. That is the cost the
disclosure exists to make acceptable.

**KV-18 re-takes it, and pays that cost.** With more than one person on a computer, the
demo becomes a person of its own that never takes a reading, and seeded days are read as
its days rather than a real person's (*More than one person on a computer*, below). So a
real reading taken after that is never compared with invented days, and its first
readings say "not yet enough history", as a new person's should. The disclosure stays: a
card already stored carries its seeded count and keeps its verdict (KV-138), so it keeps
its sentence.

**No seeded day is allowed near `elevated`** (KV-101). The demo is what someone new to the
product sees, and an amber card on invented data is exactly the wrong first impression.
That used to hold by luck: across 2000 seeds, 18.4% of fortnights had an elevated day, and
the shipped seed's worst sat 0.03 below the line. Now a day whose rules sum to
`DEMO_DAY_CEILING` (0.5) or more is drawn again, so it holds for every fortnight seeded
from now on, whatever the seed. The ceiling is below the threshold on purpose: the redraw is
judged by the scorer at seeding time, but the verdict by whichever scorer shows it later,
and a 0.1 margin is what lets a demo seeded today survive a weight change tomorrow.
Narrowing the demo's answer odds was measured too, and only halved the rate — the camera
readings alone push some days over.

**Seeding again replaces the demo's days** (KV-113). `demo:seed` adds a fortnight only
while the demo has no day, so an install that seeded once kept that fortnight for good:
its dates, the generator it was drawn by (a demo seeded before KV-101 keeps a worst day
0.03 below the line), or part of one a failed write left before KV-228. *Seed the demo
again*, on the demo's own days, puts a fortnight drawn now in their place, in one write
(`reseedDemo`). It is the one call that deletes without asking, so the store holds it to
seeded days both ways: it refuses, changing nothing, unless every day coming in is seeded
and under the demo's own id, and every day the demo has is seeded too. The demo takes no
reading (`admits`), so that last check is for a file the store did not write; it is what
keeps a measured check-in out of reach. It also refuses unless every new day goes in: one
turned away, by a tombstone only a hand-written file could hold or a repeat in the batch,
would leave the demo fewer days than it had, said as seeded again (review of #264). Every
seeded day goes, whatever id it was written under, since `ownerOf` reads them all as the
demo's, and none leaves a tombstone, as `remove` leaves none for one.

Because it does not ask, the button sits with the demo's heading rather than among the
deletions, which do, and says beside it which days it replaces. Its ids come back as
other days, so a card's open deletion is tied to the record, not the id, and closes when
another day takes it. The caregiver chooses it; nothing reseeds an old demo for them, so
`core/tests/seed.test.ts` still re-scores the fortnight installs already hold.

**One limit, accepted.** The ceiling does more than stop amber cards: it stops signals
*stacking*. No seeded day fires three rules (excluding `poor-sleep`), and poor sleep with
pain never appears beside anything else, since 0.45 plus the lightest other rule is
already over 0.5. So the demo shows at most two signals on a day — about one such day a
fortnight counting `poor-sleep`, about one in three fortnights without it — and never the
near-miss that sums several just under the threshold. The full combination the app exists
to catch was already off limits — it would be `elevated` — and the demo's job is
unremarkable weeks, so that cost is accepted rather than engineered around; a real
capture is where the summing shows.

**Seeded verdicts are computed when shown, not stored** (KV-103). `withSeededVerdicts`
scores each seeded record as the dashboard renders it, the way `submit` scores a real
check-in — against the records before it, never itself — so the fortnight reads as a
fortnight: three days still learning their normal, the rest compared. A real check-in's
verdict is stored because it is a fact about a day and is never redone. A seeded record's
verdict is a view of the current rules: stored, it would go stale the first time a weight
moved, and the demo would go on showing a scorer the app no longer has. Scoring on display
also reaches installs that seeded before this existed, with no migration. Until KV-103 the
dashboard the seeding exists to populate showed twelve cards saying "Not enough to say".

A seeded card carries no seeded-baseline disclosure; its own label already says what it
is. The sentence exists for a real capture compared against invented days, which otherwise
looks measured, and repeating it on every demo card would bury that one.

Seeding still does not solve the underlying problem, which is that a genuine install says
"not enough to say" for its first few check-ins. That is a product question (KV-17), and
seeded data must never be the answer to it. A labelled verdict on a demo persona is a
demonstration of the dashboard; it is not a reading of anyone, and the label is what keeps
those two apart.

---

## More than one person on a computer (KV-18)

Decided 2026-10-16 with the owner. `personId` has run through the records, the store and
the IPC surface from the start, and the scorer and the trend already keep each person's
history to themselves; what was missing is everything around it. The dashboard is wired to
one person, `demo-margaret`, whose name is the demo's even where the check-ins are real.

- **A household, not a round.** One check-in computer may hold several people who live
  together — a couple, a parent and a grown child at home. Not an aide's laptop carried
  from client to client: that would put several households' readings on a device that is
  none of theirs, and KV-31 places every decision about sharing at the person's own
  device. The aide with six clients would be the caregiver app's case (#34, #42), where
  one viewer follows many people, each on their own computer — and since KV-35 it is
  outside the scope the design is built for, behind its tripwires 1 and 2.
- **People are kept in the history file, with their check-ins.** Each has an id, a name
  and when they were added, in `sessions.json` beside the records, so a name is sealed
  as the check-ins are (KV-175) and written in the same single write. A person added here
  gets a random UUID as their id (KV-30), so the *id* names nobody; the name is the
  person's own, held in the file and never sent (KV-32's table, below). (Review of #199:
  this used to read "the file names nobody", which stopped being true the moment it held a
  name.)
- **The file moves to version 2, and a version-1 file is upgraded as it is read.** Today
  `read` refuses any version but its own as unreadable — the error for which the
  dashboard offers *Start a new history*, which sets the history aside (KV-98). So
  version 2's reader takes a version-1 file as well: its people are made from the ids its
  real records carry (seeded days are the demo's, below), and it is written back as
  version 2 at once, in one write, with every record as it was — at once, because the
  upgrade makes each person's key (below), and a key made on every read until some later
  write would be a different key each time. Nothing is set aside and no record changes; a
  build from before reads a version-2 file as newer and leaves it alone (KV-13). (Review
  of #199.) **When that write cannot be made** — a full disk, a read-only volume, a
  backup agent holding the file — the read still answers, from the upgrade in memory, with
  keys kept for that run; every read tries the write again, and the first that lands
  saves them. Failing the read instead hid a whole, readable history behind an error no
  button answers (review of #200). The failure is logged once a run, not on every read.
- **A name is how the screens tell people apart, so two cannot share one.** The buttons a
  person picks themselves from must not read the same, so the rule is about how a name
  *reads*, not its bytes (review of #199): stored trimmed and in Unicode NFC; refused if
  it holds a control or invisible character (a zero-width space reads as nothing); from 1
  to 40 characters, a number as every other cap in the store is, sized for the path's
  18px text (KV-20); and unique on the computer once compared case-folded. So "Ann" and
  "ann " are one name, "José" is one name however its accent was typed, and "Ann" with a
  zero-width space is refused. Renaming changes no check-in. **The joiners are not
  invisible here** (review of #200): Persian names are spelled with a zero-width
  non-joiner and several Indic scripts carry a joiner inside a letter, so refusing every
  format character refused those names outright. Every other format character still is,
  the tag characters among them; a joiner at either end of a name joins nothing and is
  refused; and names are compared without their joiners, since between Latin letters a
  joiner draws nothing (second review of #200). **Folded, not only lowered:** upper-case
  first, so "Straße" and "STRASSE" are one name, and Turkish "Aydın" and "Aydin" are one
  too, which on a button they nearly are; a few scripts' special cases in full Unicode
  folding are the limit. The demo's id is never a person on the list (review of #200).
- **A name read from the file that does not hold is read as none,** not a reason to
  refuse the file (second review of #200). The rule can move between builds without
  anyone touching the file — a newer ICU counting an emoji's characters differently, a
  case mapping, a character newly refused — and refusing the whole history for it left
  the caregiver with no readings, no export and no button. The id says whose check-ins
  are whose, never the name, so a name that does not hold, or that an earlier person on
  the list has, is read as null and the setup screen asks for it again. A malformed id,
  key or time is still refused whole.
- **"More than one person" means more than one who takes readings.** The demo person
  (below) is never one of them, so an install that has only ever seeded the demo beside
  one real person is a one-person install: nothing is asked before a reading, and sharing
  is not withheld for it. Every rule here that counts people counts these. (Review of
  #199: counted plainly, every install that once pressed *Seed demo* read as shared.)
- **They say who they are before every reading.** With more than one person, *Take a
  reading* opens "Who is taking the reading?", a large button per name, sized and focused
  as the rest of the path is (KV-20); the camera opens after a name is pressed. Their
  name is on the capture and question screens, so a reading taken as the wrong person is
  visible while it can still be stopped. With one person, nothing is asked and nothing
  changes. Never the person the dashboard happens to show: a reading filed against
  whoever was looked at last is one in the wrong baseline, and nobody would notice.
- **However many names, the list scrolls down, never sideways.** No cap on people: a
  household decides its own size. The names are one column of 64px buttons, as the
  answers are, under the heading that takes focus, so the first name is one Tab away; past
  what fits, the page scrolls down. KV-20's measurement is repeated for this screen when
  it is built — 200% zoom at the window's narrowest (880px), six names — and nothing may
  run off the side (review of #199).
- **A reading stays with the person it was taken as.** One taken as the wrong person is
  deleted (KV-21), not moved: moving it would change two baselines and every verdict
  compared against them, without a sign on either card.
- **Baselines never mix.** Every comparison in the product rests on it, so it is a test,
  not a property assumed: two people's histories interleaved in one file score exactly
  as each would alone, and a trend draws only its own person.
- **The dashboard shows one person at a time,** chosen at the top, with the export,
  restore and delete panel acting on that person (KV-21's controls are already per
  person). It is the caregiver's view; who takes a reading is still asked at the button.
- **Each person also has a key, which tells one person from another across computers.**
  An id is not enough for that: `demo-margaret` is the same on every install that ever
  ran the demo (below), so household A's export, restored on B's computer, would land in
  B's real person's history and baseline without a word (review of #199) — KV-21 already
  treats an id that repeats across installs as dangerous, for seeded days. So each real
  person carries a random UUID key, made when they are added — for the history already
  here, when its file is upgraded. The demo has none: it is never exported. The key is
  never shown and never leaves the device except in its person's export, and a restore
  matches by it.
- **Deleting a person deletes them, and they stay deleted.** Offered beside an export
  first, as deleting a whole history is (KV-21); then their name and every check-in go,
  in one write. KV-21's tombstones are per record, and there was none for a person, so a
  restored export would have brought back the one thing deleting a person is about: their
  name, on an empty person (review of #199). So deleting a person also leaves a **person
  tombstone** — their key, and when — with no name. A restore whose key has one is
  refused whole: "These check-ins were deleted on this computer on 3 October, with their
  person, and stay deleted." KV-21's sentence, *this cannot be undone, not even by
  restoring an export*, stays true.
- **A restored history brings its person — matched by key, never by id.** An export
  carries the person's key and name with the records (the export container's version
  moves). Restoring it: **the same key here** is the same person, and KV-21's restore runs
  as it does now; **no person with that key or that id** adds them under that name, which
  can be changed, and a name already taken here is asked for again rather than merged; a
  **tombstoned key** is refused, as above. **The same id under a different key** is
  another person who happens to share an id — a `demo-margaret` from another household —
  and is refused as someone else's, never merged into the one here. **An export from
  before keys** can only be matched by id, which for `demo-margaret` cannot tell this
  household from another. It is still this household's own backup in the usual case, so it
  is not refused: before anything is written, the screen names the person it would go
  into and asks — "This file is from before Kinvue could tell people apart. Restore it
  into Ann's check-ins only if they are Ann's." — and nothing is written unless that is
  confirmed.
- **The history already here is a real person's.** Its id, `demo-margaret`, is kept —
  rewriting it would rewrite every record (KV-30) — but "Margaret" is the demo's name,
  not theirs: when a history holds real check-ins under it and no name has been given,
  the app asks once whose they are.
- **The demo becomes its own person, under an id of its own.** `DEMO_PERSON_ID` moves
  from `demo-margaret`, which stays the real person's, to a new fixed id used only for the
  demo; seeding, and the check that refuses to seed twice, use that id (review of #199:
  left pointing at `demo-margaret`, the check would read the real person's history, and
  seeding would write invented days into it). It is for seeing the dashboard with a
  baseline behind it, and it is never offered at *Who is taking the reading?*.
- **Seeded days are read as the demo's, and nothing is rewritten.** Days seeded before
  this sit under `demo-margaret`. Moving them would rewrite records, which KV-30 rules
  out — the reason the bullet above keeps the id (review of #199). Instead the store reads
  them the way it already reads a seeded day from before KV-16 (`asAskedNow`): any record
  with `seeded: true` is listed as the demo person's, on the way out, and never written
  back. So a real person's baseline stops counting them from then on, with the file as it
  was. **The share set asks the same question the same way** (KV-236): it reads whose a
  record is through `ownerOf`, not off `personId`, so how far back a new viewer's history
  reaches — the date the person is shown when they approve — is the same whether it is
  handed the store's list or the file's records as stored. It is the privacy boundary
  (KV-37), and must not depend on which list its caller happened to have.
  **Everything that picks a person's records asks it through one helper, `recordsOf`**
  (KV-252): the store, the lifecycle, the share set, the trend and both status lines; and
  `presentAll` groups each card's earlier check-ins by `ownerOf` (review of #263). None of
  them rests on a comment saying which list it takes. The trend's and the usual-reach
  line's counts of "some seeded among measured" went with it. A seeded day is the demo's,
  and the store refuses a record under the demo's id that is not seeded (review of #263),
  so a trend, or a usual, is all seeded or not at all; only fixtures that stored seeded
  days under a real id kept those counts alive. Should a file the store did not write hold
  a mixed one anyway, the chart's note does not say every point is seeded and the
  usual-reach line says nothing, rather than call a part-seeded usual measured. A card's
  own seeded disclosure (KV-53) stays: it reads what a card scored before KV-18 stored of
  its usual.
  **What a seeded day can still decide is one thing: where an older card's usual began**
  (review of #251). A card scored before KV-18 may have had demo days in its usual, and the share reaches as
  far back as that card's usual did, not as far as today's rules would take it. Its stored
  span stands where it has one. Where it has none, the reach is worked out from the card's
  own counts: of the check-ins it was compared with, the ones that were not seeded were
  this person's most recent, and the share begins at the first of those. Without that,
  today's window would fill the demo days' places with older real check-ins, and a viewer
  would be sent weeks behind the usual its card quotes — more than was agreed to (KV-32).
- **This re-takes KV-53's decision, and accepts its cost** (review of #199). *Why the demo
  history is seeded* weighed keeping invented days out of a real reading's baseline and
  kept them in, so a real capture on the demo persona could be compared at all. With the
  demo a person of its own that never takes a reading, that capture no longer happens: a
  real person's first readings say "not yet enough history" until `MIN_BASELINE_SESSIONS`
  of their own, which is the truth, and the one verdict built on live readings against a
  seeded usual is no longer demonstrable. **The disclosure is not retired.** A card's
  seeded count is stored on it and its verdict stands (KV-53, KV-138), so every card
  already stored keeps its sentence; only readings taken after this carry none. That
  section says so.
- ***Start a new history* is now the household's, and says so** (KV-98, review of #199).
  One file holds everyone, so a file that cannot be read is everyone's history that cannot
  be read, and setting it aside sets aside every person's check-ins and their names
  together — still nothing deleted, all of it kept in the renamed file. That cannot be
  made per person while there is one file; what can change is the sentence. It cannot
  name them — the names are in the file it cannot read — so it says whose instead: "This
  sets aside everyone's check-ins on this computer, and their names, in the old file, and
  starts an empty history for everyone." Said whether or not there was more than one
  person, since an unreadable file cannot say how many there were.
- **The demo is the one person who can come back.** Deleting it deletes its days, but a
  seeded day leaves no tombstone (KV-21) and the demo has no key for a person tombstone to
  hold, so *Seed demo* makes it again. That is deliberate: it is about nobody.
- **Many-to-many, from the device's side.** Each person has their own viewers, and one
  viewer may follow several people — every share approved by that person, at the
  device, on its own (KV-31, #40, #42). Nothing built here assumes one person per
  computer or one viewer per person. **Each share is a key pair of its own** (KV-286,
  review of #287): the relay holds viewers by their keys and knows no person, so a
  caregiver following two people on one computer pairs twice, and their app (#42) makes
  a key pair for each, and tells them apart by the label it keeps for each.
- **A viewer names the people they follow themselves.** The name stays on the computer,
  so a viewer following several people needs another way to tell them apart (review of
  #199). It is the viewer's own label, given in their app when the share is paired —
  "Mum", "Mr Patel on Tuesdays" — and kept there, as a contact's name is on a phone. That
  answers what KV-30 left to #42 ("how it says whose it is"), and it is the more private
  answer: the person's name never travels, and two viewers may call them different things.
- **Until the sharing screen has a lock of each person's own (#40; #36's T2), sharing is
  not offered on a computer with more than one person who takes readings.** KV-31 already
  says that whoever is at the device has its authority, and on a shared computer that
  includes the other people in the household, acting for each other. The demo does not
  count (above), so a one-person install with the demo seeded shares as any other.

Built in two parts. First the store: version 2 and the upgrade as read, the people list
with keys, the name rule, the existing history asked its name, the demo's own id, and
seeded days read as the demo's. Then the screens and what crosses a file: *Who is taking
the reading?*, the switcher, deleting a person with its tombstone, restore matched by
key, and *Start a new history*'s sentence.

**Part one, built** (`core/session/people.ts`, `store.ts`; the setup screen's
`NameField`):

- **The upgrade, checked on a copy of a real version-1 history** — sealed, 17 check-ins
  under `demo-margaret`: one person made, unnamed; every check-in theirs; named on the
  setup screen, and the name there after a restart. Its seeded days, where it has any, are
  the demo's from the first read, and nothing on disk moves.
- **The name rule counts characters as drawn** — grapheme clusters, not code units or
  code points: NFC leaves "q" and an accent as two code points, which is one character on
  the button.
- **Who takes readings is the first person on the list,** until part two asks before each
  reading; main refuses a reading for anyone not on the list, the demo included.
- **The demo is shown when chosen at the top,** or when there is nobody else; seeding
  shows it. It is under `kinvue-demo` from now on.
- **A people list that cannot be read asks for no name:** the dashboard says what is
  wrong, and a reading does not start, rather than adding a second person over a list
  nobody could read.

**After review of #200:**

- **One reload is shown: the latest.** Which person is shown is chosen in one place,
  read when a reload runs, and set with the check-ins it loaded. Two reloads answering out
  of order once put a real person's check-ins under the demo's heading.
- **The demo's heading says it is the demo first:** "The demo: Margaret's invented
  check-ins". A real person may be called Margaret too, and the two must not differ by a
  word in brackets; the demo's line no longer claims no reading is taken under that name.
- **Restore is not offered into the demo:** every export would be refused there as
  someone else's, read just after seeding, when the demo is what is shown.
- **The setup screen says *before the next reading* to a history,** and *the first* only
  where nothing has been taken. It is shown until someone is named, not once.
- **A second person is refused until part two:** the screens show the first on the list,
  so one added after would never be seen. Refused by the store, in the same turn of its
  queue as the write, so two at once cannot both find the list empty.
- **Only the latest reload says it failed** (second review of #200): one a later reload
  has answered since stays quiet, rather than standing an error, and perhaps *Start a new
  history*, over the screen the later one drew. A switch whose reload fails falls back to
  what is shown, so no later reload carries it out unasked.
- **"The first reading" is said from the person's own check-ins as last seen,** never
  from the demo's or from a list still loading; not yet known reads "the next".
- **Main refuses a restore into the demo,** whatever the screens offer.

**Part two, built in three PRs.** First, more than one person (`WhoIsReading.tsx`,
`App.tsx`):

- **A second person can be added,** from *Add a person* under *People on this
  computer*, under the same name rule. The refusal above is gone with the reason for it:
  the screens now show whoever is chosen, and ask who takes each reading. The section
  sits with the history, below *Take a reading*, not beside it: adding and renaming are
  the caregiver's, and *Take a reading* starts the cared-for person's path (review of
  #203).
- **Who is taking the reading?** opens from *Take a reading* when more than one person
  takes readings, and never otherwise. One full-width 64px row per name, the size of an
  answer (`PERSON_CHOICE`, shared with the questions so the two cannot drift); the
  heading takes focus and nothing is focused before it; the demo is never on it. The
  reading is filed under the name pressed, not the person the dashboard was showing,
  and the dashboard moves to them so the card lands among their check-ins. *Try the
  camera again* retakes as the same person, without asking again. **Windows is asked
  about the camera before the names, not after** (review of #203): asked after, a name
  pressed with the camera off was dropped on the setup screen, and the dashboard drew
  for a moment between the names and the capture, taking focus under whoever it had
  been showing. Every way a reading starts goes through one function, so its guards
  hold for each.
- **Their name is on the capture and the questions** where more than one person takes
  readings: "Reading for Ann" after the capture's heading, and ", for Ann" in each
  question's place in the four, which the heading is described by, so it is read with
  every question. With one person, neither screen changes.
- **The switcher lists everyone, then the demo,** when there is more than one to choose
  from. The choice is a person's id (or the demo's), read when a reload runs, so #200's
  rule holds between two people as it did between a person and the demo: the latest
  reload is shown, and a failed switch falls back to what is shown.
- **The person shown can be renamed from the dashboard;** the demo never can. The rename
  holds whom it renames from the moment it opens, and its label says so; switching to
  someone else closes it. Read as it saved, it renamed whoever the switcher had moved to
  (review of #203).
- **One state says who a reading is for,** feeding both the name on the screens and the
  person its answers are stored under, so the two cannot drift apart.
- **"The first reading"** on the setup screen is said when nobody here has taken one, by
  the store's count of every record (`roster()`), never by which people the caregiver
  happened to look at (review of #203). A seeded day never counts.
- **Who is unnamed is asked before anyone's reading,** not only the reader's. Today an
  unnamed person comes only from a history from before KV-18 or a name this build could
  not hold, each one person on their own; restore by key, the third PR, can bring one in
  beside others, and decides there whether it must be scoped to the reader.
- **Not yet measured:** KV-20's 200% zoom check on the names screen (880px, six names).
  The tests hold it to one column of full-width rows; the measurement itself is by hand.

Second, deleting a person (`store.removePerson`, `ConfirmPersonRemoval.tsx`):

- **Version 3, for one new list:** `removedPeople`, a key and a time for each person
  deleted here, checked field by field as it is read, as `removed` is — on a version-1
  file too, before its upgrade writes it back (review of #206). A version-2 file is read
  as version 3 that has deleted nobody, with nothing written on reading. **The version
  says what the file holds** (review of #206): 3 only once `removedPeople` is there, 2
  until then, as `removed` is absent until the first deletion. So a build that knows only
  2 refuses exactly the files that would mislead it — one that has deleted someone, read
  past the record that keeps them deleted (KV-13) — and goes on reading every household's
  that never deleted anyone, so rolling back loses nothing there. The cost, taken on
  purpose: each later change of format decides afresh which earlier version it still
  writes. Only the inner number moved, as it did for version 2, so the envelope's
  `version` (KV-175) stays 2.
- **Deleting a person is one write:** their name, every check-in of theirs (each leaving
  KV-21's tombstone), when they were last exported, and a person tombstone of their key,
  their id and when — no name, nothing of what they said. (The id since the review of
  #207: see below.) Seeded days written under their
  id before KV-18 are the demo's and stay. *People on this computer* offers it for the
  person shown, beside *Rename*, through a confirm step that names them and their count
  of check-ins, says it cannot be undone, not even by restoring an export, offers an
  export first, and says what stays. *Keep them* has the focus. The demo is never
  offered: its days go from the history panel, as any history's do.
- **A reading held for them goes too.** The store refuses a check-in for anyone not on
  the list, decided in the same turn as the write (`append`'s `onlyIfListed`, which every
  check-in is stored through): a reading the questions were put off for, answered after
  its person was deleted, would otherwise have added them back unnamed under a new key.
  A look at the list in main beforehand, as this first did, left a gap a deletion could
  land in, in the one layer with no tests (review of #206). The dashboard drops such a
  reading as the deletion lands.
- **Deleting the only person keeps the dashboard,** empty, with the sentence saying who
  went — not the first-run screen in its place with no word of what just happened. A
  reading from there asks for a name first, as any would with nobody here (review of
  #206).
- **One shell for confirming a deletion** (`ConfirmDeletion.tsx`): deleting check-ins and
  deleting a person say different things in it, and share its buttons, its export and
  its focus, so a change to how a deletion is confirmed reaches both (review of #206).
- **What landed is said as landed, whatever the reload after it does** (KV-235). A save, a
  deletion, a restore or a rename is followed by a reload, and a reload that fails is a
  stale list, not a failed write. The shell runs what follows a deletion outside the
  handler that says "could not be deleted", so no caller can put a reload inside it. The
  dashboard then says what landed, that the list could not be reloaded, and why
  (`staleText`) — its own cause for each store failure, since the store's sentence for a
  failed read ends "Nothing has been changed", which is true of the read and false of the
  write before it. *Reload the list* is offered under it, because the cards shown are from
  before the write: a deleted one is still drawn, with its Delete still live.
- ***Start a new history* says it is the household's:** "This sets aside everyone's
  check-ins on this computer, and their names, in the old file, and starts an empty
  history for everyone", and its notice says the old file kept everyone's check-ins and
  names.

Third, restore matched by key (`whoseExport`, `store.restore`), which finishes KV-18:

- **An export says whose it is.** Export version 2 adds `person: { key, name }`; the key
  leaves the device here and nowhere else. Only someone on the list is exported: the demo
  has no key. Version 1 is still read.
- **Its suggested name says whose it is too** (KV-209):
  `kinvue-history-Ann-2026-10-05.json`, so two people exported on one day are not offered
  one name in one folder. The name stays in its own script; Windows' reserved characters,
  control characters and spaces become hyphens, and it is cut between characters at 60
  bytes of UTF-8, short of the 255 a whole file name may take. Someone not yet named, or a
  name with nothing a file name can hold, gets the day alone. **A protected export never
  says whose** (decided by the owner in #210): a passphrase covers everything inside the
  file, the name included, but not the file's own name, and whoever chose one chose
  privacy. So it keeps `kinvue-history-2026-10-05-protected.json`, and two on one day are
  offered one name, the cost taken. The save dialog asks before replacing a file on Linux
  as well, where Electron asks only when told to, so that offer replaces nothing
  unasked. The history panel says whose it is the same way:
  "Ann's history", "Delete all of Ann's check-ins…", the demo's days for the demo.
- **Restore is the household's, not the shown person's.** The file says whose it is, so
  *Restore from an export* takes no person, is offered whoever is shown — the demo
  included, which reverses the two bullets above that kept restore away from the demo:
  they were about a restore that went into whoever was shown — and the dashboard moves to
  whoever the file went into.
- **Whose, decided before anything is merged** (`whoseExport`), in the order decided
  above: a key with a person tombstone here is refused ("…deleted on this computer on 3
  October, with their person, and stay deleted"); a key a person here has is theirs, and
  KV-21's merge runs as it did; an id a person here has under another key is someone
  else's, never merged; neither is someone new, added in the same write as their
  check-ins, under the file's id, key and name. A name already used here, or one this
  build cannot hold, is not merged: they are added without one, and named under *People
  on this computer* or on the setup screen before the next reading.
- **An export from before keys is matched by its id,** the only handle it gives, in this
  order (review of #207):
  - **a person deleted here** is refused, as a keyed export of them is. So the person
    tombstone keeps their id beside their key: without it, a backup made before keys and
    restored after the deletion put them back on the list under a fresh key, the one
    thing the tombstone exists to stop. An id names nobody, and KV-21's tombstones
    already carry one per check-in; the tombstones written before this carry none, and
    read as they are.
  - **nobody here with its id** — a backup brought to a new computer — restores as
    someone new, with a fresh key and no name, **asking nothing.** Asked, "only if they
    are not already here" was true whatever was pressed, and taught a yes for the time it
    matters.
  - **someone here with its id** is the time it matters — perhaps this household's own
    backup, perhaps another household's `demo-margaret` — so nothing is written until the
    screen has asked "This file is from before Kinvue could tell people apart. Restore it
    into Ann's check-ins only if they are Ann's." and been told yes. *Cancel* has the
    focus, and says so when pressed. Someone unnamed is named as the screen can find
    them: "the person on this computer who has not been named yet".
- **The file waiting for that answer is held as a protected one is** (review of #207):
  in main, bound to the page that asked, dropped when that page navigates or closes, and
  answered only from it (`unconfirmedRestores`, beside `protectedRestores`, tested as it
  is). A protected export arrives there already opened, so this is what keeps its
  plaintext from outliving the question. Starting any restore lets go of anything held
  first, so a dialog cancelled, or a file that is no export, leaves nothing behind.
- **Keys are compared in one case.** Read in either, as `randomUUID` writes lower and a
  hand edit may not: compared exactly, an upper-cased key slipped past the tombstone and
  came back under its file's name (review of #207).
- **A key here under another id is its own reason,** not "someone else's": the someone-
  else sentence now says only what is true of every way to it.
- **Protected exports move to container version 3,** so they stay above every plain
  export, as they have been since KV-175: the plain export reaching 2 would otherwise have
  shared their number. Version 2 is still opened; what is inside is an export from before
  keys. A test opens one made by the build before this.
- **Who is unnamed is still asked before anyone's reading** (the question #203 left
  here). A restore is now how an unnamed person can arrive beside others, and asking
  straight away — the dashboard stays, saying what the restore did and offering to name
  them; a reading asks first — costs one name, once, against a reading filed under nobody.
  Scoping it to whoever sits down would let readings go on while someone's check-ins sat
  under no name. So it stays the household's.
- **A file claiming the demo's id is refused as unreadable,** before it could add a person
  the history file would then refuse to hold.

---

## The cared-for person's path, sized for them (KV-20)

Decided 2026-10-13 with the owner; reviewed in #196. The dashboard is read by the
caregiver, at a desk. Four things are not: *Take a reading*, the capture, the card that
says what a reading measured, and the four questions. Those are walked by the older adult,
who may not see well and may not have a steady hand — so they are the screens where size,
contrast, focus and what is read aloud decide whether the check-in happens at all.

- **The path, not two screens.** The ticket named the capture and the questions; the
  button that starts a reading and the card between camera and questions are on the same
  walk, so they are sized the same. The sizes are written once, in
  `components/person.ts`, so one screen cannot drift from the next. The rest of the
  dashboard is the caregiver's and is not resized, but two changes reach it: the focus
  ring, which is everywhere, and `--color-unknown`, which is also a card's "Not enough to
  say" (review of #196).
- **Large, not the minimum.** No text under 18px; no control under 48px tall; an answer
  64px tall with 20px text. WCAG's AA target (24px) is for every reader; this is for one.
  *Not now* and *Stop* were small underlined links and are now buttons like the rest: a
  target too small to hit on purpose is one hit by accident. Checked at 200% zoom at the
  window's narrowest (880px): nothing runs off the side. The tests hold every line of
  text on the path to a size of 18px or more, set on it or above it — not merely to no
  small size, which a line with no size at all passed at 16px (review of #196).
- **Contrast, measured from the theme.** Every colour that text is drawn in clears 4.5:1
  on both surfaces. `--color-unknown` did not — 3.7:1 for "Nothing was measured" — and is
  lighter now. Controls were outlined in `--color-line`, 1.3:1, which is a card's edge and
  made a button read as text; they have `--color-control` (3:1 or more). The amber of
  `--color-elevated`, the one colour that carries meaning, is over 10:1, and *Finish* at
  half opacity while it says *Saving…* still clears 4.5:1. The tests read the numbers out
  of `ui/theme.css`, so a token changed later is measured, not trusted.
- **Never colour alone.** A card's verdict is a word as well as a colour (unchanged, and
  kept). A chosen answer was its outline and a heavier weight; it now carries a tick as
  well, and says `aria-pressed` to a screen reader.
- **Toggle buttons, not radio buttons** (review of #196). One answer of three is what a
  radio group is for: it is one tab stop, says "1 of 3", and moves by arrow key. But a
  radio is chosen *as the arrow lands on it*, and these answers move the person on as
  soon as one is chosen — so the first arrow press would answer the question and open the
  next. Radios that did not move on would need a *Next* press on every question, a step
  more for the reader this path is for. And nothing here may start chosen: a question
  nobody answered is not an answer (`core/session/answers.ts`). So each answer is a
  button, pressed on purpose, in a group named by its question.
- **Focus follows the screen, never the capture.** Each question's heading takes focus as
  it opens, with its place in the four read alongside it. The capture's heading takes
  focus as it opens and again when a failure replaces it; the reading card as it appears;
  the setup screen's heading when *Take a reading* leads there instead of to the camera;
  and the dashboard's heading on the way back from any of them (review of #196) — each
  time because the button pressed to get there is gone, and focus left on nothing starts
  a screen reader from the top. Nothing moves focus while the camera runs. The heading,
  not the screen's first control: the setup screen's camera button and key field took
  `autoFocus` (KV-19) and raced its heading for focus, which one won depending on timing.
  Every heading, the dashboard's included, is now focused in a layout effect, in the
  commit that draws it, not a moment after, when focus was briefly on whatever was left
  (review of #202). That alone settles the race — the heading's effect runs after a
  control's `autoFocus` — so the setup screen takes no `autoFocus` for another reason: a
  control focused first, even inside one commit, can be announced before the heading. A
  test watches every focus as the screen opens, not only where it ends. What is missing
  is read before the control that fixes it, one Tab away: for a missing key, the field a
  copied key is pasted into, and only then *Get a free key*, which leaves for the
  browser.
- **Where focus is, seen.** A control's ring is solid, in `--color-focus`, on
  `:focus-visible` only. A heading that takes focus is a place to read from, not a
  control, so its marker is dashed and set further out — but it has one: drawing none
  left someone who sees the screen and moves by keyboard with no sign of where the
  keyboard went (review of #196). Both show after a key press, not after a click.
- **The sharing screens are on it too (KV-355).** Decided 2026-12-30. They were drawn as the
  dashboard is, for the caregiver at a desk, though letting someone see the check-ins,
  taking them off again and the recovery card are the cared-for person's decisions. So all
  of *Sharing check-ins* is at the path's sizes, as are the lines at the top about a card
  used and about the relay. Setting up the relay is too, though whoever looks after the
  computer may well do it: one section at two sizes would put the smaller text between the
  person and their decision, and larger text costs the other reader nothing. So is the way
  to use a card, on the first screen as well, where the rest is the caregiver's: it is
  there for someone whose own computer is gone (review of #356). A
  field is as tall as a button and edged as one; the box that shares the pain note is 24px
  with its words, one target 48px tall. The two answers to an approval still look alike:
  neither is drawn as the one to press. `expectPersonSized` now checks fields, tick boxes
  and lines pressed to open as well, and every test of the sharing screen ends by checking
  whatever it left drawn. Measured in the built app at 880px, at 100% and 200%: the list,
  a pairing waiting, the approval and the pain question run nothing off the side. Main's
  confirmation dialogs are the system's own, at the size the computer is set to.
- **Announced, not focused.** The framing advice, as it changes (KV-3). The end of the
  questions, either way — after *No*, that Finish is below; after *Yes*, that a box to say
  where has opened as well (review of #196). A check-in that could not be saved, as an
  alert; and on the dashboard the person is returned to, its notices as a status and its
  errors as an alert, since focus lands on the heading above them.
- **The countdown, twice — and silent between, deliberately.** It says how long the
  reading takes, a second after the screen opens so the heading is read first, and that
  it is finishing. The visible count is hidden from a screen reader, which otherwise read
  "Up to 23 seconds left" beside "This takes up to 30 seconds" (review of #196). Between
  the two the countdown says nothing, and that is the decision, not a by-product: the
  advice is the point of the screen, and anything else spoken while the camera runs is
  heard over it or instead of it. Checkpoints ("halfway", "ten seconds") and an
  on-demand `role="timer"` were weighed in review; the cost is up to half a minute
  without hearing the time, for someone who has been told how long it takes and will hear
  when it ends.
- **Motion.** Nothing on the path animates. The self-view moves because the person does,
  and it is what they frame themselves by. Anything animated later honours
  `prefers-reduced-motion`.
- **What a DOM cannot check.** Whether a screen reader reads all of this in the order the
  markup says is checked on the machine, as the camera's failures are (KV-7): the owner
  went through a real reading with Narrator on 2026-10-15.

## Planning for remote access

Everything above describes an app used at one machine. The product it is for is not: the
caregiver it exists to help is often not in the room. A caregiver seeing check-ins from
their own device will therefore be part of the product — and it is the single change most
able to undo the decisions in this file by accident.

It is not being built yet. It is being planned now, because several of its requirements
are cheap to honour today and expensive to retrofit once real check-ins exist.

### What is settled

- **Scoring stays on the check-in device.** A server, when there is one, carries results;
  it never scores and never needs raw data to do its job. `core/` runs where the camera
  is.
- **Consent comes before anything leaves the device.** Who has access is visible on the
  check-in device, and access can be revoked from it. Remote visibility of someone's daily
  physiology without consent is surveillance, however well meant. It is the person's own
  consent; a path for someone who cannot give it is unsupported until qualified advice
  says what valid consent looks like (KV-35, tripwire 3). See
  *Who sees it, and how it is taken back* below.
- **What leaves the device is decided in one place** — `toShared` in `core/share/`,
  with every field of a session explicitly classified. Each shape that leaves has a table
  over its own keys — every branch's, for a union — so a new field does not compile until
  it is decided. A field that can hold a shape is decided by that shape's table (a list,
  by a list of it), never shared whole; one walk reads the tables from the record's down,
  `never` included, so they cannot say one thing while the code does another. The shared
  types, and which fields a viewer must be granted, are read off the tables too. A record
  that is not what its tables describe — a list where one shape belongs, a corrupt item, a
  missing `id` — does not leave. Sync code sends what `toShared` and `shareSet` return —
  `SharedRecord`s — and nothing else. (KV-37)
- **A calm daily summary, never a real-time alert.** A notification the moment a flag
  fires would turn the app into the emergency alarm it is designed not to be, and a lock
  screen far away cannot carry the difference between "worth a look" and "drive over".
  What there is instead is a line for each person as the app opens, and a reminder to open
  it that says the same every day (KV-43).
- **No secondary use without its own consent.** The data exists for that person's care:
  no analytics on it, and no aggregation across people. The one planned exception is
  calibrating the rule thresholds (#22), which pools caregiver-confirmed outcomes (#47)
  across people. That is opt-in, asked for separately from sharing with a caregiver —
  approving a viewer (KV-31) is not consent to it, and that decision did not consider it —
  and its own consent must be designed, and qualified advice taken (KV-35, tripwire 4),
  before any session is used for it.
- **`core/` stays framework-free**, so that it can be imported by more than one app. Two
  do: the relay (#39), on Node, and the caregiver client KV-34 decided, whose receiving
  half is built (KV-315). Since KV-38 it is a package of its own, `@kinvue/core`, with no
  dependencies, which the desktop app imports by name and bundles. Its tests run as their
  own project, in plain node, and it is typechecked with no DOM in its library, so a DOM
  global in it (`document`, `window`) fails before the relay would. That is all it
  catches: the web globals Node provides itself — `fetch`, `URL`, `navigator` among them —
  are declared by `@types/node` and still typecheck, as they should, since the relay has
  them too (review of #214). The lint rule keeps Electron, React, the SDK and `app/` out
  of it. (#15, #38)
- **What `@kinvue/core` exports is, for now, every file in it** but its tests: the
  exports map ends in `"./*"`. With one consumer that describes the filesystem rather
  than a surface anyone chose, and it cannot keep a module internal. Naming what the
  relay may import is #39's to decide when it imports anything, and the caregiver
  client's is #42's, which reaches fifteen modules and pins which (KV-315, KV-318, KV-321); each
  narrows the map, so that widening it afterwards is a change someone has to make on
  purpose, as a new route past KV-15 is (review of #214).
- **`core/session/store.ts` and `protect.ts` stay in `core/`** (KV-38). They are the two
  that import Node's own modules — the file, and its cipher — which is what made #38 ask
  where they belong. Plain Node is not Electron: their tests need no harness, and the
  relay runs on Node. The caregiver client imports `core/` a module at a time, so it pulls
  in neither unless it asks for one, and its bundle test fails if it ever does (KV-315).

### What leaves the device (KV-32)

Decided 2026-10-01. This governs what Kinvue itself sends to a viewer — the share payload.
What the SDK sends on its own during a capture (the licence meter and the model load,
above) is a separate matter, and stays with #36.

**A viewer's device receives the records the dashboard is built from, not a view composed
for it.** A view composed on the check-in device would be frozen in the words of the day it
was sent, and could not draw the trend (#4, #165), which needs the readings behind the usual.
The ticket's ladder of five rungs (verdict, sentences, vitals, answers, note) does not
survive that: its second rung already shares the numbers, since every explanation quotes
them.

**What the viewer composes, and what it does not** (review of #173). Not every word on a
card is composed when shown: a comparison rule's explanation and the summary are stored
text, written when the check-in was scored, and they travel inside `assessment`. What is
composed when shown is what the check-in device composes too — the answer rules re-worded
from the answers (KV-138), the readings, the answers row. The viewer composes **each card
from its own record and never rescores it.** Rescoring needs the whole history, which a
viewer does not hold: tried with a viewer's share, the oldest shared card gained "Scored
again now, it would read 'Too early to compare' (0 of 3 usable check-ins)" — true of the
viewer's records, false of the person. So what is computed over the whole history stays on
the check-in device: the drift line under a card, and the header lines for a usual still
being learned (KV-17) or reaching far back (KV-154). The counts a card itself quotes —
seeded, refused, the span of its usual — are stored in its `assessment` (KV-53, KV-100,
KV-154), and travel with it.

So the rule is **what the dashboard shows, and nothing it does not**. The shared record is
its own type, so a field it does not carry is absent rather than set to something that
means another thing:

| Field | Leaves | Why |
|---|---|---|
| `format` | Yes, always | What a viewer checks before reading anything else (KV-30). Written on the way out even for a record from before it, as 1. |
| `id` | Yes | An opaque UUID; updates and removals (#45) travel by it. |
| `personId` | **Replaced** | The local id can read like a name. The share's own opaque id is written into `personId` on the way out — `presentAll` groups and `trendOf` filters by it, so it cannot simply be dropped. |
| `capturedAt`, `timeZone` | Yes | A viewer elsewhere needs *their* day (#28). The zone names a region; that is the cost. |
| `vitals.pulseRateBpm`, `.breathingRateBrpm`, `.hrvRmssdMs` | Yes | The card's readings and the chart. |
| `vitals.hrvSdnnMs` | **No** | Nothing reads it — no rule, no screen. Absent from the shared type; a viewer's device that needs a `Vitals` may supply `null`, which nothing reads either. |
| `vitals.confidence`, `.stable`, `.durationSec` | Yes | Quality, not personal: without them a viewer's device cannot tell "not enough to say" from a reading. |
| `answers.mood`, `.sleep`, `.painReported` | Yes | On every card (KV-110), and the answer rules are worded from them. |
| `answers.skippedMeal`, or `.eatenToday` on a real record from before KV-16 | Yes | Whichever the record carries — the same answer, asked two ways. |
| `answers.painNote` | **Only with consent, per viewer** | Below. |
| `assessment.flag`, `.summary`, `.firedRules` (each rule's `id`, `title`, `explanation`, `severity`) | Yes | The verdict and the words it was given in. Severity orders the rules and is never shown as a score (#42). |
| `assessment.baselineSessions`, `.baselineSeededSessions`, `.baselineRefusedSessions`, `.baselineSpan`, `.uncomparedMetrics`, `.withheld` | Yes | The counts and reasons the card quotes, stored so the viewer need not recompute them. |
| `assessment.rulesVersion` | Yes | Which rules gave the verdict (KV-30): a viewer never rescores, so this is how it can tell a verdict from rules the app no longer has. |
| `seeded`, and seeded records | **Never** | Demo data about nobody, with ids that repeat across installs. |
| The person's `name` and `key` (KV-18's people list, beside the records) | **Never, in a share** | Not part of a record, but the first identifying data added to the device since this table, so it is classified here rather than left implied (review of #199). The name is the person's own, and a viewer labels the share themselves; the key matches a restored export to its person. Both go into that person's own export, made at the device (KV-21) — a file, not a share. A share carries neither. |

`assessment` is classified field by field, like the rest: five tickets have each added a
field to it (KV-53, KV-87, KV-100, KV-138, KV-154), and a sixth must not leave by default.

- **One policy, except the pain note.** What the cared-for person agrees to has to fit on
  one screen (#31): *they see what this dashboard shows — the readings, your answers and
  what the app made of them.* A per-field menu would be consent nobody can follow.
- **The pain note is off by default, and turned on by the person for a viewer.** It is the
  only text in their own words, and the case for sharing it (KV-2: "left hip, since
  yesterday" serves a caregiver deciding whether to drive over) is strongest exactly when
  the caregiver is far away — which is why it is a choice and not a rule either way. When
  it is on for anyone, the note field says who will read it, as they type.
  **Built in KV-355,** 2026-12-30; until then this and T11 said so and the screen did not.
  Above the box, and read out with it: "Ana will be able to read what you write here"
  (`noteLine`, `app/shared/sharing.ts`), and that anyone who looks at the check-ins on this
  computer can too. That second part is said even where the note is shared with nobody,
  since silence would read as nobody at all; and never "only" them, which a history that
  can be exported, or shared later, does not allow (review of #356). Main answers whose
  names they are (`noteReaders`), from the list alone: that person's viewers given the
  note, one whose confirmation the relay has not answered included, since what is written
  now is sent once it has, and not one being removed. Asked as the questions open and
  again when the list changes. Until it is known it says it is being checked, and where the
  list cannot be read, that this cannot be told and anyone given the note may read it. Once
  the relay says sharing has ended, that it is not being sent to them now, and that they
  could read it if sharing started again: that is the relay's word alone, and were it to
  change, the outbox would send this note with the rest (review of #356). And turning it on
  covers notes already written in the history a new viewer is given, which the approval and
  main's dialog now say.
- **A new viewer gets every check-in from the earliest one behind the current usual
  onward** — refused captures included, since the chart's and the cards' caveats are counted
  from them (KV-12, KV-100), and a viewer shown fewer would be more confident than the
  check-in device. Not the whole history: agreeing today must not share months nobody
  agreed to share. The usual counts 14 usable check-ins, not 14 days, so for someone who
  checks in twice a week that reaches back about seven weeks; **the person is shown the
  actual date it reaches back to** when they approve, not "about a fortnight" — the day
  of the first check-in actually sent, named in the zone it was taken in (KV-28).
- **A demo install's real check-ins lose their seeded usual on the way out.** A real card
  scored against seeded days arrives with its stored verdict and seeded disclosure, but the
  viewer's chart, holding no seeded records, may have no usual to draw beside it — the card
  quoting a usual the chart cannot. Demo installs are not meant for sharing, but such a
  card **is** shared (KV-37): its stored verdict already says it was compared with demo
  data, and holding back a real check-in would be the wrong way round. What the viewer's
  chart draws beside such a card — it holds none of the days its usual was built from — is
  no usual, and a sentence saying why (KV-321, `trendAsSent`).
- It travels end-to-end encrypted and signed, through a relay that cannot read it (KV-33).

### Who sees it, and how it is taken back (KV-31)

Decided 2026-10-01. Remote access shares an older adult's physiology with other people;
whether that is care or surveillance depends almost entirely on who agreed to it and
whether they can take it back. So every control over **remote viewers** sits with the
cared-for person, at their own device. Whoever reads the dashboard *at* that device is not
a remote viewer, is on no list and cannot be revoked; that is the device's own boundary
(#175), not this model's (review of #174).

- **The person approves each viewer, on the check-in device.** A viewer cannot add
  themselves: pairing starts on the check-in device, with a code shown there, so approving
  someone means being at their own device to do it. There is no approval from a viewer's
  phone, by link, or by default.
- **Nothing is shared until they do.** Each approval says, on one screen, what that viewer
  will see: *the readings, your answers and what the app made of them* (KV-32); whether
  the pain note is on for them; and the date their history will reach back to.
- **The person can see who has access, what they get, since when, and when each has been
  looking.** Not who *can* look but who *does* — and how often, since a viewer opening the
  dashboard forty times a day and one who glanced once this month are different things: so
  a short recent history of each viewer's looks, not one timestamp. It is taken from what
  the relay delivered to each viewer, **not reported by the viewer's own app**, which a
  viewer who is the danger could silence or alter. Two costs, said plainly: the relay then
  holds when each viewer fetched, which #36's T4 wants kept small; and reading a copy
  already on the viewer's phone, offline, is not seen at all. **What a look is, at the
  relay** (KV-224): a fetch that handed the viewer bytes it had not handed them before.
  The same envelopes fetched again — an app that never acknowledges, by fault or on
  purpose — are one delivery, so the history counts what reached them and when, and a
  viewer cannot pad it by polling. Whether every hand-over is recorded rests on the relay
  keeping that note for each envelope, and not on anything the viewer does: a reseal, a
  stream filled in below one already given, and an envelope sealed again after it expired
  are each recorded when fetched (review of #250). Two things follow. Opening the
  dashboard forty times with nothing new is not forty looks: how often someone reads what
  they already hold is not something a relay can see. And after a reseal the relay
  cannot tell holding from receiving — the box is shut to it — so it records, and the
  list may show a delivery of what the viewer had already read. KV-33 keeps those
  delivery records for this window only, 30 days, and at most 256 for each viewer; a list
  that long may have lost older ones, and nothing in it says so. The list is also offered
  unprompted, periodically: a list nobody revisits protects nobody (KV-313: every four
  weeks, after a check-in).
- **Revocation is on the check-in device, immediate, and needs nobody's sign-off.** The
  removed viewer receives nothing new from that moment, and their app deletes the
  check-ins it holds the next time it connects; the check-in device stops sealing to it
  (KV-33). **A viewer's device that never reconnects keeps its copy** — no longer sealing
  to it protects only what had not yet been delivered. Said honestly in the app: removing
  access stops what comes next and deletes what it can reach, and cannot unsee what was
  seen. (#45 implements it; the check-in device's half is KV-300's, after the sharing
  screen.)
- **A removed viewer is told only that sharing has ended** (except when the recovery card
  ends every share, which is announced to all of them; KV-33) — no date, no reason, no prompt
  to ask. It will be noticed anyway; what is avoided is a notification that reads as an
  event to react to, which matters when the viewer is remote and the danger (#36).
- **Viewers cannot see each other.** Who else has access is the person's business.
- **Only the person's own consent, for now.** Dementia and cognitive decline are common in
  exactly the people this is for. Whether a guardian or power of attorney may approve
  viewers, and what that looks like, is a legal question, and it is not guessed at here:
  until qualified advice answers it (KV-35, tripwire 3), someone who cannot agree at their
  own device is not shared with anyone. **Deliberately unsupported**, not overlooked.

**What this model cannot do** (review of #174), stated as limits rather than listed as
defences:

- **Someone at the device has the device's authority.** Approval and revocation need only
  presence at the check-in device, so a household member who is the danger can approve
  their own phone, revoke the one viewer who might notice, and — removal being silent by
  design — leave that viewer told only that sharing ended. The two choices that protect the
  person from a remote viewer, presence-only authority and silent removal, turn against
  them when the danger is in the room. The mitigation is a lock on the sharing screen,
  separate from the check-in itself (#40; #36's T2), and until it exists the model assumes
  the device is the person's.
- **Consent given under pressure** — a viewer standing beside the person while they approve
  — cannot be told apart from consent freely given.
- **A lost check-in device ends every revocation.** Authority sits on that one device, so
  if it is lost, broken, wiped or replaced, no share can be ended and the person cannot see
  who still holds their check-ins. KV-33 answers it with a printed recovery card that can
  see who has access and end every share, never approve anyone new — and never quietly:
  using it starts a 72-hour countdown that every viewer is told about.

What remains as defence: the person can see who looks and how often, from a record the
viewer cannot alter; a remote viewer can be removed at once, silently; and viewers cannot
see each other. #36 tests them.

### How it travels, and who holds the keys (KV-33)

Decided 2026-10-01, revised in review of #177. **An end-to-end encrypted relay, kept
deliberately small.** The relay stores and forwards what it cannot read, and cannot alter,
forge, drop or replay anything without the viewer's device seeing it.

One fact shapes this more than any other: **the check-in device holds the whole history and
is the only sender.** End-to-end designs are usually hardest at restoring history onto a
replaced device, which pushes them toward key backup or escrow. Here a viewer who loses
their phone re-pairs and is sent their **share set** — the records KV-32 says that viewer
receives — again, so no viewer key is ever backed up. Recovery is hard in exactly one
place: the check-in device itself, and there it is hard for the history as well as for
authority (below).

- **Proven cryptography only, and what each part answers.** Each device has two key pairs:
  Ed25519 to sign, X25519 to receive. For each viewer the check-in device builds an
  **envelope** — that viewer's id, the next number in that viewer's stream, the hash of the
  previous envelope, and the record — **signs the envelope**, and seals it to that viewer's
  key with a libsodium sealed box. No home-made construction, and no group protocol, since
  viewers are few. The seal answers #36's T3: no one else can read it. A sealed box cannot
  be altered, but it is anonymous — anyone holding the viewer's public key can make a new
  one — so it cannot say who sent it; the signature can. Signing the envelope, not just the
  record, puts the stream number and the link to the previous envelope inside what is
  signed, so a relay that dropped record 7 and renumbered the rest is caught (T13). A record
  signed once, with per-viewer numbers outside the signature, would not catch it.
- **Each viewer's stream is numbered and chained.** Gaps, replays and reordering are
  visible on the viewer's device, and a gap is shown as one, beside #44's missed check-ins.
- **The pairing code confirms all four keys.** It is derived from both devices' signing
  *and* receiving public keys, so a relay that substituted any of them during pairing is
  caught at the one moment it could do so. Without this, both "the relay cannot read it"
  (T3) and "the relay cannot forge it" (T13) hold only as long as the relay never lies at
  pairing. A viewer is paired in person where they can be; a caregiver far away compares
  the code over the phone, which protects only if both sides actually compare it, and #40
  designs that comparison so skipping it is hard. The keys alone are not enough for a code
  short enough to compare: each side adds a random value, and the exchange commits before
  it reveals (KV-276, below).
- **The check-in device is the outbox, not the relay** (#41). It keeps, for each viewer,
  every envelope it has sealed and the last stream number that viewer acknowledged. A
  viewer reconnecting after any gap — six weeks with the phone off — asks from its last
  number, and the device seals what is missing again, deletions included (#45, T12). So
  nothing depends on the relay keeping anything. *Changed in KV-302:* what it keeps is
  each entry's text **until the relay says it was acknowledged**, not every envelope for
  as long as the share lasts, which would be a second history nobody sees or deletes; see
  *The outbox's streams* below.
- **The relay keeps as little as it can, for as short as it can.** Ciphertext until each
  recipient has fetched it, at most 14 days; delivery records only for #31's access-history
  window, 30 days. **These are the operator's policy, not controls:** the relay is the
  adversary T3 and T4 name, and an operator who kept more would be invisible to both
  devices. What holds against that operator is what it holds — sealed envelopes it cannot
  read — not how long it holds them.
- **Revocation stops sealing to that viewer** and asks the relay to delete their waiting
  envelopes; their app deletes its copy on next contact, and one that never reconnects keeps
  it — the limit #31 states (#45).
- **A lost check-in device: a recovery card that can only end things, and never quietly**
  (T14). At setup the person is given a printed recovery code. With it they can see who has
  access and **end every share**, but **not approve anyone new**. **Using it is delayed and
  announced:** it starts a 72-hour countdown, every viewer is told the recovery card was
  used and when sharing will end, and the check-in device, if it still exists, shows it and
  can cancel. A genuinely lost device still ends every share. Someone who finds the card
  and uses it to cut the person off — T2's attack, without being at the device — alerts
  every caregiver instead of silencing them. A replacement check-in device starts fresh,
  and each viewer is approved again at it. (KV-332 built it beneath its screens, KV-340 the
  making, printing and cancelling of it, KV-342 the using, and KV-344 what the phones say.)
- **Nothing is pushed.** It was to be a push with no content, sent by the relay through
  Google; what KV-43 built is a reminder the phone sets for itself, which nobody else learns of
  (*The daily reminder*, below). The viewer's app fetches, verifies and composes once opened.

**Options not taken.** A **conventional backend** (encrypted in transit and at rest, but
readable by its operator) and a **managed backend service** would have been simpler and
faster, and both put every shared check-in — the pain note included, where a person has
turned it on — where an operator, a third party (KV-35's tripwire 2), or whoever breaches
either can read it. (Either could carry the same signed envelopes, so integrity does not
separate them; confidentiality does.) **No Kinvue server**, the family's own cloud storage
carrying the sealed share sets, keeps the encryption and removes #46 almost entirely, but
has nowhere to take #31's access history from, and asks older adults to set up a shared
folder correctly; it is the fallback if running a relay is ever ruled out.

**What it costs.**
- **A relay to run** (#46): small and nearly stateless — store, forward, expire — but still
  backups, monitoring, a breach plan and an owner.
- **Key handling that has to be right**, which is why it uses recommended libraries only and
  is reviewed before #39 carries real data. It weighed on #34, which keeps the code that
  holds the keys in a signed app and the keys in the phone's secure storage (KV-34) — and
  that settles where the keys live, not whether they are handled right.
- **No forward secrecy.** Sealed boxes seal to a viewer's long-lived key, so someone who
  archived envelopes from the relay and later takes that viewer's phone and key can read all
  of them (T5). The short retention narrows what an honest relay holds, not what an attacker
  copied. Rotating viewer keys, or a ratchet, is the remedy if this becomes the weak point.
- **Every signature rests on the check-in device's key**, which sits where its data sits:
  behind the operating system's account boundary and nothing more until #175 decides
  otherwise. Malware running as the person can sign forged cards that every viewer accepts.
- **A dead check-in device loses the history, unless it was exported.** The card recovers
  authority, not data: the history, and with it the baseline the scorer compares against,
  goes with the device unless it was exported (KV-21) or backed up (#175). Restored from an
  export, the history and its baseline come back as of that export. Otherwise a replacement
  starts from zero check-ins, "too early to compare" until it has enough.
- #36's T4 remains in part: the relay still sees when envelopes arrive and who is paired
  with whom; sending on a schedule rather than at capture time is noted, not required.

**Built: the relay (KV-39, PRs #216, #218 and the third).** The `relay/` workspace, run
with `npm run relay`; the protocol it speaks is `core/sync/protocol.ts`, so the desktop
app, the relay and the caregiver client share one definition. What it does, and what
holds it:

- **Every request is signed** with the Ed25519 key it names, over its method, path, time,
  nonce and body; refused outside five minutes or with a nonce seen inside them. The relay
  checks the signature with `node:crypto` and never seals, opens or signs anything. The
  body's hash travels in a signed header, so the signature is checked before the body is
  read and a forgery costs the relay no body at all (KV-226); the body, once read, must
  hash to it.
- **Who gets in, with no open sign-up** (KV-35). The check-in device by a one-time token
  the relay prints at start; a viewer only by a pairing the device opens, the viewer
  joins with a commitment, the device adds its value to, the viewer reveals its own to, and
  the device confirms once the code matched on both screens (KV-276, #40's screen). The
  relay refuses each step out of its order.
  Every key the relay knows is a different key, and an ended viewer's is no one else's.
- **Store and forward, per viewer.** A viewer reaches only its own mailbox; acks are
  contiguous, and the relay says where each viewer's stream stands, so the device resumes
  from there (the resume contract, in the protocol). A viewer whose sharing ended is told
  only that, on every route, after any gap.
- **Retention as KV-33 sets it** — envelopes 14 days, fetch times 30 — dropped on every
  write and every hour regardless. A fetch time is kept only for a delivery of something
  new, and at most 256 for each viewer, the newest (`MAX_DELIVERIES_KEPT_PER_VIEWER`,
  KV-224): polling cannot grow the file, and a full list loses its oldest time first.
  **Enforced by the relay, which is T3's and T4's adversary**: it is the operator's
  policy, and an operator who wanted more could change it. What holds against that
  operator is what the file holds: keys, times and sealed bytes.
- **What any server on the internet needs** (#39's line): limits on bodies, envelopes per
  post and per mailbox, connections and time; failed guesses at the open routes counted
  per address; HTTPS required off loopback; a log of method, route, status and time only.
- **The check-in device's client** (KV-282, `app/main/relay-client.ts`): every request
  signed with the device's own key (KV-280) by libsodium, over `requestBytes`.
  - **It holds no secret.** It signs through a signer the key store hands out over the
    secrets it holds (`DeviceKeyStore.signer`), so the seed stays in the one place that
    keeps it sealed (review of #284).
  - **It signs only what its calls name.** A transport signs whatever it is handed as the
    device, so it stays in the main process and is never handed past IPC; a screen asks
    for one of the client's calls by name, one per route the device uses.
  - **HTTPS to anything but this computer, by number** (`127.x`, `[::1]`), refused before
    a byte is sent, since a signed request sent in the clear has told the network when the
    device spoke and to whom whatever the relay then does. A name such as `localhost` is
    whatever the resolver says, so it is held to HTTPS too. No redirect is followed.
  - **The path signed is the path sent**: the URL is built first, so a path the parser
    rewrites is not refused as a forgery.
  - **The relay is T3's adversary**: an answer is read to 1 MiB at most, and waited for
    `ANSWER_WAIT_MS`, half a minute longer than the relay gives a request to arrive, so
    the device does not abandon a request the relay went on to carry out. Its words are
    read only to tell refusals apart (`REFUSED`, one definition in core for both ends),
    and never shown.
  - **Enrolment allows for a lost answer.** The relay forgets a token once it has enrolled
    the device, so it answers the device's own keys again, before it looks at the token
    and without counting an attempt (review of #284): otherwise the device asking again
    would be told the token is not one, which is what T17's stranger who used it first is
    told, and be counted for it (T19). The client also asks the relay whether it knows
    this device, at a route the lockout does not close, before it says T17's words,
    another device, or too many attempts, and says it could not tell when the relay does
    not answer that.
- **Since built:** the device's half of a pairing on it (KV-283), #40's screen (KV-298),
  and #41's sending (KV-304), whose PR rewrote `README.md`'s privacy section. Operating
  it is #46, and comes before a real household uses it: backups (KV-359) and monitoring (KV-361)
  are built, the log's retention, access to the server and a breach plan are written
  (`relay/RUNNING.md`, KV-363), and who runs it is not settled.

**The bytes, the library and the keys (KV-231).** Decided 2026-12-05. KV-33 named the
construction; this fixes how, once, in `core/`, so that the desktop app sealing and the
caregiver client opening cannot disagree by a byte. A disagreement would not look like a
bug. It would look like a forgery, or teach people that a failed check is normal.

- **What an envelope signs** (`core/sync/envelope.ts`): `kinvue-envelope/1`, the viewer's
  key, the stream number, the previous envelope's link and the record, one per line,
  record last, as UTF-8. The check-in device signs its requests to the relay with the same
  key, so the first line differs from a request's (`kinvue-relay/1`), and a signature
  over one can never pass as the other. That a viewer's sharing ended is the third text it
  signs (`kinvue-ending/1`, KV-317), a recovery card's key the fourth (`kinvue-card/1`,
  KV-332), and that a card is void the fifth (`kinvue-card-void/1`, KV-336).
- **The chain.** An envelope's link is the SHA-256 of its signed text, in lowercase hex,
  and the next envelope carries it; stream 1 links to 64 zeros, and no other stream does.
  Each link covers the one before it, so one signature fixes the whole chain behind an
  envelope. A stream and link out of step are refused where the envelope is made and
  where it is read (`envelopeProblem`), so a chain restarted partway is an outbox bug
  that fails at the device, not a check the viewer learns to see fail.
- **What is sealed:** the 64-byte signature, then the signed text, split by position. A
  sealed envelope is 112 bytes longer than its text, and the longest text the relay still
  takes is `MAX_SIGNED_BYTES`, checked before sealing rather than learned from a refusal.
- **The library is libsodium, on both apps**, through `libsodium-wrappers`, pinned exactly,
  and so is the `libsodium` build under it, at the same version, the two arriving in one
  Dependabot PR of their own. It is
  libsodium's own build, compiled to WebAssembly: no native code to build, no install
  script (#147), and the same package in Electron's main process and in the caregiver
  client's webview (KV-34). That makes one implementation, not two that must match. Its
  standard build has no SHA-256, so the chain's hash comes from the platform: `node:crypto`
  on the desktop and WebCrypto on the phone, the SHA-256 every request's body hash already
  needs. The relay keeps `node:crypto`. It only checks signatures, which Node does
  natively, and the vectors show libsodium's signatures pass that check.
  - *Not taken:* `@noble/*` — audited and pure JavaScript, but it has no sealed box. One
    would be assembled from X25519, XSalsa20-Poly1305 and a BLAKE2b nonce, the home-made
    construction KV-33 rules out. The `-sumo` build, for its SHA-256: several times the
    size for one hash the platform already has. Native bindings on the desktop: compiled
    code and an install script, for speed nothing here needs.
- **The test vectors** (`core/sync/vectors.ts`): fixed keys, two chained envelopes and one
  request, with their signatures, links and sealed lengths computed once and written as
  literals. Their private keys are published, so lint refuses the module anywhere but
  under `tests/` (`kinvue/test-vectors`): a fallback that signed with them would make
  check-ins anyone can forge. Each app runs them with its own library:
  - core checks the bytes and the links;
  - the desktop checks that it signs to the same bytes, and seals what opens to them;
  - the relay checks that `node:crypto` accepts libsodium's signatures;
  - the caregiver client checks that it opens to them, signs to them, and commits and
    derives the code they give (KV-315).
- **Where the check-in device's keys are kept.** Its Ed25519 seed and X25519 secret are
  made in the main process and stay there, in a file of their own beside the history,
  encrypted with `safeStorage` as the history is (KV-175). They are never sent to the
  renderer and never written into an export. An export travels, and one that carried them
  would let whoever holds a copy sign as the device to every viewer. A replacement device
  makes new keys, and its viewers are approved again (KV-33). **Where the operating system
  holds no key, Linux's `basic_text`, sharing is not offered.** The history is kept plain
  there and the dashboard says so, because a plain history exposes only itself. A plain
  signing key is T13's forgery, to every viewer, and the person would never see it.
  **Built in KV-280** (`app/main/device-keys.ts`), ahead of the rest of #40:
  - **Made only when asked for**, never at start, so a household that never shares has no
    keys file.
  - **Never made before the operating system's key is on disk.** The household's
    SmartSpectra key is held in memory through that gap and asked again after a crash.
    These cannot be: once the relay knows their public halves, a crash would leave an
    enrolled device nothing can sign for. So until the key lands they are not made, and
    the store says so (`not-yet`).
  - **Written once, and read back before they are handed out** (review of #281). The
    file is written whole and flushed, then given its name by a hard link, which never
    replaces a file already there (`writeOnce`, `core/session/replace.ts`): a crash leaves
    it absent or complete, never torn, and "never replaced" is the file system's rule as
    well as the store's. The name is flushed too: by its folder where a folder can be, and
    on Windows, which has no folder flush, by flushing the file again on its new name,
    which commits NTFS's journal by design (not measured here). Then the store reads it
    from the disk and opens it, and keys that would not open are removed before anything
    could tell the relay of them. Whether a file is there after a power cut that came just
    after the keys were made rests on those flushes. #40 should make the keys at the start
    of setting up sharing, not in the moment before the relay hears of them.
  - **Read only from a seal under the operating system's own key** (KV-288, raised in
    the review of #287). On Linux, Chromium's key store opens text marked `v10` with the
    fixed key `basic_text` uses, whatever backend is selected, so a keys file made by hand
    that way opens on any Linux install, and whoever made it could sign as the device to
    every viewer (T13). That is from Chromium's OSCrypt source, not measured here. So a
    file is read only where the operating system holds a key and, on Linux, its seal is
    the keyring's `v11` (`sealedWithKey`), as the list of viewers is, and nothing is
    written that would not be read. Any other file is `unreadable`, and kept by the rule
    below. One not sealed under the operating system's own key is also said in the log,
    without its contents, since this app never writes one (review of #289). A key store
    out of reach at start holds no key for now: its file reads as locked, and is read
    again when asked.
  - **A file that will not open is kept and never replaced** — locked, or answered for
    and still unreadable, or not one this app wrote. New keys are a new device, which the
    relay does not know and every viewer must approve again; that is the person's to choose
    (*Starting sharing again*, KV-357), not something a store does on its own. A locked one is
    read again each time it is asked for, since reading replaces nothing; on macOS, where a
    dismissed Keychain prompt fails like a foreign key, a file that will not open is read as
    locked too.
  - **Not reachable from the page**: no IPC handler gives them, and lint already keeps the
    renderer and the preload from importing anything in `app/main`. The relay client
    signs through the store's `signer` (KV-282) and keeps no copy. `sharing.ts` makes
    both (KV-290), and what it gives the page carries no key.

  In use, the keys are less contained than on disk. The store makes them in the arrays it
  keeps and zeroes the buffers it decodes them through, and keys `create` made and did not
  keep are overwritten before it returns (review of #289). But the base64 strings they are
  sealed and opened as are JavaScript strings, which cannot be zeroed (review of #281).
  Signing zeroes the JavaScript copy of the private key. libsodium-wrappers also copies the
  seed and the key through its own WebAssembly memory. Up to 0.8.4 it freed those copies as
  they were, and they stayed until overwritten; since 0.9.0 it wipes them first (KV-391).
  `library-memory.test.ts` in each app holds it, for the keys and the check-in's text in every
  function here that hands the library any, and when it refuses one. Each on the build its app
  ships, it reads every piece of memory as it is freed, since a search afterwards misses what
  the allocator has written over (review of #392). What is left is those strings, and the
  arrays the store keeps while the app runs. The renderer cannot reach them. Anything that can
  read the main process's memory can, as it can read the history there once decrypted.
- **The viewer's keys** are on the phone (KV-34), sealed under a key its Keystore holds and
  never hands out (KV-327).
- **The pairing code is KV-276's**, below. Raised while scoping this ticket: the relay
  sees the device's keys before the viewer's, and both before the code is compared, so it
  could try key pairs until two short codes match.

**The pairing commits before it reveals (KV-276).** Decided 2026-12-05 in scoping #231,
built 2026-12-06. KV-33 derives the pairing code from all four public keys, so a relay
that swapped one is caught when two screens are compared. #40 wants that code short, so
the comparison is not skipped. With the keys alone a short code catches nothing: the relay
hands the viewer device keys of its own and the device viewer keys of its own, and needs
only the two codes to match. It can fix one side, read that side's code, and make key
pairs for the other until its code is the same — about a million tries for six digits,
seconds of work — while holding the device's answer back. Six words from a 2048-word list
would put that out of reach, but with a short margin for the check T3 and T13 rest on.

- **The order** (`core/sync/protocol.ts`), as Bluetooth's numeric comparison and ZRTP have
  it:
  1. The viewer joins with its keys and a **commitment**: the SHA-256 of the pairing's
     id, its keys and a fresh random value it keeps to itself.
  2. The device, holding that commitment, adds a fresh random value of its own.
  3. Only then does the viewer reveal its value, which must open the commitment.
  4. Both show the code, from all four keys and both values (`core/sync/pairing.ts`).
- **What that buys.** A relay in the middle must fix the keys and the commitment it
  hands the device before it learns the device's value, and the value it hands the viewer
  before it learns the viewer's. Each code then rests on a value it could not choose, so
  its two codes match by chance alone: **one in a million per pairing**, at six digits.
- **What each attempt costs: a pairing the household opens.** A pairing takes one viewer
  and opens its commitment once, and only the device opens a pairing, at the household's
  hand. So the guarantee is per pairing the household opens, not that a miss shows. A
  relay that has guessed wrong learns it from the viewer's reveal, before the device has
  it, and need not let the two codes differ on screen: it can hold the reveal back
  (`too-early` for as long as it likes) or let the pairing expire, and the device shows
  no code at all. That looks like a network fault, and the household opens another — a
  fresh one in a million that nobody reads as an attack (review of #279). About a million
  pairings opened by hand for one hit still holds; "a wrong guess shows" does not.
- **So a stall is handled as a mismatch.** #40 treats two codes that differ as what they
  may be, an attack: close the pairing, say so, and not invite another try on the spot.
  It treats a pairing that stalls once the viewer's screen could show its code — the
  viewer has revealed, or the viewer says it has, and the device has no reveal — the same
  way, and does not reopen one by itself after a stall. Each retry the household makes is
  another one in a million.
- **What it rests on: each side keeping what it was given before it gave its own.** The
  device checks the reveal against the commitment it held when it sent its value, not one
  the relay hands it later, and derives the code from its own value as it kept it — the
  relay never hands that back (`Pairing` has no field for it, review of #279); the viewer
  derives the code from the device value it was given before it revealed. The relay
  refuses each step out of order and a reveal that
  does not open the commitment, but that is the honest path's hygiene: a relay in the
  middle is the party the order is against, so #40 and #42 must hold it themselves.
- **The code** is six digits, the SHA-256 of its input read as its first eight bytes
  modulo a million, shown `123 456`. Digits rather than words: read aloud the same in any
  language, and no word list to keep in step on two apps. Six because the commitment
  already makes each pairing one guess; more digits make the comparison likelier to be
  skipped, which loses more than they buy.
- **The values** are 32 random bytes each, base64url, fresh for every pairing. The relay
  holds them, the commitment and the keys only while the pairing is open, and an ended
  pairing's id alone for ten minutes after, so a viewer still polling is told it closed
  and not counted as guessing (T18). A version 2 relay file is upgraded to version 3 by
  closing its open pairings (and to 4 since KV-317, which keeps each ending's signature, 5
  since KV-332, which keeps the recovery card, and 6 since KV-336, which keeps the void ones),
  which no device could finish under this order, and keeping
  everything else; its pairings are checked against version 2's shape first, so a corrupt
  section is refused rather than dropped unseen (review of #279).
- **The vectors** (`core/sync/vectors.ts`, `PAIRING`): fixed keys and values with the
  commitment, the digest and the code, computed with `node:crypto` and checked with a
  second implementation before being written. Core checks the bytes and the code; the
  relay checks that its own hash opens the commitment.
- **The device's half, built in KV-283** (`app/main/device-pairing.ts`), without its
  screen:
  - **Kept before it gives.** The first viewer the relay reports is kept, keys and
    commitment, and only then is the device's value made and sent. A reveal is checked
    against that kept commitment, and a relay that later reports another viewer, another
    commitment or nobody closes the pairing.
  - **Its own value, its own code.** The value lives only in that object; the code is
    derived from it and the kept keys, never from anything the relay hands back. A device
    restarted mid-pairing has lost it, and opens a new pairing, which closes the old one at
    the relay.
  - **A stall is a mismatch.** The viewer could show its code once the relay may have the
    device's value — a 204, no answer, or a server error — so from the first such send
    the device waits `REVEAL_WAIT_MS` for the reveal: its own send, the viewer's next ask
    of its join, that ask's answer and the reveal, three requests' `ANSWER_WAIT_MS` and
    `JOIN_POLL_MS` (review of #285). A reveal that does not come, or a pairing that ends
    at the relay in that time, closes the pairing as a reveal that does not open the
    commitment does. So does the person saying the codes differ, or that the phone shows
    a code and this computer does not. Each says nobody was added, asks for a check that
    the phone is the one meant, and does not invite another try on the spot. Nothing
    reopens a pairing by itself.
  - **Confirmed only by the person**, once there is a code. A confirmation may have landed
    whatever answer came back, so once one has gone out every way of ending — the relay's
    404, the device's clock, the person closing it — first asks the viewers the relay
    holds (review of #285). Listed is `confirmed`; not listed closes as it would have;
    no answer leaves the pairing as it was, to be asked again.
  - **What the relay says is checked before it is used.** No answer or a server error is
    waited through, and any other refusal ends the pairing, in its own words for a clock
    that has drifted or a relay that does not know this device. An opened pairing's end
    is refused past `PAIRING_TTL_MS`, and the relay clock's allowance, from now.
  - **A close at the relay is sent and not waited for**: one that does not land is left to
    the pairing's own end, or to the next open, which closes every other.
- **What is left to #40 and #42**: the screens, which show the id, the code and the
  closing words, and offer the comparison as a comparison, not a button beside a code
  (T18). The viewer's half is built (KV-315): it asks its join again until the device's
  value is there (the join answers again with it, and a 404 "that pairing has closed" ends
  the wait), and its screen has only to ask it to, every `JOIN_POLL_MS`. A device
  restarted mid-pairing has lost its value and holds no pairing, so it says nothing, while
  the phone is told that pairing has closed. #42's words for that 404 have to fit a
  household that only restarted the device, and #40's screen should not show a pairing it
  no longer holds.

**Who has access, as the device keeps it (KV-286).** Built 2026-12-08, ahead of #40's
screen (`app/main/device-viewers.ts`). A confirmed pairing ends with the viewer's two
keys; this is where they are kept, with what KV-31 says the person must be able to read:
who, for whom, what they get, and since when. #40's list, #41's outbox and #45's
revocation read this one record, and the device seals to nobody it does not hold.

- **Each viewer is kept with:**
  - a share id of its own (`toShared`'s `shareId`, a random UUID, never the person's id)
  - the person shared
  - the viewer's two keys
  - the name the person gave them, held to `checkName` among that person's viewers
  - whether the pain note is on for them (KV-32, T11)
  - when they were approved
  - whether the relay has confirmed them
  `sharingWith` gives the `Viewer` that `toShared` and `shareSet` take, so the grants are
  read from one place, and a `per-viewer` field added to the share tables does not compile
  there until each viewer records whether they have it. It refuses a viewer not yet
  confirmed.
- **Sealed with the operating system's own key, never plain, and read only when it is**,
  for the keys' reason (KV-231): a list anyone could write adds a viewer by a hand edit.
  Where the operating system holds no key none is kept, as no keys are made, and a file
  found there is not read; until its key is on disk nobody is added. **On Linux a seal
  marked `v10` is refused** (`sealedWithKey`, review of #287): Chromium's key store
  opens it with the fixed key `basic_text` uses, whatever backend is selected, so anyone
  who can write the file could have made it. Only the keyring's `v11` is read, and
  nothing is written that would not be. That is from Chromium's OSCrypt source, not
  measured here. The device's keys file (KV-280) had the same gap, older than this, and
  KV-288 closed it the same way; the history's reads are left as they are, since a forged
  history misleads only its own reader. So is the household's SmartSpectra key
  (`api-key.ts`), considered in the review of #289: a planted one would send T10's licence
  meter, when check-ins happen, to whoever planted it, but it trusts no one with a
  check-in, and where there is no key store it is kept plain already (T15).
- **Kept beside the history, never in an export.** A replacement device starts fresh, and
  each viewer is approved again at it (KV-33, T14).
- **Written whole on each change, and held only once written** (`replaceFile`): a write
  that fails leaves the list as it was, and starts reading the disk again (review of
  #287), so the list cannot be told only until that read lands.
- **Kept before the relay confirms, and shared with only after** (review of #287). The
  screen keeps the viewer (`add`, `confirmed: false`), sends the confirmation, and marks
  them confirmed once the relay has taken it (`confirm`); one the relay refused is
  dropped (`drop`). Until confirmed a viewer is on neither the list (`list`) nor what
  is sealed to (`sharingWith`), and their keys and name are held, since the relay may
  have taken them. So neither order leaves the two disagreeing: a confirmation refused
  leaves a pending entry to drop, and a crash between the relay's answer and the write
  leaves one to settle. **They are settled whenever the relay is asked where sharing
  stands** (KV-290), against its viewers (`GET /v1/deliveries`, as KV-283 reads a lost
  confirmation): listed is confirmed, not listed is dropped, no answer is asked again. A confirmed viewer is never
  dropped here: ending a share is #45's, at the relay as well (KV-300, after the sharing screen).
- **Only for a person on this computer's list now** (review of #287). The store asks the
  history (`isPerson`) as a viewer is added, so nobody is kept for an id that never was a
  person, or for one removed while the approval screen was open. **A person removed with
  viewers kept** leaves shares nobody's screen can end: #45 ends each of a person's shares,
  at the relay and here, before the person goes, and until it does the removal path
  refuses a person who has viewers, or whose viewers cannot be told (KV-290).
- **A file that will not open is kept, and never replaced here.** Writing a new list over
  it would forget viewers the relay still delivers to, with nobody able to see them or end
  their access. So nobody is added over it, and the list says it cannot tell who has
  access rather than that nobody does; #40's screen must say so in those words, not show
  an empty list.
- **Read whole or not at all** (KV-181's habit): one entry that is not a viewer, or two
  with the same share id or a key in common, and the file is not one this app wrote. A
  name and a person id are read only as text, so a rule that moved between builds does
  not cost the person their list, as it does not cost a person their name (review of
  #200; the person id in review of #287). The stricter rules hold when a viewer is added.
- **One key pair is one share.** Keys already on the list, confirmed or pending, in
  either place and for any person, are refused, as the relay refuses to confirm keys that
  are a viewer's already (`takenBy`). The rule is the relay's key model, which knows no
  person, and the device holds the same one because its file does. It is not one phone
  per person: KV-18's many-to-many is a caregiver pairing once for each person they
  follow, with a key pair for each (review of #287). The refusal says that, and does not
  say the phone already sees these check-ins: it may be another person's share.
- **Not here:** each viewer's stream number and last envelope (#41). Removing a confirmed
  viewer is KV-300's, after the sharing screen.

**Sharing, joined up in the main process (KV-290).** Built 2026-12-09, ahead of #40's
screen (`app/main/sharing.ts`, `app/main/relay-address.ts`). The keys, the relay client,
the pairing and the list of viewers were each built and tested alone; this makes them
one, in the order decided above, behind nine IPC calls for the screen
(`app/shared/sharing.ts`). Words and states only cross: the device's keys, its signer, the
client and the viewers' keys stay in the main process (KV-282), and a test holds that no
answer carries a viewer's key.

- **Where sharing stands** is one call, in the order it is set up:
  - not offered here: no key store (KV-231), the key not on disk yet, or more than one
    person who takes readings (KV-18, T2) until the screen gives each a lock
  - a file that will not open: the keys, the list or the address, each in words, and
    the history, whose people decide the last gate
  - no relay yet
  - a relay that did not answer, in the relay client's words
  - not enrolled
  - ready

  Each call that opens, keeps or sets up asks the gates again, so a second person added
  mid-setup stops a pairing from opening or a viewer from being kept. Two do not, on
  purpose (review of #291): **closing**, since a pairing held must always be closable,
  and still asks the relay whether a lost confirmation landed; and **polling**, which
  moves on the pairing that `open` let through rather than read the whole history every
  few seconds to count its people. Only "unreachable", "not enrolled" and "ready" ask the
  relay anything, and they ask it once: whether it knows the device and whom it holds
  are one read of `GET /v1/deliveries`.
- **The relay's address is sealed with the operating system's own key**, and read only
  when it is, as the list of viewers is. An address edited by hand points the device at
  another relay: one that does not know it, so sharing stops, or one that takes what it
  is sent, so the envelopes, sealed to the viewers either way, and when they were sent go
  there. Nobody but the person here chooses the relay. Kept as the origin `addressProblem`
  passed, read back only as text, so an address a later build refuses is said, and can be
  replaced, rather than lost.
- **The keys are made when the relay's address is first kept**, the start of setting up
  (KV-280), and only once the address has passed: a mistyped one makes nothing.
- **Starting sharing again, where the keys will never open (KV-357).** Decided 2026-12-30, for
  T14's case of a device still here and its keys gone. The screen offers it only for keys
  that are `lost`: the key store is here and answered, and the file is damaged or sealed under
  another key. Not while they are locked; not where no key is held, which another start may
  hold; not for a file a newer version wrote.
  - **The keys are read again once the person has said yes, before anything moves** (review of
    #358). Keys that open after all, as when a lost profile is put back, can still end each
    share at the relay, and must not be left without the list of whose shares those are.
  - **All four files go, and none is deleted**: the outbox, the relay's address, the list, then
    the keys, moved as a history is (`moveAside`, KV-98). Each belongs to the device those keys
    made it, and a list left behind would name viewers this computer can neither send to nor
    end. The keys go last: until they go, this computer is one whose keys are lost, and
    starting again is offered. The outbox goes before the list, since the list changing has the
    outbox filled for whoever is on it: for nobody, which would empty one still here (review of
    #358).
  - **All four or none** (second review of #358). One that stops part way has every file put
    back at once, and one ended in the middle, as by a power cut, as the app next starts, before
    anything reads them: the folder holds a file, `unfinished`, from before the first goes until
    after the last has. Finishing what was left was tried first, and every reader of half the
    files had to be right about it: keys that open after all had no relay's address, and the
    outbox was begun again from the list. An outbox begun again meanwhile gives way to the one
    put back, since with the keys lost nothing in it was sent. While a file cannot be put back,
    neither starting again nor keeping a relay's address goes ahead, and the screen says so.
  - **In one folder for each time**, `sharing-set-aside-<day>`, with `-2` for a second the same
    day (review of #358), so that a key put back later is found with the list and the outbox it
    goes with.
  - **The address goes too**, though it is the household's and not the device's (review of #358).
    Under a lost key it does not open either, so it could be kept only where the keys' file
    alone is damaged. And new keys are made as an address is first kept (KV-280), so one already
    there would need a second way to make them.
  - **It ends no share, and every word it is offered with says so.** Nothing here can sign that
    one ended, so phones keep what they hold, and what waits at the relay can still be
    collected. The recovery card is said first, on the screen, and can be used at this computer.
  - **The relay is not asked to make an exception.** It holds one check-in device, and lets
    another in only after a card's 72 hours (T17): a way round that for a computer that says its
    keys are gone would be a way in for anyone who says so. The screen says why there may be no
    token until the relay has this computer enrolled; it does not say that nobody else can see
    the check-ins. A file of its own says that this is under way (`sharing-started-again`), and
    goes once the relay has: the folder stays for good, and a relay that forgot this computer
    long after would be put down to it (review of #358). It is not in the folder, since what it
    says of the phones from before is as true once somebody has deleted that.
  - **Confirmed in main's dialog**, as clearing the list is (KV-342): once the list has gone,
    this computer cannot say whose phones those are. It names them where only the keys are damaged.
  - **Not covered:** macOS, where a lost key looks like a dismissed prompt and reads as `locked`;
    and a list or an address damaged on its own while the keys still open, which is said and
    left as it is. There the keys could still end each share at the relay, so setting them aside
    would throw that away.
- **The relay changes only while nobody has access from here, and no pairing is open
  there.** A viewer kept is a viewer at one relay; moving is starting again, which is
  #45's. A pairing open at the old relay would leave the phone waiting until it lapsed,
  so it is closed first (review of #291). An address a later build refuses is said with
  the way out that fits: set it again while nobody has access, or wait for #45.
- **One pairing at a time, over the client for the address kept.** Approving a code keeps
  the viewer, pending, before the confirmation is sent, once for that pairing however
  often it is asked again; whatever a call comes to is settled on the list straight away:
  confirmed is marked, closed is dropped. A pending viewer whose pairing is still open is
  left to it when the rest are settled, since its confirmation may yet land. **Dropped
  only against the whole of the relay's list** (review of #291): one entry that cannot
  be read could be the viewer, so the answer is "cannot tell", and nothing is dropped.
- **One call at a time**, so settling the list never runs beside a confirmation. Reads
  that ask no relay (who has access, the pairing as it stands) skip the queue, so a slow
  relay does not hold them; a poll or a status asked while the same one waits, with
  nothing queued after it, is answered by that one rather than piling up.
- **Removing a person waits for their shares to end** (above), asked and done in one turn
  of that queue (review of #291), so no approval for them lands between the two. The
  refusal says someone can see their check-ins, or that this computer cannot tell. It
  can wait behind a call to the relay; holding the removal and an approval apart is what
  the queue is for.
- **Every refusal comes back in words** (review of #291): `{ ok: false, words }`, with
  `problem` on an approval when the name or the keys are what to put right. Only a call
  the screen would never make, one malformed, throws.
- **The page can drive every step**, and nothing tells its calls from the person's, so code
  in it could set sharing up on its own: #36's T8, reopened by KV-290, as KV-292 records.
  The page's ways out past its CSP that were tried were closed in KV-294. **And since
  KV-296, the steps that keep something which sends somewhere new are confirmed in a dialog
  the main process draws** (`app/main/confirmation.ts`), which the page cannot answer:
  - **Which steps:** keeping a relay, approving a viewer, and keeping a SmartSpectra key,
    which decides whose vendor account is told when each reading runs (T10). Not enrolling,
    opening or closing a pairing, or forgetting the key: none of them sends anywhere new.
    Since KV-300 also removing a viewer, which sends nowhere new but is T2's harm if the
    page can do it alone, and taking someone being removed off the list without the relay
    (review of #301). Since KV-340 making or replacing the recovery card, and cancelling one that
    was used.
  - **What it shows is main's own copy of what will be kept**, never the page's request
    repeated: the relay's origin as parsed; for an approval, the person's name from the
    history, the viewer's name as the list will keep it (normalised, and through
    `checkName`, so it holds no break that could draw a line of its own), whether the pain
    note is shared (T11), the day the viewer's history would begin, from main's own reading
    of the history (`shareSetStart`; review of #299: the page's copy is a preview of it),
    and the code from main's own pairing; for a key, its last four
    characters, since it is typed into a password field, with where to check them (the
    SmartSpectra page) and the ending of the key it would replace (review of #297).
  - **Asked last, before anything is kept.** Every other check runs first, so a step refused
    anyway asks nothing; then the dialog; then the keys, the address, the viewer or the key
    are written. The relay kept, typed again, the key in use, typed again, and an approval
    asked again for a pairing whose viewer is already kept, change nobody's account or
    address and ask nothing: a question that only repeats the person teaches a reflexive yes.
  - **Only a yes keeps.** A no, a question nobody answered in time, and one that could not be
    shown (no window) all keep nothing, and the page is told which. An approval answered
    with anything but yes also closes its pairing (review of #297), so the page cannot put
    the same phone to the person again until a yes comes by reflex. It has a third button,
    "The codes differ", which closes as KV-283's mismatch does, in its words.
  - **Refusing is the default**, by Enter and by Escape alike: the dialog can open while the
    person is typing on the page, and a stray Enter then refuses.
  - **Drawn over the window that asked.** Sharing's queue waits while it is open, so nothing
    kept changes between the question and the answer; a poll asked meanwhile waits too. So
    the question ends by itself (review of #297): after `CONFIRM_FOR_MS`, three minutes, and
    for an approval no later than its pairing does, Electron closes the box through an
    `AbortSignal` as if it were refused, and the answer is `timed-out`.
  - **Held where it is set:** `setRelay` and `approve` take the `confirm` as an argument, so
    no call keeps either without one, and `tests/confirmation.test.ts` holds, from the
    source, that each of the three handlers passes the one `confirmIn` draws, that the key
    is asked about before it is kept, and that no module in `app/main` asks a question in a
    message box anywhere else, by `showMessageBox` or `showMessageBoxSync`. The viewer list's
    `add` takes its question as a required argument too. Error boxes, with one button, and
    the export and import file pickers are not questions, and are not counted.
  - **Seen in the built app** for a relay and a key: the dialog read through UI Automation
    showed main's words with the refusal holding the keyboard focus, an Enter the page sent
    left it unanswered, and each answer did what it said. The approval's dialog is drawn by
    the same function; it was not seen live, there being no phone to pair yet (#42).
  - **What it does not stop:** a person who says yes without reading, which the code an
    approval shows is there to catch (the phone must show the same), and a page that opens
    dialogs the person keeps refusing, a nuisance rather than a share. The per-person lock
    (T2) is still #40's screen's.
- **The screen (KV-298):** `SharingSettings.tsx`, a section of the dashboard after the
  people it is for. It asks main for everything and keeps nothing: it says where sharing
  stands and takes the relay's address and the enrolment token. It opens a pairing and
  shows what the phone needs, the relay's address and the pairing's id in two groups of
  five. It asks every `POLL_MS` (3 s) while the pairing is open, the code included, as
  main's `pairingOpen` reads it (review of #299): at the code a poll only ever closes the
  pairing or finds it confirmed, both for the person to see before approving, and the form
  being filled in is not drawn again. It shows the code, then the person's decision, and a
  closed pairing's words. Last comes who has access, or that this computer cannot tell.
  Status, access and any pairing held are read before anything is drawn, each read caught
  on its own, and the same whichever step of setting up ends ready.
  - **The decision is on one screen, as KV-31 asks:** whose check-ins and who will see
    them, the readings, your answers and what the app made of them (KV-32's sentence,
    worded to the person, whose decision it is), the pain note, off unless chosen (T11),
    and the date the viewer's history would reach back to. That date is `shareSetStart`,
    named in the zone the check-in was taken in (KV-28), or "from now on" when nothing
    would be sent. Approving waits until that date is known. A date that cannot be worked
    out holds the approval back rather than approve without it. Main's dialog states the
    same date from its own reading, so the page's is a preview, not the only place it is
    said.
  - **Once yes is said, the screen shows who main kept**, not its own fields (review of
    #299). If the relay does not answer the confirmation, the viewer stays kept and the
    code stays; a confirmation asked again sends the viewer kept, whatever is typed. So the
    code step carries `kept`, the fields become read-only with main's copy in them, the
    screen says the relay has not answered, and the confirmed step names the viewer as kept.
  - **Focus moves to a new step's heading only while the person is working in the
    pairing's box**; otherwise the step is said in a live region and the focus left alone,
    so a poll never takes it from someone typing elsewhere on the dashboard. The first
    drawing moves nothing. A name problem is said under the name field, which is described
    by it; keys already held, which no name puts right, and anything else are said once, in
    the step.
  - **It says what the list is not.** No check-in was sent to anyone yet (#41): that line
    was untrue from KV-304, and stayed on the screen until KV-311 replaced it. The second
    line, that nobody could be taken off it, went with KV-300.
  - **Seen in the built app** against a local relay, with a stand-in phone built from the
    relay's own test helpers: keeping the relay, enrolling, a pairing reaching its code by
    polling, approving through main's three-button dialog, and refusing in it, by the
    codes differing and by a no.
- **Still #40's:** the per-person lock that lifts the more-than-one gate (T2), and a QR
  code beside the pairing's id. README's privacy section was rewritten with the screen, the first time anyone
  can make the app send (decided 2026-11-05).

**When check-ins reached each viewer (KV-311, #40).** Built 2026-12-27: T1's defence, which
KV-308 found was not there to see. Under each viewer in *Who has access*, the sharing
screen says when their phone last fetched check-ins, with each time in the last 30 days to
open.

- **From the relay's record only.** `fetchedIn` (`app/main/fetched.ts`) reads `fetchedAt`
  from `GET /v1/deliveries`, never `ackedThrough`, which is the viewer's own word. Each
  viewer is read apart (review of #312): a time out of shape, one still to come by more
  than `REQUEST_WINDOW_MS`, more of them than the relay keeps, or a viewer listed twice
  makes that viewer not known, and hides nobody else. `viewersAtRelay` still reads the same
  answer whole or not at all, because it decides who is confirmed.
- **Not known is never said as nothing, nor left unsaid.** No answer, a viewer the relay
  gave no usable record of, and one listed since it was last asked are each said as not
  known. Only a list the relay gave, empty, is "no record in the last 30 days".
- **"Fetched", never "looked"** (KV-224): what the relay records is a hand-over of
  something new. Nor "collected", which the dashboard's line uses for an acknowledgement.
  Under the list, once, it says what the times are not: how often the app was opened, sure
  to be something new to the phone (a reseal), exact (the replay after a restart, T1), or
  evidence against a viewer who runs the relay (KV-35). A list of 256 says it may have been
  cut, counted before any time outside this computer's own 30 days is left out.
- **Gated as removing is**, on the list, the keys and an address, not on what setting up
  needs: who to remove is what it is for, so it is told where sharing is no longer offered.
- **Asked when the list is drawn, when who is on it changes, and by a button.** The first
  drawing uses the answer `status` has just read, once, within ten seconds and only for the
  list it settled, so it asks the relay nothing more. That answer is held in memory and
  never written: it is the most revealing record in the system. An answer for a list since
  changed is not shared with whoever asks next. The list and its Remove buttons are drawn
  without waiting, and the last answer stays on screen while it is asked again.
- **The page's asking is limited in main** (T4), in `app/main/ask-limit.ts`, before each
  request is signed. A pairing, removals, and everything else the page can ask for each
  have a limit of their own, ten at once and then one a second, and the outbox another,
  forty at once and then one a second. So none uses up another's: a pairing's stall
  (`REVEAL_WAIT_MS`) allows for answers, not for waiting here, and its own polling, two
  requests every 3 seconds, stays inside its own limit. The cost is that code in the page
  using all three can make thirty requests at once and then three a second, not ten and
  one. A request past a limit waits; it is
  not refused, which the screen would have to tell apart from a relay not answering. The
  rate is on requests, not on calls over IPC, because one call can make several. The outbox
  is limited too because the page can start a pass, by changing who is sent to. The clock
  is one that only goes forward.
- **A backlog cannot hold up a removal** (review of #312), which a limit alone made worse:
  every call waiting now cost a second. In `app/main/call-queue.ts`, at most eight calls
  wait and the next is refused; and removing a viewer, or taking one off the list, runs
  next, behind only the call already running. The same one asked again while it waits is
  one call, since finishing a removal asks the person nothing. What a page can still do is
  hold one call running, or put a dialog of its own in front of the person (KV-296).
- **Offered unprompted since KV-313**, below, which #42 waited for (review of #312).
- **Seen in the built app** on a scratch profile against a local relay, with a stand-in
  phone: "no record" once Ana was approved and sent to; one time, after her phone fetched
  the same envelopes three times and acknowledged none; "not known", with the list still
  there, once the relay was stopped. The page then asked without pause for ten seconds,
  and 21 requests reached the relay. Run again after the review of #312: one drawing of the
  screen made one request, and with 600 junk enrolments queued by the page, 591 were
  refused and removing Ana ran straight after the one already running, her phone then
  answered `410`.

**The list, offered without anyone asking (KV-313, #40).** Built 2026-12-27: the last of
KV-31's "offered unprompted, periodically: a list nobody revisits protects nobody", which
T1 rests on and #42 waited for. KV-31 left when, where and how open; these are decided here.

- **After a check-in, every four weeks.** The person is at the computer then, as they may
  not be at any other time, and a check-in is what gets sent. Four weeks
  (`ACCESS_SHOWN_EVERY_MS`), because the relay keeps each fetch for 30 days: with a
  check-in every day none goes by unseen. With one less often some can, and the list says
  it covers only 30 days. Someone who takes no check-ins is not shown it, and nothing new
  of theirs is sent.
- **Counted from when it was last shown, or from their first viewer's approval** where that
  is later: approving is itself seeing who is let in. A date from before everyone on the
  list now is of another list, so the sharing section does not give it as this one's.
- **Beside the check-in, never in its way.** The check-in is saved and the dashboard drawn
  before it is asked for; it covers nothing, takes no focus and is said to a screen reader;
  and whether it is due is read from this computer, never from the relay. The relay is then
  asked who fetched, as the sharing section asks, and the list does not wait for it.
- **To the person, about their own viewers alone.** It is worded to them and sized as their
  other screens are (KV-20), because going on sharing is their decision, as approving was
  (KV-31). Each viewer can be removed from it, through the same dialog. Where more than
  one person's check-ins are shared, each has a date of their own.
- **Closing it counts as shown**, and leaving it open does not: it comes back after the
  next check-in. Turned to someone else and back, the dashboard still has it, not closed.
  **A limit:** the app cannot tell who closed it. A caregiver at the
  computer, or a viewer standing there, can close it before the person has read it (T2).
  So the sharing section always says when it was last shown and when it will be next.
- **The date fails towards showing it.** `app/main/access-shown.ts` keeps it in
  `access-shown.json`, sealed like the rest of sharing's files, so a date written in by
  hand is not believed. A file that will not open, and a date still to come, count as no
  date. Unlike the others, it is written over when it will not open: all it loses is a
  date. One only out of reach for now, as a dismissed Keychain prompt leaves it, is not: it
  holds other people's dates too (review of #314).
- **Main decides when it is shown, and when a closing counts, by one rule** (review of
  #314): it is due, and a check-in of theirs has been taken since it fell due. The page can
  say only that it was closed, and at any other time nothing is kept. Checking only that it
  was due was not enough: said on every start of the page, by a fault or a dependency gone
  bad, it would be taken on the day the list fell due, before the check-in that shows it,
  and again four weeks on, and the person would never see it. A check-in already under way
  as it falls due does not count, and it is shown after the next.
- **Seen in the built app** on a scratch profile against a local relay, with a stand-in
  phone, a capture and its saving stood in for (there is no camera in that run), and the
  app's and the relay's clocks moved on: not shown after a check-in just after approving;
  four weeks on, not shown on opening the app, and shown after a check-in, with the time
  Ana's phone had fetched; left open, shown again after the next; closed, not shown after
  the one after that, with the day in the sharing section; and four weeks later, Ana
  removed from it, her phone then answered `410`. Run again after the review of #314, with
  only the reading stood in for and each check-in scored and saved by the app: the same,
  and the page saying five times over that it was closed kept nothing, either once it was
  due but before a check-in, or two weeks after it had been closed.

**Removing access, from the check-in device (KV-300, #45).** Built 2026-12-13: the
device's half of #45's first box, and #40's "remove access from the same screen". The
relay could already end a share (`DELETE /v1/viewers/:key`, KV-33); nothing on the device
asked it to.

- **Confirmed in main's dialog first**, as KV-296's three steps are, though it sends
  nowhere new: a page that could end a share alone could cut off the one viewer who might
  notice (T2's harm), and ending is silent by #31's design, so nobody would be told why.
  It names whose check-ins and the viewer, says what removal does and does not reach, and
  keeps sharing by default. A removal already confirmed and not yet finished is not asked
  again.
- **Marked before the relay is asked.** Once confirmed, the viewer is kept as *being
  removed* (`ending`, the time it was confirmed; the list's file is version 2, and
  version 1 is read as nobody being removed), and `sharingWith` refuses them, so nothing
  more is sealed to them even if the relay never answers. Then the relay is asked; a 204
  takes them off the list. **A 404 alone does not** (review of #301): the relay sends one
  for a route it does not have too, and so can a proxy in front of it, so it is checked
  against the relay's own list of viewers (`GET /v1/deliveries`, read whole or not at all),
  and only a list without them takes them off. Anything else leaves them being removed,
  and so does anything that fails once they are marked: it is said as being removed, never
  as nobody removed.
- **Never shown as gone before it is.** One being removed is listed as such, with a way to
  finish it, and settled each time sharing is asked where it stands, with the pending
  ones (KV-290): still listed at the relay is asked to end again, no longer listed is
  taken off. Who has access is read, and removal offered, whatever step sharing is at.
- **Gated on what removing needs, not on everything setting up does** (review of #301;
  decided 2026-12-13). Marking needs only the list; asking the relay, the keys and an
  address this build accepts. A history that will not open, a second person added since
  sharing was set up, or an address kept by another build stops setting up, and does not
  stop removing. Revoking is the direction that fails safe, and #31 makes it immediate with
  nobody's sign-off: a viewer who is the danger (T1) must not stay because of a gate
  removing does not need. The strict gate would not have answered T2 either, since
  presence is enough wherever sharing is offered; the dialog is what stops the page doing
  it alone.
- **A way out when the relay is gone for good** (review of #301). Someone being removed
  can be taken off the list without the relay, in a dialog main draws that names the relay
  and the day they were removed, says that a relay still running leaves their phone able
  to collect what waited there and untold that sharing ended, and defaults to keeping on
  asking. Without it, a relay that never answers again would hold the device to it: the
  address cannot change while anyone is listed. Nothing is decided by time on its own.
- **What it cannot do, said in the dialog and the README:** a phone that never connects
  again keeps what it holds (#31's limit), and the removed viewer is told only that
  sharing ended (`410`, with this device's signature that it did since KV-317, which is what
  the phone deletes on). Deleting the copy on the phone at its next contact
  is the caregiver's client's: #42's scope carries it as a box of its own, so the client
  cannot ship without keeping the promise the dialog makes.
- **For #41:** `sharingWith` refuses one being removed, so the outbox's loop must choose
  its viewers by `confirmed && ending === null`, never by catching that refusal.
- **Seen in the built app** against a local relay, with stand-in phones: a refusal kept
  the viewer; a removal with the relay stopped listed them as being removed and said so;
  opening sharing once the relay was back finished it, and the phone was then answered
  `410`; and a removal with the relay up took the viewer off at once. The review's changes
  were checked in tests, not in the built app.
- **Since KV-351** (*A relay that has forgotten*, below) someone taken off the list is
  remembered by their key, so one the relay lists again, or never ended, is ended again.

**The outbox's streams (KV-302, #41).** Built 2026-12-13, the first half of #41: what
each viewer is to be sent, kept on the check-in device. Filled by the app since its
second half, KV-304 (*The outbox sends*, below), which wired the fill in with what posts
and acknowledges.

- **What an envelope's record holds** (`core/sync/message.ts`): one message per
  check-in, `{"kind":"check-in","record":…}`, the record exactly what `toShared` returned
  for that viewer. The kind is said so deletions can travel in the same stream as a kind of
  their own (KV-325, *Deleting on the phones*, below); a client that does not know a kind, or whose `checkShared` refuses
  the record, holds that message aside and reads on, as KV-181 does for a record — the
  envelope around it has already been checked and linked, and refusing the stream would
  cost the caregiver every check-in after it. Lives in `core/` so #42 reads it with the
  same code. **A stream's order is the order check-ins were given, not taken:** one
  restored after newer ones comes after them, so a client orders by `capturedAt`
  (review of #303).
- **When a viewer's history begins is kept, not worked out again** (review of #303).
  The approval dialog shows `shareSetStart` over the history as it stands; the yes comes
  back with that start, and it is kept with the viewer in the same write
  (`ApprovedViewer.from`, the list's file version 3), or null for one approved with
  nothing to send, who gets check-ins from their approval onward. Worked out again when
  the stream first opens, the start could move *earlier* than what the person was shown —
  a check-in deleted from the usual, or older ones restored, widen the window — which is
  history nobody agreed to share (KV-32). A viewer kept before version 3 reads as from
  their approval onward: their date was shown and not kept, and that sends less than was
  agreed, never more; nothing had been sent to anyone before it.
- **Which check-ins a stream gets** (`shareSince`, beside `shareSet`): this person's,
  captured at or after that start, through the same filter (`theirsInOrder`), so the two
  cannot drift; a test shows a stream filled right after approval holds `shareSet`.
- **The file** (`app/main/outbox.ts`, `outbox.json` beside the list): kept as the list of
  who has access is (KV-286), sealed under the operating system's own key and never
  written plain, written whole, read whole or not at all, and one that will not open kept
  and never written over — a new outbox would restart every stream at 1, which the
  viewer's app refuses as a broken chain. For each viewer: their key, the next number and
  the last link, the ids of the check-ins given (exactly one for each number), those left
  out, and the entries not yet acknowledged. *Changed in KV-304:* each entry is sealed
  once and kept so, and a repost is the same bytes (below).
- **A check-in too long to send is left out, not a block** (review of #303). Each is
  checked to fit a sealed envelope before it is numbered; one that does not is kept as
  left out — never numbered, never tried again, said once — and the rest are given. The
  largest real check-in, a 2,000-character pain note in four-byte characters, fits with
  room to spare; this is for a field `toShared` sends one day that does not.
- **Kept until acknowledged, not forever.** The relay is the authority on what a viewer
  acknowledged (KV-39), so an entry it has acknowledged goes, and what stays is its
  number and link. What that gives up: a relay restored from an older backup that says a
  viewer acknowledged less than they did (T21) cannot be sent those entries again. It does not
  need to be: the phone has them, and the relay is told so (KV-351).
- **Why the app did not fill it until sending** (review of #303). Filled with nothing to
  empty it, every shared check-in would stay in `outbox.json` for as long as the share
  lasts — one the person deletes included, where before a deletion took every local copy.
  That is a second history. So the filler (`app/main/outbox-fill.ts`, no Electron) was
  wired into main only with what posts and acknowledges (KV-304), so an entry lives only
  until its viewer has it. It runs after a check-in is saved, after a restore, after a
  deletion and after starting a new history, after each change the list makes to who is
  sent to (`tellingOnChange`, which a test holds to every method of the list), and at
  start; who is sent to is `confirmed && ending === null`, and anyone else's stream is
  dropped; one pass at a time, a fill asked for during a pass gets one after it, and
  nothing waits on it.
- **Seen in the built app** before review, with the fill wired as it then was, on a
  scratch profile against a local relay with a stand-in phone: approving Ana through
  main's dialog, which named 25 November, gave her stream the fifteen check-ins from that
  day, the first linked from `FIRST_LINK`, with the share's id in place of the person's
  and neither the pain note nor SDNN; the file on disk held none of it readable; the
  relay held nothing for her; a restart left the file byte for byte the same; and
  removing her dropped her stream. The review's changes are checked in tests.

**The outbox sends (KV-304, #41).** Built 2026-12-16, #41's second half: each viewer's
waiting entries posted to the relay, sealed to them, until the relay says they have them.
`app/main/outbox-send.ts`, no Electron; the sealing is the key store's
(`deviceKeys.sealer()`), which hands out a function and never the keys, and the relay
client is sharing's (`relayToSend`), handed to the sender alone and never past IPC.

- **One pass, after every fill, in one queue.** Main's `changed()` asks the sender for a
  pass, and each pass fills the outbox first and then sends it, inside the sender's own
  queue: a fill never runs while a pass seals or posts (review of #305), so nothing taken
  out can be sealed or posted halfway. Nothing waits on it, and the reply to a check-in
  never does. A pass reads `GET /v1/deliveries` first:
  what each viewer acknowledged lets entries go, and `highestWaiting` says what the relay
  still holds. Then it seals what is due and posts, a viewer's entries apart from every
  other viewer's, in batches the relay takes whole (64 envelopes, and under what a post
  may weigh at the slowest uplink).
- **Sealed once, kept, and posted again as the same bytes.** A repost after a lost answer
  is then exactly what the relay already holds, which it counts as `held`: no write, its
  wait not restarted, and no new delivery in the viewer's access history (#30, KV-224).
  A fresh seal of the same text each time would differ in every byte, and the relay would
  take each as a new delivery. The seal is kept in `outbox.json` beside the entry,
  sealed again there under the operating system's key, and only while the entry still
  says what it was sealed over (`outbox.json` has been at version 2 since this, and 3 since
  KV-325; a version 1 file, from before anything was sent, reads with nothing sealed).
- **What is due:** an entry the relay has not said it took; one above what the relay says
  it holds, or all of them when it holds nothing; and one whose bytes were first offered
  thirteen days ago and that the viewer has not collected (`RENEW_AFTER_MS`). That one is
  **sealed again** before the relay's fourteen days drop it, because the same bytes would
  be `held` and keep their first time; the new bytes are `replaced`, which restarts the
  relay's wait and shows, truthfully, as a new delivery. The thirteen days count from the
  first offer of those bytes, the earliest the relay's own time can have started, never
  from a repost it only held (review of #305). So a phone off for six weeks (KV-33) still
  finds its check-ins waiting.
- **What was handed to the relay is never changed** (review of #305). An entry is marked
  `offered` before each post, answered or not, and never unmarked: the relay may hold it,
  and a phone may have fetched it, which is not the same as acknowledging it. Changing its
  number, its link or what it says would break the chain that phone holds, and every
  check-in after it would be refused there for good.
- **A check-in deleted before it was ever offered is taken out**, before each fill: an
  entry whose check-in is no longer in the history — deleted on its own, with its person,
  or with the history — goes, and the entries after it, none offered either, are numbered
  again and linked again, so the relay never sees those numbers and the phone never learns
  there was one. One offered already is followed by its deletion (KV-325), an appended
  message that changes no link already sent. Most entries are offered seconds after the check-in is saved, so this
  mostly covers a deletion while the relay could not be reached. An unreadable history
  takes out nothing.
- **Each viewer stops only their own (T21).** A viewer the relay does not hold (422), one
  whose mailbox is full (507), and a relay whose acknowledgement is behind what it said
  before, as one restored from an older backup would be, or ahead of what this device
  gave, are each logged and not posted to; the rest are sent. The relay's acknowledgement
  is believed only forward. The reason is kept with the sender for each viewer until a
  pass finds otherwise, and the dashboard says it (review of #305). One it does not hold, or
  says less of than before, is told again first (KV-351, below), so the line is for one the
  relay would not take back.
- **Retries:** a relay that does not answer is tried again after 30 seconds, doubling to
  fifteen minutes; while anything waits uncollected, it is asked again every five minutes;
  with nothing waiting, nothing is asked again by itself: a pass a check-in or the app's start
  sets off asks once, to see that the relay agrees who has access (KV-351). One timer at a time; a pass asked for during one
  runs after it. A failure of the outbox itself is reported and backed off, never taken
  for the relay being unreachable. So is a store that is kept but cannot be read just now
  — the list, the outbox, the relay's address or the device's keys still locked after a
  slow start (KV-175) — rather than waiting for the next check-in (review of #305). With
  no relay or no keys at all, nothing is tried, and nothing is said of the relay.
- **What the dashboard says** (`DeliveryLine`, under the latest check-in only): for each
  viewer that check-in is for — theirs, confirmed, not being removed, from their start —
  whether their phone has it, it was sent and not collected, it is not sent yet (with
  since when the relay has not been reached, and the day when it is not today), the relay
  will not take their check-ins and why, or it is too long to send. Main answers from
  `outbox.json`, the list and the last pass; it never asks the relay for it. It is read
  again every thirty seconds while a phone may yet collect it. One line per viewer, by
  share id, so two of one name are two lines. Never for the demo.
- **Still open:**
  - **A phone lost and never removed** stops acknowledging, so its stream grows with
    every check-in, and it is posted to until its mailbox is full, which the line then
    says. *Who has access* says when it last fetched anything, before it gets that far
    (KV-311). Any ceiling is a ticket of its own.
- **Seen in the built app** on a scratch profile against a local relay, with a stand-in
  phone that holds its own keys: approving Ana through main's dialog, which named 25
  November, sent her fifteen envelopes at once, each opened with her key, linked from
  `FIRST_LINK` in order, with the share's id in place of the person's and neither the
  latest check-in's pain note nor SDNN. The line under the latest check-in said it was sent
  and not collected. With the relay stopped, deleting the check-in at stream 12 left the
  line saying it was not sent and since when the relay had not been reached; restarted,
  the relay was reached again within a minute, unasked. (That run withdrew stream 12 in
  place, as the code then did; review of #305 found a phone that had fetched it would be
  broken by that, and it is now left as it was.) Acknowledged through 15 by the phone, the
  next start let all fifteen go and the line said Ana's phone had it. The outbox on disk
  never held a message readable. The line is read again every thirty seconds, so after a
  deletion on the same screen it can trail by that long.

### The caregiver's client (KV-34)

Decided 2026-10-01, revised in review of #178. **The caregiver's client is the dashboard's
own React code, built on `core/` and the existing dashboard components, shipped inside a
native shell (Capacitor) — with its web code inside the signed app, never fetched.** For
Android only, for now (KV-337, below).

Three facts decided it more than any general comparison:

- **The components are already portable.** `SessionCard`, `TrendChart`, `SectionBoundary`
  and `boxes.ts` are plain React for the browser, with no Electron in them. That is where
  the product's care lives — the not-flagged band and its notes (KV-165), the sections that
  fail alone (KV-163), the cards that never rescore (KV-32). A caregiver's chart should be
  *the* chart, not a second drawing of it that can drift from the first. `core/` imports
  nothing from Node except the JSON-file store, and the viewer does not reuse that file: it
  implements the same `SessionStore` seam over the phone's own storage, keeping the file's
  discipline — never read a record from a newer format as one it knows, check the shape of
  what is read, write so a crash leaves the old copy — since a newer desktop app is exactly
  where its records will come from (#30, #42). Not the check-in device's way of refusing,
  though: see *What a record carries on its own*.
- **A web app served live would weaken KV-33.** Whoever controls the server that sends the
  page can send code that reads the viewer's keys, to one viewer or all of them, on any
  request, with nothing to show it happened — the standing weakness of end-to-end encryption
  in a browser. A shell carries a different risk: its code and plugins are fixed in a
  signed build that changes only by a new release, through review, to everyone at once.
  That is the smaller surface, and it is the reason for the shell — **but only while the
  web code ships in the bundle.** Capacitor can point its webview at a remote page
  (`server.url`), and live-update services push new JavaScript into an already-signed app;
  either puts the browser's weakness back inside it. So a release build has no remote page
  address and no over-the-air JavaScript updates, and #179 makes that a check that fails
  rather than a rule someone remembers.
- **The phone does what the web does badly here:** a native push for the daily summary, which
  KV-43 then did without (a reminder the phone sets itself, which no web page can), and which
  mattered for the iPhone, where a web app gets one only once added to the home screen, and not
  for Android, where a web page can have one too (KV-337); the phone's own secure storage (the
  Keystore) for the viewer's keys (KV-33); and **an app lock** — the client opens only after the
  phone's own authentication (face, fingerprint or passcode), so a phone picked up unlocked does
  not open its check-ins (#36's T5). The lock is its own plugin, and so part of #179's list.
  **Built for Android** (KV-327, below), with no plugin but ours.

**Options not taken.** An **installable web app** shares the reuse and avoids app stores, but
ships its key-holding code from a server on every load, and has weaker key storage and, on an
iPhone, weaker push. Weighed again when the iPhone was put off (KV-337), since an iPhone app is
most of what it would save, and still not taken, for the reason above that does not depend on the
phone: whoever controls its server could send code that reads the viewer's keys, on any load. That
the Android shell is already built only makes it cheaper to keep. **React Native** keeps native
push and storage and reuses `core/`, but redraws the chart and the card — a second implementation
of the most carefully worded screens. **Fully native** apps reuse nothing.

**What it costs.**
- **A Play developer account** ($25 once), if the family installs through Play, internal testing
  included. **And review**, if it is listed (KV-35's tripwire 1), with the extra scrutiny
  health-adjacent apps get: its Data safety form, and no medical claims, which the product's
  "not a diagnosis" framing already keeps.
- **A second release channel.** An Android build needs a signing key that cannot be replaced
  once lost, and a trial by the family on real phones before any listing. #19 covers only the
  desktop installer, so #179 owns this.
- **Trust in the shell and its plugins** — native code on the phone that holds the keys,
  pinned and reviewed under #179 (#36's T9).
- **The reuse is partial.** The two screens that matter port as they are; what a caregiver
  needs around them does not exist in either app. The caregiver app is the many-people case
  — a parent with three children who each look, a relative following more than one person
  (#18) — so a person index, a switcher and a combined "today" view are new work for #42,
  not reuse (**built** in KV-321). (An aide with six clients was named here too; KV-35 puts that case outside
  the scope, behind its tripwires 1 and 2.)
- **A webview**, less native in feel than React Native.
- When the repo is split (#38), the shared components move to a `ui` package beside
  `core`: `core`, `ui`, the desktop app, the caregiver app, and the relay. **Done** (KV-318).

**Android only for now** (decided 2026-12-29, KV-337). It was to be iPhone and Android. Nobody who
would use it has an iPhone, and one would need a Mac to build on, an Apple developer account at
$99 a year, and the shell's own parts written again: storage, the viewer's keys, the app lock. So
it is put off, not ruled out: the client and its screens know nothing of Capacitor, which a test
keeps to the shell (`caregiver/tests/shell.test.ts`).

**A relay that has forgotten (KV-351, #45).** Built 2026-12-29. A relay restored from an older
backup serves a past (T21), and until now the check-in device noticed only what it could not
post. It is the authority on who has access, so it now tells the relay again, in
`app/main/relay-agrees.ts`, from the deliveries each of the outbox's passes reads.

- **Someone removed is remembered, by key.** `viewers.json` (version 4) keeps the signing key of
  everyone taken off the list, one never confirmed included, and whether the relay was known to
  have ended them: no name, no person, no date. Kept for good, since a backup can be of any age.
  Listed by the relay again, they are ended again with the device's signature, so what waited for
  them goes and their phone deletes its copy (KV-317). The same now ends someone taken off
  without the relay, should it answer later.
- **Kept past a new address too** (review of #353). An address changes most often because the
  relay moved, and nobody can be on the list when it does, so whoever was taken off without the
  old address answering is still a viewer at the new one. They are looked for as soon as it is set.
- **An ending the relay does not confirm is asked for again** (review of #353), in 30 seconds and
  then less often, and so is someone put back with no answer: until it is done, someone removed
  can still fetch. The same pass ends someone removed while they were being put back. A list that
  cannot be read just then is not taken for a removal.
- **Only someone this device removed.** A viewer the relay lists and this device has never
  heard of is left alone and not sent to: it may be the device's list that is the older one.
- **Someone approved is put back without pairing again**: `POST /v1/viewers/:key`, the
  device's alone, with the receiving key the person approved and how far their phone had got.
  The code was compared for these keys already. It gives the device nothing it did not have,
  as it is what confirms a pairing; the relay refuses a key whose share it has as ended, and
  anyone at all while a recovery card is in use. Their phone, which was told it is not known,
  carries on at its next contact.
- **A phone the relay says has less than before is put forward** by the same call, never back.
  The relay's earlier word is good: only the phone could sign that acknowledgement, and only
  what came after it is still here to send.
- **Asked at a check-in, a change to the list, or the app's start**, even with nothing to send,
  and only when somebody has or had access. It shows the relay's owner little more of when this
  computer is on (T4): the dashboard asks where sharing and the card stand as it opens. For this
  alone an unanswered ask is not repeated. A key store still locked is tried again, which asks
  the relay nothing.
- **Part of the outbox's pass, not one of its own** (review of #353). What may be posted depends on
  it, and one ask serves both. It never waits for the list to be written, since a write waits
  behind an approval's dialog, and it needs no key to seal with when nothing is to be sent.
- **A refusal is logged with its status**, and kept as why that viewer is not sent to.
- **Who was on the list, and off it, is read before the relay is asked**, so a removal or an
  approval made while it answers is not taken for something forgotten. Someone removed while
  they are being put back is ended straight after.
- **The Sharing screen says that it happened**, with the day, until it is closed, and what became
  of the recovery card (KV-352, below). It names nobody, and gives the last day it happened. It is not
  said when all the relay had wrong is someone taken off without it, which it was only never told
  (review of #353): that is no restore, and needs no new card.
- **The relay's log tells a viewer put back from one who paired:** `POST /v1/viewers/:viewer`
  against `POST /v1/pairings/:pairing/confirm`, with no key in either.
- **Not mended:** someone approved and removed since the same backup is unknown to the relay, so
  their phone is told neither; when each phone fetched, since the backup, is gone (T1, T4); and
  what the relay served before the device next asked.
- **The relay has to be brought up to date with the app.** An older one has no such route, and
  the dashboard goes on saying that the viewer is not known.

**And the recovery card with it (KV-352, #45).** Built 2026-12-29. The same relay may not know the
card in the person's hand, which would be found out on the day it is needed, or may have back one
that was replaced or called off, its 72 hours running again. The device now keeps enough to say
which is good, and tells the relay in the same pass, in `app/main/card-agrees.ts`, before anyone
is put back: the relay lets nobody in while a card is in use.

- **What is kept is public keys, never a code**, in `viewers.json` (version 5): the card made last,
  with the relay it was made for and when it was used, one being made, and every card made void
  here, each with its relay and whether that was known to have heard.
- **What is about to be asked is written before the relay is asked** (second review of #354). A
  change kept only once the relay had answered was lost if it could not be written and the app was
  closed: by the card before it, a restored relay would be given back the one thrown away.
  - **A card being made** is written with the one it replaces, and settled by the pass from what
    the relay has: that card, and it is made; the one it replaces, and it is not, once the 24
    hours in which it can be finished are over; neither, and which was good last cannot be told,
    so nothing is given back. Until it is settled nothing is given back either. One the relay
    refused outright is not made; refused when asked again, it may have been taken before, and
    waits for the pass.
  - **Its code is shown only once it is written as made** (third review of #354), and each making
    is followed by a pass. Shown without it, a relay restored before a pass had seen the new card
    would have had the old one taken for good, with the new one on paper. Not written, nobody has
    its code, and the person is told to make another.
  - **When it cannot be written, no card is asked for**, and the person is told. Except with a
    list that will not open: nothing is ever given back from that, and a card is all there is left
    to end sharing with, so one is made, and shown.
  - **A cancel is written as void first too, and asked for even when it cannot be** or has not
    been within 2 seconds, as sharing is about to end. Never written, the device still takes the
    cancelled card for good, until another is made, which is what the person is told to do next.
- **Void cards are kept with no limit** (review of #354). The relay keeps 100, but the card in a
  backup can be older than any number of them, and one forgotten here would be left alone.
- **It is checked with nobody listed too** (review of #354): a void card in use at the relay lets
  nobody be paired, and once its 72 hours are over ends the device's enrolment.
- **A card this device made void is taken away again**, in use or not: `DELETE /v1/card`, the
  device's alone, with its signature that the card is void, which each phone is then handed.
  Cancelling (`DELETE /v1/card/use`) is only for a card in use, which one replaced need not be.
  It goes by this device's own record and never the relay's word, or a relay could have the good
  card made void (review of #339).
- **The card made last is given back** to a relay with none, by the call that made it, so the one on
  paper goes on working. Only at the address it was made for, which is printed on it.
- **A card this device knows nothing of is left alone**, and the note says to make a new one, as
  before: it is one made before this was kept, or it may be the device's record that is older.
- **A use the relay forgot is said, and not put back.** Only the card signs a use, so whoever has it
  uses it again. The device knows of one by the card's own signature, not by the relay's account.
- **A cancel the relay did not confirm is asked for again** at once and then less often, the relay
  silent or not, with no note: it may only never have heard. Once the relay is seen without that
  card it counts as heard, so one a backup brings back later is said (review of #354). Only the
  relay the card was for can settle it: another, which never had it, says nothing (second review).
- **Before this computer is enrolled at a new relay, nothing is asked of it for a card** and
  nothing is logged (second review of #354), as long as nobody is sent to.
- **Said under Sharing, and pointed to at the top of the dashboard**, since the note is far down
  the page and is found with nobody looking: main tells an open page to read it.
- **What it cannot stop: a backup from while a card since called off was in use, restored after
  its 72 hours.** The relay ends every share at its first look at the file, before the device can
  ask it anything, and the device has to be enrolled and everyone paired again. A phone already
  told that the card is void keeps its check-ins (KV-336); one never told deletes them. The
  relay cannot tell this from a card whose time came while it was off, which has to end sharing,
  so whoever restores it is asked (KV-359, below), and it is restored from the newest backup.
  The Sharing screen says that no card known here was still good, and that this is most likely
  why. With a cancel the relay was never known to have heard, it says that instead; and with a
  good card nobody was seen to use, that it may have been used while this computer was off, or
  be this (review of #354).
- **Nor does it know of a card made before this**, or made at another computer.
- **Seen by the relay's owner:** one more request in a pass, once there has been a card, and a
  pass at the app's start with nobody listed.

**Backing the relay up (KV-359).** Built 2026-12-30, the first part of #46. `README.md` has the
commands and the procedure; `relay/backup.ts` is the code.

- **What makes a backup cannot open one.** Each is sealed to a public key. The private half, the
  restore key, is printed once and kept off the server. A passphrase would have to be on the
  server for a timer to use, so whoever read the server would have every backup too, wherever it
  was copied; and it could be lost with the server, the day it is wanted.
- **And cannot be forged by who keeps the copies.** Sealing to a public key does not say who
  sealed, and each backup names that key, so a made-up one, with a check-in device of its
  maker's, could be put among them. The server's half also holds a secret made from the restore
  key, which goes into every backup's own key. So a backup that opens was made by this server, or
  by someone who has read its files, who has the relay already.
- **One restore key for as long as the household wants it.** The server's half is worked out from it,
  so a server that replaces another makes the same half again from the key as typed (second review
  of #360). A new key at each server would leave a household with several, each opening some of the
  copies. It is for a new key only where somebody may have read the server, and so could forge.
- **X25519, HKDF-SHA256 and AES-256-GCM, from Node.** The relay has nothing installed beside it.
  This is the relay's own file on the relay's own server, so it shares no format with the
  envelopes.
- **A command, beside the relay, and not something the relay does.** It only reads the file, which
  is always whole (`replaceFile`), so it needs no lock. A timer that fails is seen where the
  household's other timers are. It leaves the relay a note of when it last made one, so that
  backups that stopped are said on the dashboard (KV-361, below).
- **It backs up only what the relay would start on**, and removes old ones only after a new one is
  made. So a damaged file stops the backups and does not replace the good ones.
- **A week is kept, and never fewer than three.** A backup keeps what the relay's retention has
  let go of: with it, arrivals are kept for up to 21 days and fetches for 37. After a gap in the
  backups the newest three stay, whatever their age, until newer ones take their place: one run
  would otherwise leave itself as the only one (review of #360). Age is all that is gone by, and
  not which key made one, or those from before a key was replaced would be kept for good. Copies
  made elsewhere are for whoever makes them to delete, and the README says so.
- **Made only where a file says it is the folder for them** (review of #360). The mount point of a
  disk that is not mounted is an empty folder like any other. Asking whether the folder is on
  another disk than the relay's would refuse a server with one disk, which copies its backups
  away from there. So `backup-key`, which puts that file there while somebody is looking, only
  says so: run with the disk not mounted, it would mark the wrong folder (second review of #360).
- **Newest by the date inside, which is authenticated**, not by a name or a file's time, which
  copying changes. The date is the server's clock's, so one that disagrees with the clock is
  doubted: dated after now it is refused at a restore, and said, as an error, at each backup after.
- **Refused unless it is known to be the newest** (review of #360), whether named or found. A newer
  one that is damaged or that this key does not open is a reason to stop and not to go on to the
  one before it, which would restore an old past and say that all went well. `--not-newest`
  is the person's word that it is meant.
- **No counter beside the date.** It would be kept on the server, so a server replaced would start
  it again or repeat it, and what it would catch is caught above but for one case: a clock set
  back. The backup made before that is dated later than the ones after it. While its date is still
  to come, a restore stops at it, and `--not-newest` takes the newest of those after. Once that
  date has passed, it is taken as the newest, with nothing said, until one is made that is dated
  later still. With one a day, that is a day at most after the clock has caught up. Each backup
  made meanwhile says so, as an error (second review of #360).
- **A restore never writes over a file.** One that opens is newer than any backup, and the usual
  mistake would be to put an older one in its place.
- **A card in use is asked about, not decided.** Restored as it is, the relay ends every share
  after the 72 hours, whether or not the card was called off (above). Dropped without asking, it
  would undo the one way to end sharing from a lost computer. It is asked with time left as well
  (second review of #360): the device would call it off again by itself, but only if it is opened
  in time, and nobody there knows that the relay was restored. So that nobody guesses, which could
  undo a use that was meant, it gives the answer that is safe until the 72 hours are over: say
  that the card is in use still, and open the check-in computer before then.
- **Said to have been called off, its use is dropped and the card stays good**, on purpose (review
  of #360). To make it void takes the check-in device's signature, which phones need before they
  stop warning that sharing will end (KV-336), and which the device gives only as it takes the card
  away from a relay that has it (KV-352). And with the card gone, a wrong answer could not be put
  right where the device is lost, which is what the card is for. The cost: a card called off since
  can be used again until the device is next opened. That starts another 72 hours, and the device
  calls it off then too. The command says so, and to open it soon.
- **Nothing is left half done.** The restore key is asked for last, once all that can be refused
  without it has been; Ctrl+C there is a failure and lets go of the lock; and the folder for the
  relay's file is made only when there is a file to put in it (review of #360).
- **Not done here:** nothing makes the timer or the copies elsewhere.

**Saying that the relay or its backups stopped (KV-361).** Built 2026-12-30, the second part of
#46. `relay/troubles.ts` and `relay/status.ts` are the relay's half, `app/main/relay-health.ts` and
`outbox-send.ts` the device's.

- **Told on the dashboard, where somebody looks.** Whoever runs the relay may live elsewhere, or
  not look at it for months. An email would need an account and its password on the relay, could
  not be sent by a relay that is down, and would tell a mail company about the household. The
  cost: nobody is told until Kinvue is opened there, and the README says so. `status` and its exit
  code are for whoever wants an alert of their own.
- **Two halves, because a relay that is down says nothing.** That it does not answer is the
  device's to find. What is wrong at one that does is the relay's to say, with the deliveries the
  device already reads: to that role alone, and with nothing in it but a kind and a time.
- **Silence is counted from the first ask that failed, and kept across restarts**, in a plain file
  that holds that time and the last ask's. Kinvue is often open only for a check-in, so a count in memory would
  never reach a day. Said after 20 hours and not 24, or a check-in made a little earlier than the
  day before would not find it. It ends once the deliveries are read, or with nobody to send to.
- **Two asks more than three days apart are not one silence**, and nothing is said before this run
  has asked too (review of #362): a computer off for a week has not found the relay silent for a
  week. A gap of 20 hours would be wrong the other way: with a check-in a day the asks are further
  apart than that, and nothing would ever be said. The cost: where Kinvue is opened less than every
  third day, a silence is said only once it has been open for 20 hours of it.
- **What the relay last said stays, beside the silence**, as it may be why: a full disk is what a
  relay falls over (review of #362). It is held in memory, so not past the app's closing.
- **A refusal for the clock is not silence.** The relay answered, and "check that this computer is
  online" would send somebody the wrong way. It has its own words, at once, as it does not pass by
  itself. Any other answer that is not one a relay gives to this is as none.
- **One date on the page.** The line under the latest check-in gives the same "since" as the note.
- **It is asked again so that the words go when the trouble does.** An ask with nothing waiting
  was not repeated before this. Now one that went unanswered is, every 15 minutes, and a relay
  that said something is wrong is asked each hour, or once a day where that is only its backups,
  which change no faster. Only while somebody is sent to. T4 has what that tells the relay.
- **The relay tries before it says it cannot write.** Its last write may have failed a day ago, and
  been the only one. So, after a failure, an ask for deliveries writes what it holds once more, a
  minute after the last try at the soonest, and the trouble is over if that works.
- **Deleting old data is said from its second failure in a row**, an hour after the first. Not
  beside a file that cannot be written, which is then the reason.
- **No backup counts from two days**: they are daily, and one may be late. On a relay that never
  had one it counts from the first viewer still there, so setting up is not met with a warning.
  A restore notes when the backup it used was made, so a new server is not said to have none.
- **Backups made another way are said in the same file**, whose form the README gives (review of
  #362). No setting to turn the note off: it would stay off when those backups stopped.
- **What cannot be found out is not guessed**, and is told on standard error, once until it can be.
  Each is looked into on its own: a backup's note that cannot be read must not hide a full disk
  (review of #362), and neither may cost a check-in.
- **`status` asks without a key**, at a route there is already, and takes the refusal for an answer.
  It leaves a `401` in the log each time, which the README says. A route that answers anyone would
  be one more thing open to strangers, for the sake of a tidier log.
- **Not a defence against the relay's operator**, who can have it say that all is well.

**A guide to running it, and what to do after a breach (KV-363).** Written 2026-12-30, the third
part of #46: `relay/RUNNING.md`. `relay/tests/running.test.ts` holds it to the code where it can be,
and `caregiver/tests/restored-relay.test.ts` runs its main step.

- **After a break-in, a new relay with nothing from the old one.** This was found by trying it.
  Since KV-351 the check-in device puts back whoever the relay does not know, and a relay with no
  file is only the extreme of one restored from an old backup. So it needs the one-time token and
  nothing more: every phone is put back by the keys the person approved, what was not collected is
  sent again, and the recovery card on paper is given back (KV-352). What is lost: when phones
  fetched, that anyone was removed whose phone had not heard, and that a card was in use, which
  only the card can sign again (T21), so the guide says to use it again.
- **A backup only if the server could never have touched it since**, and from before the break-in.
  Whoever read the server has its half of the key and can make a false one that opens, with any
  date (KV-359), and a server that sends its copies away can plant it among them. A false one adds
  no reader, as the device seals only to those approved there (KV-351), but it could name another
  check-in device or a used card. A clean one keeps what an empty relay forgets (review of #365).
- **At the same address**, as phones and the device keep the one they were paired at. At another,
  everyone is removed and paired again. **So the relay's name is its identity, and its
  certificate's key is worth stealing.** Nothing here asks whether a certificate was revoked, so
  a copied key can stand in for the relay, for anyone whose connection can be redirected, until
  the certificate runs out. That reads nothing and makes nothing up (T4's metadata, and
  holding check-ins back). Only a short life limits it, so the guide asks for certificates that
  renew by themselves, and two-step sign-in where the name is registered (review of #365).
- **No key of the device's or the phones' is changed for a breach of the relay**, which never has
  one. What is replaced is the server's own: its sign-in keys, its certificate's, its half of the
  backup key. Pairing each phone again is offered for one reason: the phone deletes its old key,
  and then what was copied opens for nobody who comes to that phone later. It costs the phone its
  older history, and does nothing until the phone has heard that it was removed.
- **The log is kept for 14 days**, `ENVELOPE_RETENTION_MS`: the relay lets go of an arrival's time
  then, and a log kept longer would undo that. journald deletes a file by when it was begun, and
  only as another is, so the guide's two limits add up to that, and a relay that has stopped needs
  its log deleted by hand. That is from systemd's source, and not tried on a server. The relay
  does not do this itself, which would mean a file of its own to rotate: it writes to standard
  output, and what collects that has limits by age. **Behind a proxy the proxy's log is the worse one**, with callers' addresses, and with a
  viewer's key or a pairing's id in some paths, which the relay's own leaves out.
- **Repeated failure lines are not grouped** (left to #46 by #253). A full disk with a device
  retrying writes one a request. Since KV-361 the dashboard and `status` say it once, so nobody has
  to count lines, and the log's size is limited where it is kept. Grouping them would add a count
  and a timer to the path that is already failing.
- **Written to whoever runs the relay**, which is not always who looks after the person, and best
  not one of those who follow them. That is this guide's exception, like the README's part on
  running the relay, and no licence for it in anything the apps say.
- **A phone whose relay will never know it again** can let go of it after a week (KV-364, below).
- **Not tried:** the service on a real server. Its file passes systemd's own check.

**The receiving half, with no screens (KV-315).** Built 2026-12-27, the first part of #42, as
the workspace `caregiver/`. It is everything the phone does that a mistake in would lose a
check-in or show a false one, built before anything draws it, and tested against the real
relay and the check-in device's own pairing, outbox and sealing. Until it, only stand-ins had
received anything. It is not yet an app: the screens are the rest of #42, and the shell that
hands it storage and a network is #179's (Android's built in KV-327).

- **It shares `core/` with the other two ends and nothing else.** Lint refuses it `app/`,
  `relay/`, Electron, the SDK and any Node module. What `core/` reaches is a question lint
  cannot answer a file at a time, so a test bundles the client for a browser and fails on any
  `node:` module, whoever imported it. The same test writes down which modules of `core/` it
  reaches, ten today.
- **Keys for each pairing, never reused.** The relay takes a viewer's key once, an ended
  viewer's included, so a phone that follows two people, or is approved again after being
  removed, is a new viewer each time. The share, the check-in device's keys and the phone's
  own are one item in the phone's secure storage, so no crash leaves one without another.
- **Paired only when both people say the codes match.** The relay calling this phone a viewer
  is not enough: a relay in the middle could say so of a phone it paired with itself, whose
  code the person never saw. The pairing is kept at each step before the request that rests on
  it, because the code is read out over the phone, on this phone, and the app goes to the
  background just then. **Once there is a code, a pairing that has closed or run out of time
  is not taken for a no**: the answer to the reveal may have been lost, and the person may have
  approved it since. The phone asks whether it is a viewer, and drops its keys only on being
  told it is not (review of #316). It is asked at a route of its own, `GET /v1/standing`,
  which hands nothing over, so a phone whose caregiver has yet to compare never appears in the
  list of who fetched (KV-311).
- **An envelope is checked before it is kept, and kept before it is acknowledged.** It opens
  with this phone's key, the check-in device signed it, it names this phone and the number the
  relay gave it, and it links to the one before. Opening alone proves nothing, since anyone can
  seal to a public key. The phone stops at the first that fails, keeps the ones before it, and
  says which and how: `missing`, `unopened`, `unsigned`, `misplaced` or `changed`. Only what is
  written is acknowledged, because the relay and the check-in device both let go of it then.
  What stopped a delivery stays recorded until something new is taken or that same envelope
  checks: copies of others, which a relay can always serve, do not clear it (review of #316).
- **What is kept is the signed text itself**, with its signature. That is what a second
  delivery is compared with, byte for byte (T13), and what a later version reads again when it
  can show what this one held aside. The links and the last signature are checked each time it
  is read; a file that fails is refused whole, never shown and never written over.
- **It is sealed at rest under a key of the share's own** (review of #316): libsodium's
  secretbox, with the key in the phone's secure storage beside the share's others. The app's
  files can be copied into a phone's cloud backup, where nobody here can delete them; what is
  copied opens with a key that was never in it. It also means damage to the file, an earlier
  signature's included, is told from a check-in the relay changed: one byte off, and it does
  not open. Opening a thousand check-ins this way took 70 ms on the desktop, against 275 ms to
  check every signature.
- **A gap mends itself.** Everything from the missing one on stays at the relay
  unacknowledged, and the check-in device goes on offering it.
- **When sharing ends, the share is marked before anything is deleted.** The mark takes the
  keys in the same write, the one its check-ins are sealed under among them, so that write is
  what makes every copy of them unreadable, and deleting the file is tidying. An app killed in
  between shows no check-in, and removes the file the next time the share is received or
  read. A file this version cannot read is deleted too, and nothing is fetched while it
  cannot be kept.
- **Only the check-in device's signature ends a share** (KV-317, below), or that of a recovery
  card it signed for, and has not signed as void, once its 72 hours are over (KV-332, below),
  which the relay hands on with its 410. Not the relay's word without it, and that is only taken
  for its word when it comes with the body it sends: a proxy's bare 410, a 404, and a relay that
  no longer knows this phone (T21) say nothing of the kind.

*Left to #179's shell*, filled on Android by KV-327, and the client rests on each: storage that is whole or not at all
and survives the app being killed; the Keystore behind `secrets`, left out of
the phone's backups, which is what keeps a backup of `files` unreadable (T12); a page
served as a secure context, without which WebCrypto is absent; and a native `fetch`,
because the relay grants no web origin anything, which keeps `redirect: 'error'` and the
time limit. *Left to the screens*, and built with them (KV-318): the words for what is held aside
and for each trouble, how often to ask, and asking every `JOIN_POLL_MS` while a pairing is
open.

*Seen outside the tests:* the bundled client matched every vector, and spoke to a server, in
Chromium 152 with no Node in the page. An emulator's Android webview has drawn the app's page
in CI (KV-329); none, on an emulator or a phone, has checked the vectors.

**The Android app (KV-327).** Written 2026-12-28, the first part of #179: Capacitor around the
client and its screens, in `caregiver/shell/` (the page) and `caregiver/android/` (the rest).
**It has run on an emulator, and not on a phone.** What has been checked is under *Tested*, below.

- **One plugin, and it is ours.** Everything the client left to its shell — storage, the phone's
  own unlock, a request to the relay — is in Android itself, so `PhonePlugin.java` asks it
  directly, in about two hundred and thirty lines beside seven classes a test can run. A plugin
  for each, from somebody else, would be more native code beside the keys, each to be read at every bump
  (T9). What is left of others' is `@capacitor/core` and `@capacitor/android`, pinned exactly
  and moved together, and Google's libraries, at the versions Capacitor was released with.
- **No Capacitor CLI.** It brings some ninety packages to copy a folder and write two files. Vite
  writes the page where Gradle packs it, and the two files are committed. So nothing rewrites
  the configuration, and the CLI's live reload, which puts a computer's address in it, has no
  way in.
- **No page but the one inside, as a check that fails** (KV-34). `shell.test.ts` compares the
  whole configuration with what it may be, so an address to load, or a list of sites to allow,
  is a red build. It fails on any known live-update package in the tree, and on a second
  Capacitor plugin. Gradle asks the same of the configuration it is about to pack.
- **Capacitor's own way to swap the page is closed.** A plugin it always registers, `WebView`,
  lets the page point the app at another folder and stay pointed there after a restart, which is
  what live-update services are built on. No setting turns it off. An empty plugin of ours takes
  its name, which replaces it, and the test fails if Capacitor's list of its own ever changes. Its
  cookie and HTTP plugins do have a setting, and are off, which the test checks against the code
  that reads it. Its `SystemBars` stays on: it keeps the page clear of the phone's bars and
  keyboard, which Android draws over an app that does nothing about it. The log is off too, which
  in a debug build prints every call, keys included.
- **What is kept, and where.** Everything is in the folder Android leaves out of every backup, and
  the manifest refuses backup and transfer to a new phone besides (T12). `secrets` is sealed with
  AES-256-GCM under a key the Keystore makes and never hands out, with the name sealed in.
  `files` arrives sealed by the client (KV-315). A write goes to a second file, reaches the disk,
  takes the first one's place, and the folder reaches the disk, before it is said to be done; the
  first in each run has the folders above it reach the disk too. Android's own `AtomicFile` was
  not used: a rename that fails is only logged there. Folders are had reach the disk by Android's
  own calls, not Java's, which may refuse to open one.
- **What there is one of belongs to the app, not to a screen** (`CaregiverApp.java`, reviews of
  #328): the store, its key and its queue, the lock, the reminder, and what hears the phone's
  screen go dark.
  Android draws a second screen while the first is finishing, on a change of text size for one, and
  two stores would write over each other. It also closes a screen it wants the memory of and
  leaves the rest running, and a lock that only the screen could close would then stay open. Every
  screen there is hears the lock close and open. What one asked for and is still waiting on goes
  when it does.
- **The app lock is outside the page** (T5). The app opens on the phone's own unlock: a
  fingerprint, or the PIN, pattern or password. A face or an eye counts only where Android calls it
  strong: on many phones the camera's own takes a photo for a face, and those ask for the PIN
  (review of #328). It locks when the app starts and on coming back after more than a minute in
  another app, because a pairing's code is read out over a call on this same phone. It locks at
  once when the screen goes dark, when Back leaves the app, and when the app is opened from the
  start though it had gone on running (reviews of #328). The minute is counted from when the app was
  left, and an unlock given while it is behind another neither ends that nor starts it again
  (KV-334). While it is locked the page is covered and out of sight, so a screen reader does not
  find it, and paused, which is how it knows it is hidden and asks the relay for nothing (KV-329),
  and stays so until the app is come back to; and **what it asks to read from the phone waits**.
  Writes, removals and requests do not, so a change to what is kept that had read it before the lock
  closed is finished, and one that had not waits. On a phone with no screen lock the app does not
  open, and says to set one.
- **Locking does not take back what the page has read.** It holds that, out of sight, until Android
  closes the app. Loading the page afresh each time was built and taken out (reviews of #328): the
  key to what is kept is not tied to the unlock (*Limits*), so whoever could read the page's memory
  could open the files as well, and it cost anybody typing what they had typed.
- **Back is the page's first** (KV-329). From a person's history, or a form that has a way back, it
  goes to the list, as the button there does; from the list it locks the app and leaves. The phone
  asks the page by an event the page may take, and an old webview's page takes nothing. A page that
  has not answered in half a second, as one opening a full mailbox may not, is not waited for: the
  app locks and leaves, and the answer is not heard after (review of #331). Which of the page's own
  ways back it is belongs to the last one drawn, so one press never goes back twice.
- **Back during a pairing locks as well**, and so does not do what Home does, which leaves a minute.
  Whoever is handed the phone may be handed it then too. It costs an unlock on coming back, and not
  the pairing: once the code shows, the check-in computer has this phone's half of it and waits out
  the pairing's ten minutes. Before that the screen says to keep it open, and a phone locked there
  long enough does have its pairing closed as stalled (KV-283).
- **No screenshots, on any version** (review of #328). The app is blank in the list of recent apps,
  in a screenshot, in a recording and when the screen is cast. A picture goes where the phone's
  photos are backed up to, and stays there when the check-in it shows is deleted (T12), which the
  person was told reaches the phones. The cost is that a caregiver cannot send somebody a picture
  of a check-in. A second phone's camera is not stopped by any of it.
- **Requests are the phone's.** The page's policy lets it ask the network nothing. The Java speaks
  HTTPS alone, follows no redirect, keeps no cookie whatever the rest of the process was given to
  keep them in, and says `Kinvue` where Android would have named the phone's model to whoever runs
  the relay. A debug build may also reach
  `http://127.0.0.1`, for a relay on the computer it is plugged into, and the page takes that
  address from a debug build alone: everything that takes an address refuses it unless told
  otherwise.
- **What its libraries bring is read off the finished app.** Permissions, and parts another app
  could start, are merged in at the build, so CI lists both from the release app and compares them
  with `merged.txt`.
- **Android 11 and later**, the first with one prompt for all of those unlocks, and a webview of
  version 111 or later, which the page's styles need. An older one is told so.

- **The daily reminder is the phone's own** (KV-43), under a heading of its own below.

*Limits.* **The Keystore key is not tied to the unlock.** Android destroys one that is when the
screen lock is removed or, for some, a fingerprint is added, and every pairing would go with it. So
the lock holds back whoever picks the phone up, and not code running as this app or somebody
with full control of the phone. **Code in the page could still do all the page can**: read what
is kept once unlocked, and have the phone send a request to any HTTPS address. Its policy
does not cover WebRTC either, which on the desktop had to be closed by hand (T8), and has not
been measured here. **Android may hold back word that the screen went dark** from an app it has
frozen in the background, and then it locks as that arrives, or after its minute, whichever is
first. What code in the page cannot do is ask for the kept files at an address: Capacitor serves the
page files from a list of folders, which leaves out the one Android never backs up, and the page's
policy lets it ask for nothing at all.

*Tested:* the Java that needs no Android, on a computer; the page's half over the real relay; and
the built page in desktop Chromium with a stand-in for the Java. **And on Android, on an emulator
in CI** (KV-329), at 11 and at 17, the oldest the app takes and the one it is built for:

- **What is kept** reaches the disk by `PhoneDisk` and is read back, by the app that wrote it and by
  the next one after it has ended. The Keystore makes the key, and does not hand it out.
- **`RelayRequest` on the phone's own HTTP**: a signed request is sent once though its connection
  drops, no redirect is followed, no cookie comes back, and it can be stopped.
- **The lock**: it opens on the PIN, typed into Android's own prompt, and stays open for a moment in
  another app. Back, the screen going dark, in front or behind, and a start from the beginning lock
  it. A refusal stays one until pressed or left, a screen drawn anew is uncovered by an unlock it
  did not ask for, and a phone with no screen lock is told so, and asked once it has one. A page
  kept busy does not hold Back up.
- **The page**, at 17: it is drawn under its own policy with Capacitor's script beside it, and reads
  what is kept once unlocked and not before. At 11, whose webview is too old, it says that instead.

*What running it found.* **A locked page did not know it was hidden**, so with the phone's screen on
it would have gone on asking the relay behind the lock. Taking a webview out of sight tells its
page nothing; pausing it does, and stops nothing under way. And the app opened again quickly after
Back stayed covered and did not ask for the unlock, since Android had not yet put it away. **An app
could be unlocked behind another, and then stay open with no limit** (KV-334). Android takes the PIN
prompt down when the app is left, but one put up in the same moment stayed, over the home screen, and
took the PIN there; the lock had taken any unlock to mean that nobody had left. The app now takes its
own prompt down once it is behind, when it was Back that sent it there. Not whenever it is put away:
at 11 and 17 the prompt never puts it away, in some sixty unlocks here, but on a phone whose maker
asks for the PIN on a screen of its own that would take the question from under whoever was answering
it, every time, and the app would never open. Left another way, a prompt that stays has only what is
left of the minute (review of #335).

*Not seen:* a phone, rather than an emulator; a fingerprint or a face, since only the PIN is given;
a screen reader; and how long a full mailbox takes. That is about 1.5 MB of
check-ins and up to 17 MB from a relay that fills it on purpose, copied several times between the
phone and the page; if it is slow, the relay has to hand it over in pages. *Left to
#179:* an icon, and a trial on real phones.

**The app the family installs (KV-367).** Written 2026-12-30, for #179. Android installs only a
signed app, and updates it only with one signed by the same key and numbered no lower. Where it
refuses, the way round that people find is to remove the app, and the check-ins and pairings are in
no backup to come back from (T12). So both are settled before there is a file to hand to anyone.
[`caregiver/RELEASING.md`](caregiver/RELEASING.md) is the guide.

- **The owner makes the key and keeps it**, on their own computer, with a second copy elsewhere. It
  is not in CI, unlike what KV-19 decided for the desktop: that is Microsoft's to hold and can be
  called back, and this one can be neither replaced nor withdrawn. The cost is that a release takes
  the owner, at that computer.
- **Its password reaches none of our code.** Gradle builds the app unsigned, as it did, and
  `apksigner`, which comes with Android's build tools, signs it and asks at the terminal. With the
  signing in Gradle, the password would be in a file or in Gradle's own memory.
- **The number is how many commits `main` has**, so nobody has to remember to raise it. A release is
  therefore built from the newest `main` and nothing else: a branch may have as many commits and
  another app. Squash merges only ever add one. It would go down if `main`'s history were rewritten.
  *Not a tag* (review of #368): pushing one is a step to forget after an app has been handed out,
  and in a public repository it says when this household updates. The count leads back to its commit,
  as the guide shows. An older commit cannot be built again, on purpose, since no phone would take
  it; a fix goes through `main` like any change. A number that is not above every release already in
  the folder is refused (third review of #368). *Left:* that is known only while they are kept there.
- **It is built in a folder that is for nothing else**, which is a worktree on no branch, and refused
  anywhere else (third review of #368). A release installs this app's packages over what is there, so
  in the usual checkout the desktop app and the relay would run no more. And since nothing else is
  kept there, **every file that is not on `main` stops it**, ignored ones too but for what a release
  leaves itself: vite reads a `postcss.config` from as far up as the root, and npm an `.npmrc`.
- **The key is compared, not trusted to be the right one.** `caregiver/android/signer.txt` holds its
  fingerprint, and an app signed by any other is deleted before the command ends. **It is read from
  `main` and never from the folder** (review of #368), where it could be edited or deleted. With none
  on `main` there is no release, not even the first: `--first` writes the file and makes no app, so
  whose key it is has been merged before there is anything to put on a phone. The guide has the key
  made with its certificate readable without the password, so a wrong one is told before the build.
  It is public, in every app it signs. That is the file's own word, which nothing has checked, so
  what signed the app is asked all the same.
- **A key is for releases or for trials, and never both.** `trial.ts`, which is CI's, builds and signs
  the same way, numbered as told and from any branch. Signed by the family's key, such an app would
  keep every release off the phone it reached. So it takes only a key whose certificate says
  `CN=throwaway`, `--first` takes none that does, and `npm run release` does not lead to it. Nor
  does a trial take the key that `main` names, whatever it is called.
- **The packages are installed again for each**, since git ignores `node_modules` and would not say
  that one there was old, or patched. The page and Capacitor's Java are built from it. **Only this
  app's, and none runs a script of its own** (review of #368): one that did could change `apksigner`,
  in a folder its owner can write to, moments before it asks for the password. CI builds its
  releases from packages installed the same way. *Left:* what the build itself runs, vite,
  Gradle and their plugins, could do as much, and is trusted (T9).
- **The first install is checked against nothing.** The phone holds updates to the key of the app it
  has, so whoever hands over the first one is trusted with it. The guide has the owner do it.
- **That `main` passed on the emulators is for the owner to look at**, before each release, and the
  release says which commit it was built from. A PR that touches only `core/`, `ui/` or the page's
  packages is merged without them (KV-329), so `main`'s own run is the first to open its app.
- **Updates are carried by hand, and nobody is told of one.** An update channel is one more way in
  (T9) for a few phones that one person can reach.
- **Google's registration comes before the first phone.** Read 2026-12-30: from some time in 2027 a
  phone with Google's services neither installs nor updates an app Google has not been told of, but
  over a cable, or after an opt-in on that phone that takes a day. Its free account, for up to 50
  phones, takes only a name never seen on Android. It tells Google that the app exists and which
  phones have it, and nothing of anyone's check-ins. It is not a listing, so not KV-35's tripwire 1.
  Whether a debug build counts as seen, Google does not say.

*Tested on an emulator in CI*, at 11 and at 17, by `updates.sh`, with throwaway keys and the same
building and signing. The release takes no tests, being shrunk, so it is opened, given the PIN, and read off the
screen. An earlier build is left following someone, with a check-in; a release goes over it, and a
newer one over that, and each has to show both the person and the check-in. That is the shrunk app
unlocking, reading what the Keystore sealed and drawing it. Then an older release and one signed by
another key are refused, by Android and for that reason, and nothing is lost. At 11 the webview is
too old for the page (KV-327), so there it says only that the release opens and installs. **The two
releases are the same code** but for the number. What stands for an older version is the phone they
find, whose files were made on 2026-12-30 and are kept (`phone.json`): made again with each change,
they would say nothing about reading what an earlier version wrote.

*Not seen:* a real key, a real phone, Google's registration or its check, and an install from a file
rather than over a cable; and **a release reading what another release wrote**, which has nothing to
show until a change to how the Java keeps things, when the first release's own files should be kept
beside `phone.json`. *Left out:* moving to a new key while the old one is held, which Android
allows (`apksigner rotate`) and the command does not do.


**Deleting on the phones (KV-325).** Built 2026-12-28, for #45 and before #42 ships. A check-in
deleted at the check-in device stayed on every phone that had been sent it. Now each of those
phones is told, and deletes it.

- **What is sent** (`core/sync/message.ts`): `{"kind":"deletion","id":…}`, one for each check-in, at
  the next number in that viewer's stream. It is signed, linked, sealed, posted again and
  acknowledged as every message is, so there is no new route, and nobody who carries it can make
  one. It says **which check-in and nothing else**: not when it was deleted, nor why.
- **What the relay can tell of it** (review of #326). A sealed box is as long as what it holds, and
  a deletion is sixty bytes where a check-in is about a thousand, so its size alone would have
  said that something was deleted, and when. **Every message is padded to 4 KB, or the next
  multiple of it, before it is signed** (`PADDED_TO`): a check-in with every rule fired is about
  two, so only a long pain note takes one past the first step, and a kind added later is padded
  too. **What is left, a limit:** the time. A message sent when nobody was at the camera is a
  deletion or a restore, and several at once are several. And a deleted check-in no phone has
  collected in thirteen days is posted again as the same bytes, where any other is sealed anew.
  Whoever runs the relay may take those for a deletion. What the check-in said they cannot read,
  and which it was only from one posted again.
- **Only a deletion is sent, never an absence.** The filler reads the tombstones (KV-21) for what
  was deleted. A history set aside because it would not open (KV-98) has no tombstone for what
  was in it, and must not empty a caregiver's phone. Nor is a check-in this device still holds
  ever said to be deleted, whatever a restored file's tombstones say (T16).
- **What it leaves here.** The deleted check-in's entry in `outbox.json` keeps its number, its link
  and its sealed bytes, which only that phone can open, and **loses its text**, in the write that
  adds the deletion. Its place has to be filled or no later check-in could be read. Without the
  text it cannot be sealed again at thirteen days, so from then on, counted from the first time
  it was offered, the same bytes are posted at every pass until acknowledged. The relay holds
  the same bytes once, so that changes nothing until it has dropped them, and then the next pass
  puts them back: a phone meets a gap for five minutes at most while this computer is on. When
  the relay drops them cannot be told from here, since a first post whose answer was lost
  started its time (review of #326). It costs a post of about 6 KB each pass.
- **What the phone does** (`caregiver/check-ins.ts`). In the one write that keeps the deletion, the
  check-in's text and signature go and its link stays, before anything is acknowledged. An app
  killed at any point either has both to do again or has done both. The check-ins after it are
  still held to the chain by the link, and the same envelope handed over again is known by it and
  not kept. Every copy goes, one this version cannot read included, whichever came first.
- **Read back, every text still held is under a signature.** A link kept alone is covered by
  nothing, so the last signature before each deleted one is checked as well as the last of all,
  and through the links those cover the rest (review of #326). What is given up: someone with
  the key to the phone's file could still put a bare link where a check-in was. That hides one,
  and cannot change what any says.
- **What the caregiver is told: that a check-in was deleted**, and how many, never which or when.
  The history says it always; the first screen says it only while a deleted one is later than
  everything shown, or nothing is left. Saying nothing was the other choice, and more private. But
  a history that changes without a word reads as a fault, or as check-ins that never came, and
  the usual on the chart goes with it.
- **What the person is told.** Before deleting: whose phones may have any of these check-ins, that
  each deletes it when it next collects, and that what was seen cannot be unseen. Delete waits
  until that is known, or known not to be (review of #326). A viewer never sent them is not
  named, nor one for whom none was offered yet. After: under the same controls, a
  line for each phone, that some may still be on it or that it says it has deleted them. Counted
  from the tombstones and not from the deletions given, so nothing is called done before a pass
  has seen it. "Says", because an acknowledgement is that phone's word. The device asks the
  relay every five minutes while anything waits, and the line is read again after thirty seconds
  and then less often, down to every five minutes, so it can be ten minutes behind the phone.
- **Limits.** A phone that never collects keeps what it had, as with removal (T5, T12). A copy of the
  phone's file made before the deletion opens with the share's key until sharing ends, so a backup
  can hold one (#179). A deleted person needs none of this: they cannot be deleted while anyone
  has access, and ending access deletes everything (KV-317).

*Seen outside the tests:* in the built desktop app on a scratch profile, over a local relay, with
the caregiver client's own code (no screens) as the phone: four check-ins arrived; the
confirmation named Ana's phone; the line said one might still be on it; the phone's next collection
left three and the count of one deleted; and after the app was opened again the line said the phone
had deleted it. Seen again after the review of #326, whose own cases were checked in tests. Not on
a phone.

**The signed ending (KV-317).** Built 2026-12-28, for #45 and before #42 ships. A phone deleted
what it held when the relay said sharing had ended, so whoever runs the relay could wipe every
caregiver's phone by saying so. Now it deletes when the check-in device says so, and the relay
only carries it.

- **What is signed** (`core/sync/ending.ts`): `kinvue-ending/1`, then the viewer's key, with the
  key that signs envelopes and requests. The first line keeps the three apart. **No time and no
  reason**, because a removed viewer is told neither (KV-31). It needs none to be good only
  once, but that rests on a key being one share's only: the phone makes a new one for every
  pairing, and the relay never takes an ended key again (review of #324; it did, for a viewer
  coming back). A relay that let one back to replay its ending would need a phone that used
  its key twice, which every other relay would have refused to pair. A test vector holds the
  three apps to the text.
- **How it gets there.** The device signs it as it asks the relay to end the share, in the
  request's query (`DELETE /v1/viewers/<key>?ending=…`) and not a body, which a proxy may drop
  from a DELETE. The relay checks it is the device's, keeps it with the ended viewer (its file
  is version 4), and sends it with the 410 on every route. Asked again, as a removal whose
  answer was lost is, it keeps the one it has, or takes one where it had none; so the device
  gives it once more before taking off its own list a viewer the relay's no longer has.
- **The share ends whatever came with it.** A signature that does not hold is not kept, and
  the relay says so (422) once the share has ended: revoking must not wait on it (review of
  #324). The device then takes them off as it does on a 404, by the relay's own list.
- **Without it, the phone keeps everything and says so** (decided 2026-12-28): the relay says
  sharing has ended, this phone could not check that, and nothing has been deleted. It goes on
  asking, so a signature that comes later is acted on, and check-ins go on arriving if the
  relay stops saying it. Until the relay hands over a mailbox it goes on being said, and the way
  out below offered: no answer, or a refusal, takes nothing back (review of #324). The words
  give no cause and send the caregiver to nobody: it may be a true removal, and KV-31 has that
  say nothing to react to.
- **The caregiver may then delete it themselves**, asked twice, and also when what is kept will
  not open. Otherwise an ending that never will be signed leaves check-ins on the phone, and a
  line about them, for good. Only then, or once the relay has long been no use (KV-364, below):
  the check-in device is not told, so leaving a share still live would have it go on listing them
  and sending.
- **What this costs, and accepts.** A relay that withholds the signature leaves a removed phone
  holding what it had, where before it could not without also refusing to answer. It gets
  nothing new, since the device has stopped sealing to it, and what it keeps was already seen.
  Against that, no relay can take a caregiver's whole history with one false word.
- **What is never signed.** A viewer ended at a relay before this has none, and no phone was
  paired then. One taken off the list without the relay (KV-300) was never ended there, so their
  phone is told nothing, as before. With the device's keys gone, nothing can be signed or ended
  by it (T14): the recovery card does both, and a phone takes its signature because the device
  signed for the card (KV-332, below).
- **A relay restored from an older backup** (T21) forgets an ending, and the phone is not told
  of it until the device ends it again at its next pass (KV-351, below). What is new here is
  that it cannot make a phone delete by mistake.
- **A pairing not yet finished still takes the relay's word** that it is over. It holds no
  check-ins to lose, and a relay that wants no pairing made need only not answer.
- **The relay has to be brought up to date with the app.** An older one takes the removal and
  drops the signature, and the device, told the share has ended (`204`), does not ask again.

*Seen outside the tests:* at 375 by 812 in Chromium, over the real relay and the check-in
device's own pairing and signing: the relay ended the share by itself, and the check-ins stayed
with the words beside them and the way to delete them; the device then ended it, and nothing was
left in storage but the share's id and the name. Not on a phone, and not from the desktop app's
own Remove button, whose signing is checked in tests. What the review of #324 changed was checked
in tests only.

**Leaving a share whose relay is lost (KV-364).** Built 2026-12-30, for #42: found while trying
the breach plan (KV-363). A relay that is gone, or was started again with the check-in computer
gone too, can never say that sharing ended. So the phone kept its check-ins, and the name, for
good, and only clearing the app would free it, with everyone else followed there.

- **Offered after about a week** in which the relay was no use: it did not answer, did not know
  the phone, or answered as no relay does, as an address that is somebody else's by now would.
  Asked twice, as the other way out is, and `stopFollowing` looks again before it deletes.
- **Not at once**, though a relay that does not know the phone says so at the first ask. After a
  break-in it knows no phone until Kinvue is opened at the check-in computer, which puts each
  one back (KV-351), and a caregiver who left in between would have to pair again. The words for
  that answer now say to have Kinvue opened there first.
- **Counted by the asks** (`caregiver/lost.ts`): at least three, each most of a day after the
  one before, and a week from the first to the last. Two failures a fortnight apart, both with
  no signal, are not a fortnight's silence. The phone cannot tell its own lack of signal from a
  relay that is gone, so with no answer the words say so, and to check its connection first.
  With one, they say that something is there (review of #366). No answer still counts, and on
  the same week: it is all that a relay gone for good ever gives.
- **A clock put forward shortens the week**, since it cannot be told from somebody who opens the
  app once a month. Three asks are needed still.
- **Any mailbox ends the count.** An ending nobody signed, and a clock too far out, neither add
  to it nor end it: both come from a relay, and the first has a way out of its own.
- **Not sooner for somebody paired with again.** Another share with the same check-in device's
  key is no sign of it: the key is the computer's, and two people followed on one computer have
  the same. One failed ask would have offered to delete the other.
- **Taken back while it is pressed**, it deletes nothing and says that the relay answered. Cut
  short, it says that the caregiver stopped following, never that sharing ended (review of
  #366).
- **Kept with the share**, so a restart does not lose it, and written at most about once a day.
  What cannot be written is held until it can, or until the app is closed. The list's version is
  unchanged: an older build that drops the count only has it begun again.
- **What it cannot do:** tell anyone. If the share is still live, the check-in device goes on
  listing the phone until somebody removes it there, and the phone says to ask for that. Until
  then, a relay that works goes on taking what is sealed to it: at most `MAX_WAITING_PER_VIEWER`
  (256), each for 14 days, that nobody can open, the key being gone. The list there shows that
  nothing has been fetched. A relay can bring the offer about by not answering, and deletes
  nothing by it.

*Seen outside the tests:* at 360 wide in Chromium, with no relay behind it: offered for the one
of two whose count had run a week, and then only that one was gone. Seen again after the review
of #366, with the year and what a stop cut short says. Not on a phone.

**The recovery card, beneath its screens (KV-332).** Built 2026-12-28, the first of two for
#45's card: what is on it, what it signs, and what the relay, the check-in device and a phone do
with it. The screens come on top of it: making and printing one, and cancelling one that was used
(KV-340, below), using one (KV-342, below it), and the phone's words for the countdown (KV-344,
after that); the names of who has access are still to come.

- **The card is a code, and the code is a key** (`core/sync/card.ts`): 26 random characters of
  Crockford's base32, 130 bits, and two that check them, in seven groups of four. Hashed under
  a line of their own they are the seed of an Ed25519 key. The check-in device hands the code
  back once, after the relay has taken the card's public key, and keeps no copy: one there
  would be a second way to its shares for whoever reads its files, and gone with it on the day
  it is needed. In memory it is text, which cannot be overwritten, so whoever could read the
  app's memory while a card is being made or typed has it. A lost card is replaced by making
  another, which voids the one before. **Making one names the card it replaces**, or none, and the
  relay refuses it when another is there: an ask whose answer was lost, sent again after a later
  card was made and printed, would otherwise have voided that one (second review of #333).
- **Used in the desktop app, on any computer**, by typing the code and the relay's address. A
  page served by the relay would be easier to reach, and would hand the code to whoever runs
  the relay.
- **A phone trusts it through the check-in device.** The device signs the card's public key
  (`kinvue-card/1`), and the relay hands that signature on with what the card signs. So a phone
  is told nothing of cards when it pairs, and takes one it has never heard of: the device may
  have been lost as soon as the card was made.
- **A card replaced or cancelled is void, and the device signs that too** (KV-336):
  `kinvue-card-void/1` and the card's key. The relay checks it, keeps it in the change that makes
  the card void, and hands it to every viewer with their mailbox, the newest 100 of the check-in
  device enrolled then, and to one that asks only how it stands, as a phone does whose check-ins
  do not open. So the phones are told even if the device is lost a minute later. The device
  keeps the void card's key as well, for a relay that forgets (KV-352, above). A phone checks the signature, keeps the card's key with the share's own, and
  takes nothing that card signed again, before or after its 72 hours. The relay never takes a void
  card back.
- **It signs once, for everyone** (`kinvue-card-ending/1`: a viewer's key and the time). It may
  never be typed again, so nothing waits for it to come back. The relay checks each signature
  and refuses a use that leaves out someone who has access. From then nobody can be let in: any
  open pairing closes and none opens, so no viewer is without a signature. And a relay lets in no
  more than 400 viewers, which is what one use has room to sign for: a card should not be found
  short on the day it is needed.
- **72 hours, held twice.** The relay ends every share when they are over, from the first
  request after or within the hour if nobody asks anything. A phone deletes on a card's ending
  only when its own clock says so too, less the five minutes the relay lets a clock differ by.
  So a relay handed the signatures on the first day cannot use them until the fourth.
- **Announced.** Until then every viewer's mailbox comes with what the card signed for them, and
  their phone, having checked it, knows when sharing will end. An announcement that does not
  check is not passed on. Check-ins go on being sent meanwhile. The phone keeps the countdown,
  and goes on saying it until the day even if the relay stops.
- **The check-in device can cancel it**, and that card is then void: whoever used it still has it.
  A cancel names the card, and is refused with none in use, so a use still on its way is not taken
  for cancelled, or with another in use. **The device signs that only once the card's own
  signature shows it was used** (`kinvue-card-use/1` and the time, made with the endings): that
  one is in use is the relay's word, and on that alone a relay could have the card in the person's
  hand made void (review of #339). **A phone that was told of the countdown says it was called
  off** (KV-336), only on the device's signature, and until the caregiver has been told, though
  the app is restarted. One never told of it says nothing, and one shown a later card in use
  before then says when that one ends sharing instead: the day it ends now is what matters. It can
  also go on ending one share at a time, in its own name.
- **What is left at the relay** once it has ended everything: who was ended and what the card
  signed for them, for a phone that comes back later; the card's key, so whoever typed it is told
  it is done, until another device enrols; and no check-in device, so a replacement can enrol with
  a new token, starting with nobody approved. Every device a card has done this to is remembered
  as retired and told so (`410`) whenever it asks, a replacement enrolled or not, so one that
  still exists can say what happened. One that is asking as the 72 hours run out is told the same,
  and never that it cancelled in time. Only a new token enrols it again (review of #333). The
  relay's file is version 6: a 4 is read as one with no card, and a 5 as one with no void ones,
  and with nothing signed to show that a card in use was used.
- **Who has access is keys and times** here, since the relay knows no names.

*Its limits:*

- **Someone with both the card and the relay needs no wait.** The time is the card's to sign, and
  only an honest relay holds it to now. With the card alone they are held to the 72 hours, and
  with the relay alone they can end nothing, but for the next.
- **A card is void only to a phone that has been told** (KV-336). A relay that holds that back
  leaves a phone taking a replaced card, or a cancelled one whose signatures it kept, as good; so
  does a phone that has not asked since. It would delete what it holds; the history on the
  check-in device is untouched. What the relay cannot do is untell a phone, make a card void, or
  have the device make void one nobody used. It can take a new card and answer as if it had not:
  the person was replacing the old one, which phones then refuse, and holds none until another is
  made. A card replaced or cancelled before KV-336 was signed as void by nobody.
- **The card that ended every share is not void.** A check-in device that enrols again after keeps
  the ones it replaced or cancelled (review of #339), but nobody signed that of the one used to
  the end. So to someone approved after that by the same device, it would be good, to whoever has
  both it and the relay. Not signed as the device enrols: that would be a second request, which
  could be lost and leave the same gap unsaid.
- **A card used before it signed that it was** (by a build from before the review of #339) cannot
  be cancelled: nothing shows the device that it was used. No screen had made one.
- **A relay can refuse the card, or keep the countdown from a phone.** It can already withhold
  anything (T13). A phone not told still deletes nothing early.
- **A check-in device that exists and did not cancel keeps the list of whoever it had**, though
  the relay tells it a card ended them. It says that they *had* access, and the person clears
  the list (KV-342).
- **A stolen check-in device, unlocked, can defeat the card.** It is the device's to cancel, and
  to replace, so whoever holds it and can open it can void the household's card for good. Nothing
  at the relay tells them from the person, and each way of favouring the card hands as much to
  whoever finds one: a card still good after a cancel could be used again at once, and a thief
  would replace it instead; refusing to replace it would leave the person unable to be rid of one
  misused; a cancel that needed the card could not be made by a person who does not have it,
  which is the misuse it is for; and one taken only in the first hours a thief would make in
  them, while the person might not yet have seen it. So the device wins, as KV-33 has it, and the
  card is for a device nobody can open. Against one that is open to a thief, what is left is the
  relay, which is the household's: stopped, it carries nothing more from that device, though each
  phone keeps what it holds.
- **An answer lost while a card is made** leaves the one before it void, perhaps, and the new one
  unprinted. The app asks again with the same card, but only until it is closed: after that
  another has to be made.

*Not taken:*

- **A viewer able to stop the countdown**, alone or by a majority. Whoever could would be keeping
  their own access against someone ending it, who may be the person (T1), and with one viewer a
  majority is that viewer. They are told so that they can ask the person, and stopping it is the
  person's, at the check-in device. A device left closed for the three days is not there to stop
  it: the cost is each viewer approved again, and no history.
- **Holding the card's signatures back from the phones until the end.** The relay has them from the
  moment of use, since the card may never be typed again, so a relay that would keep them is no
  worse placed, and a phone could not check the warning it is given.

- **Saying which card is the latest**, by a number or a time, in place of naming each void one
  (KV-336). One signature would do for them all, but the number would have to outlive a clock
  that moved, a relay restored from a backup and a device enrolled again, and wrong once, every
  phone would refuse the card in the person's hand.
- **Telling the phones through their check-ins' envelopes** (KV-336). A gap would then show that
  the relay held one back, but the device would have to seal one for each viewer after the card
  was made, and one lost before it did would leave them untold.

*Seen outside the tests:* nothing. The tests run the desktop's own code and the phone's over the
real relay, with the check-in device never asked once the card is used.

**Making the card, and cancelling one that was used (KV-340).** Built 2026-12-29, the first of
three for the card's screens, at the check-in device. Using a card from another computer came
next (KV-342, below), and then the phone's words for the countdown (KV-344, below that).

- **The page never has the code.** It asks for a card and is told how that went
  (`app/main/sharing.ts`); main makes the card and draws it in a window of its own
  (`app/main/card-window.ts`). That window runs no script, is sandboxed, has no preload and so
  no call to the app, and its page is answered from memory in a session kept in memory. Its two
  buttons are links the window reads as they are pressed and never follows. Code in the
  dashboard's page cannot read it, nor fetch it (T8).
- **Shown once.** It can be printed through the system's own dialog, or copied by hand by
  someone with no printer. Closed, the code is gone, and a card not on paper is replaced by
  making another.
- **Its window is opened before the card is made** (review of #341), so one that will not open
  costs nobody the card they have. A window still showing the card before is hidden before the
  relay is asked and then closed, since that card may be void whether or not an answer comes. It
  is given back only when the relay refused and sharing goes on, and so replaced nothing.
- **No card is made while the one before is still being printed** (second review of #341). The
  system's dialog cannot be taken back, and finished later it would put a void card on paper
  beside the new one. Which window opens, hides, comes back or goes is `app/main/card-place.ts`,
  run by the plain suite over stand-in windows; each window has an address of its own, and is
  answered with its page alone.
- **Confirmed in main's dialog**, as KV-296's steps are: making one, saying the one there is
  stops working when there is one, and cancelling one that was used, saying when it was used and
  when sharing ends. Refusing is the default. A page that could do either alone could make void
  the card in the person's hand.
- **Which card is replaced is main's own reading of the relay**, taken before the question, so a
  card made meanwhile is not replaced unasked.
- **An answer lost** keeps the card in memory, unshown, and asking again sends that same one
  with nothing more to confirm. The screen says nobody has its code until then. It is let go of
  after 24 hours (`UNFINISHED_MS`), or when the relay is changed, and the screen stops offering
  it then. 15 minutes was tried first: an outage outlasts that, and what is let go of may be the
  card the relay has. A day of the code in memory adds little, since the same process holds the
  device's own keys.
- **A card used is said at the top of the dashboard**, whoever is shown, with when sharing ends
  and the way to cancel, in amber and spoken politely, not as an alert. It can be cancelled
  under Sharing too. The relay is asked when the dashboard opens, every hour it is left open,
  five minutes after an ask that came to nothing, and again as sharing is due to end.
- **A use once known goes on being said** while the relay is silent, or this computer's own
  files will not open, since the 72 hours run either way. Main remembers it, so reloading the
  page does not lose it, until the relay says that none is used, to the page's ask or to main's
  own as it cancels (reviews of #341). What was asked before a card was made or cancelled is
  told to nobody who asks after.
- **Never “no card” when it is not known.** An answer that did not come, or was not one, is said
  as that; so is a relay's address or a key that is locked or not read yet. One that will not
  open at all is said as itself, with no “ask again”, since asking changes nothing (reviews of
  #341).
- **Making it, and cancelling its use, are the person's own to do**, and both dialogs say so in
  the same words. The dashboard around them still speaks to the caregiver.
- **Not withheld where removing someone is not** (review of #301): a second person taking
  readings here, or a history that will not open, stops neither.
- **A pairing refused because a card is in use says so**, and where to cancel it.

*Its limits:*

- **Printing hands the code to the operating system**, whose print queue may keep a copy, as a
  printer may. “Print to PDF” makes a file of it. The window says to keep it on paper only, and
  cannot hold anyone to that.
- **Nothing checks that it is on paper.** The app knows that a card was made, not that anyone
  has it, and says so beside the way to make another.
- **A use is noticed only when the app is open.** Nothing is raised by a computer left off for
  the three days; the caregivers' phones are told meanwhile. And what main remembers goes with
  the app: opened while the relay is silent, it says that it does not know.

*Seen outside the tests:* the built app on Windows against a real relay, with main's dialogs
answered by a script. A card was made; its code was not in the dashboard's page, which could not
fetch the card's address; the window's buttons were pressed by mouse and by keyboard; the card
was used with the code read off it, said on the dashboard, and cancelled; and one card was
replaced by another. With an answer from the relay lost, the window before it closed and the
same card was finished; with one refused, the window before it came back. With the print dialog
held open, no other card was made until it was over. The first such run is what found the
buttons doing nothing: main's guard on every window refuses a press before `will-navigate`,
where they were first read. The card was drawn to a PDF, on one page. The system's print dialog
was stood in for, and no paper was printed.

**Using a recovery card, from any computer (KV-342).** Built 2026-12-29, the second of three for
the card's screens. What the phones say of the countdown came next (KV-344, below).

- **Nothing has to be set up.** *Use a recovery card* is on the first screen of a computer where
  Kinvue never was, and under Sharing wherever sharing stands there, a list or a key that will
  not open included (KV-292). It leaves nothing behind: no file, no key, no relay kept.
- **The page never has the code**, typed no more than printed (T8). The button opens a window of
  main's own (`app/main/use-card-window.ts`): no script, sandboxed, no preload, a session in
  memory. With no script, what is typed reaches main as the address a form's button leads to,
  read as it is pressed and refused, so nothing is ever asked for at it. Its policy lets a form
  lead to that scheme only. The address pressed has the code in it, and is never logged: a test
  lists every navigation main listens for and fails if anything it logs names one (review of
  #343).
- **Two presses, never one.** The first finds the card and changes nothing: how many phones have
  access, since when, and when each last fetched. The second, on that page, uses it. No dialog
  of main's own follows, as one does the page's steps (KV-296), because the window is main's
  already: no code but main's draws it or can press it.
- **A mistyped code is caught before any relay is asked**, by its check characters, and said
  beside the field with what was typed still in it.
- **An answer that did not come is said as not known**, never as not used, and so is a proxy's
  5xx. Asking again is safe: a card used already answers with that use, and its 72 hours still
  count from then. Only a refusal, with nothing unanswered before it, is said as nothing having
  changed. Nor is a relay that no longer knows the card, after a try that went unanswered: it
  may have been used, and that cancelled since (review of #343). A step that fails on this
  computer ends on a page that can be pressed, saying no more than is known.
- **Its pages say “the check-ins”, not “your”** (review of #343). The card is its owner's and
  is worded to them, but whoever types it in, on another computer, may be a relative.
- **It says who can still cancel**: the check-in device, whoever has it now. Typing the card in
  again shows whether its use still stands.
- **The device it retired says who *had* access** (`ended`, `app/shared/sharing.ts`), and that
  nothing more is sent, there and under each check-in still waiting. The relay's word takes
  nobody off the list: a relay that lied could otherwise have the only record of who holds their
  check-ins gone. The person clears it, in main's dialog, once the relay has said so again.
  Until they do the device will not enrol again, which would list those from before as having
  access. Main asks the relay itself before enrolling over a list, whatever the screen shows
  (review of #343). **A relay gone for good can never say it again.** Its silence is said as
  that, and the way to an empty list is then the one there was: remove each person, then take
  them off without the relay (KV-300).
- **The outbox stops asking** (review of #343). A relay that says so takes nothing however often
  it is asked, so it is asked again only when a check-in, a deletion or the list gives reason
  to, and it is logged once. New check-ins are not given meanwhile, though deleted ones are
  still taken out. Should the relay say otherwise, the same pass gives and sends them all. It is
  not kept over a restart, whose first pass gives what is new before it asks.
- **The list shown every four weeks (KV-313) goes on**, as who *could* see them, until it is
  cleared (review of #343). It was stopped at first, on the relay's word alone.

*Its limits:*

- **It cannot say whose the phones are.** The relay knows no names. The device could leave it a
  list sealed to a key made from the card's code, which only the card would open; that is a
  second key, more for the relay to keep, and a list to send again at each change, so it is
  apart from this.
- **The code is in memory, and in that window, while it is typed**, and the card's key until it
  is used or the window closed. Whoever can read either then has the card.
- **A relay that lies about a card ending everything** stops this device showing who has access
  as such. The names stay on the screen, and on the list shown every four weeks, as who had it,
  and nothing new is sent to anyone while it says so.
- **Whether the 72 hours are over is read off that computer's clock**, which the relay has
  already held to within its own few minutes.

*Seen outside the tests:* the built app on Windows against a real relay, with main's dialogs
answered by a script. On a computer never set up, the window was opened from the first screen
and a wrong code typed and sent by keyboard alone. On another run a card the app had made was
typed in; two phones were found; it was used with the relay's answer lost, asked again, and said
on the dashboard. With the relay moved past the 72 hours, the dashboard listed who had had
access, would not enrol, and cleared the list; asked to while the relay was silent, it cleared
nothing and showed the list with a way to remove each person. The code was in neither the dashboard's page nor
the window once the card was found. Not run on macOS or Linux, nor with a screen reader.

**What the phones say of a recovery card (KV-344).** Built 2026-12-29, the last of three for the
card's screens. The phone already knew that one was in use or called off (KV-332, KV-336).

- **While one is in use** it says when sharing ends, by this phone's own clock and zone; that a
  card did it, and what that is; that the card does not stop new check-ins before then, and that
  the phone deletes what it has after; and that only the check-in computer can call it off. There
  is no button, so it says why. Who used it is not known, so it is not guessed at, but asking the
  person is suggested: a card found and used to cut them off should reach every caregiver (T14).
- **It is said from what the phone keeps**, not from the relay's last answer: before there is
  one, with no signal, after a restart, and when the check-ins will not open. The card is kept
  with the share's keys, so it is read apart from them. For the last of those the relay also
  tells a phone of a card in use at `GET /v1/standing`, all that such a phone asks.
- **Past the time, it is not dropped**, which would read as called off, and only the device's
  signature says that. It says that sharing was set to end, and that it keeps asking. **That
  something may be wrong waits for an answer** (review of #345): only once the relay has answered
  since, five minutes past the end as its clock may be that far behind, and has not shown that
  sharing ended, does the phone say it could not check, and to tell whoever looks after the
  relay. An app opened after the end has not asked yet, and no signal is no fault of the relay's.
  While it is being looked at, the phone asks as the time comes, and five minutes later as ever.
- **Called off, it says so until the caregiver closes it**: they may have made plans on the
  first. It does not go by itself once the day has passed, since one who saw only the countdown
  would never hear, so a person's line says there is a message to close (review of #345). A phone
  never told of the countdown says nothing, and once sharing has ended only that is said (KV-31).
- **Above everything else about the check-ins**, on the latest ones and on the history, and after
  the day's verdicts on each person's line where several are followed. Read out apart from the
  other notes, so that neither is said again for the other (review of #345). Drawn in ink and not
  in amber, which on that screen is a verdict about the person.

*Its limits:*

- **A phone nobody opens says nothing.** There is no push for this, and the daily reminder
  (KV-43) says only that it is time to look.
- **A relay can keep the countdown from a phone** (above), which then says nothing of it.
- **A phone whose check-ins do not open never says that it could not check**: what the relay
  answers it is not an answer about check-ins. It says that they do not open, and keeps asking.

*Seen outside the tests:* the screens in a browser at a phone's size, over a real relay, with two
people followed: a card used, called off and closed, another used, and then the relay stopped,
with the kept time in the past, and again a few seconds ahead, to see it come. Not seen on
a phone, in the Android app, or with a screen reader.

**The daily reminder (KV-43).** Built 2026-12-29. Until it, a caregiver learned nothing unless they
thought to open the app. It was planned as a summary pushed to the phone, and came to two smaller
things.

- **The summary is the app's first lines.** With several people followed, each already had one with
  today's verdicts, or how long ago the last check-in was (KV-321, KV-346). It now also says
  what was noted first, which is the most of it, and how many more: *Looks different (pulse above
  usual, and 2 more)*. Under a verdict that looks normal as well, since pain can be reported on
  such a day. How much a rule counted for is not said, there or on the card. With one person
  followed there is no such line: their card is right there.
- **The reminder is the phone's own, and not a push.** A push goes through Google, which learns that
  this phone gets Kinvue's messages and when; it needs an account of the household's with Google
  and a key on the relay (#46), and stops when the relay does. What it would have added is that it
  could say a summary was ready. The phone's own alarm asks nothing of anybody.
- **It comes every day and says the same**, new check-in or not. One that came only with
  something to see would have a meaning, and a quiet phone would be read as good news, or waited
  for as an alert. It cannot know what there is either: the phone asks the relay only
  while somebody is looking (KV-318), and it does not start asking at a set hour, which would be
  in the person's list of when their check-ins were fetched as though somebody had looked.
- **It names nobody**: *Time to look at the check-ins. Your daily reminder. It comes every day,
  new check-in or not.* Fixed text from the app's resources, which `shell.test.ts` holds whole (T6).
  That the app is Kinvue shows, as it does on the phone's home screen.
- **Off until it is turned on, at a time the caregiver picks.** Android's question whether the app may
  show notifications is asked then and not before. If the answer is no, or becomes no in the
  phone's settings, the screen says that it is set and will not appear, and the phone is no longer
  woken for it. It is taken down when the app is opened, and does not come while somebody has the
  app open. When the last person followed goes it is turned off, and the screen says so. That is as
  soon as the phone can know: it learns that sharing ended only while the app is open. It is not
  kept for whoever is followed next, for whom nobody turned it on.
- **It makes the phone's ordinary sound**, on purpose (review of #350). A silent one is nearer to "not
  an alert", and is easily not noticed on a phone lying locked, which is the one it is for. It comes
  at a time the caregiver picked and never says anything is wrong, and does not come up over
  what they are doing. An app cannot make its notifications louder once they are made, and the
  caregiver can silence this one in the phone's settings.
- **An alarm that Android may give late** (`Reminder.java`), up to an hour by its own rules and later
  while it saves battery. From Android 12 one exact to the minute is a permission meant for clocks
  and calendars. Android 11 has no such hour: it may give an alarm late by three quarters of the time
  it was set ahead, which for this one is most of a day, but it asks nothing for an exact one, so
  there it is exact (review of #350).
- **Each sets the next one, and it is set again when that is lost or no longer right.** Android
  forgets alarms when the phone restarts, the app is updated or it is told to stop. And it keeps the
  moment an alarm was set for, not the time of day: in another time zone, or once the clock is set
  otherwise, that moment is no longer six o'clock. So it is set again on the first two, on a change
  of the zone and one of the clock, and whenever the app is opened (`ReminderReceiver.java`,
  which no other app can reach). The time is kept beside the page's things, in no backup.
- **One the phone was off for is made up for**, up to four hours after its time (review of #350): a
  quiet phone on the day it was restarted is the one that must not be read as good news. When
  the next is due is kept, and one still due as the phone starts was missed. Later than that it
  waits for the next day's, or a phone turned on in the morning would remind of the evening before.

*Its limits:* a phone that is off for longer than that gives none that day; an app told to stop in
the phone's settings gives none until it is opened; and some makers' phones hold back an app that is
not opened, which has not been measured. The screen says it can be late, and that it is no sign
of anything.

*Tested:* the next time to give it, over the days the clocks change, on a computer; the screen; and
on an emulator in CI, on Android's own alarms and notifications, that it comes by itself a minute
after it is set, may never be more than an hour late, says what it should, sets the next, goes when
the app is unlocked, does not come while it is open or once it is off, and is made up for when it was
missed. A restart is stood in for there: the phone is not restarted, nor the app updated. The
screens were looked at in a browser at a phone's size. **Not seen on a phone.**

**The first screens (KV-318).** Built 2026-12-27, the second part of #42: pairing, and the
latest check-ins of each person followed. History, trends, and a view of several people came
next (KV-321, below). In `caregiver/screens/`, over the client above and nothing else.

- **The card is the dashboard's own**, moved with the chart, the boundary and the colours to
  `ui/`, which may import neither app. Lint holds that, and the dashboard's built stylesheet
  was byte for byte the same after the move. Tailwind finds classes only below the page's own
  folder, so each app names `ui/` for it, and a test holds both to it: without that line
  the cards would lose their styling with every test of the screens still passing.
- **It says what was sent, and never scores it again** (KV-32). `present` compares a stored
  verdict with what today's rules say, which a viewer cannot: its history starts where
  sharing did. `presentAsSent` composes the same words from the facts the record carries,
  and in place of that comparison says "decided by rules that have since changed" when they
  have, as far as this app knows. Never "today's rules" (review of #319): a phone updated
  before the check-in computer is sent verdicts that computer's own rules gave that morning.
  Only when a *verdict* could have moved: version 2 changed words alone, so
  `VERDICTS_MOVED_IN` is set apart from `RULES_VERSION`, and a second fingerprint fails if a
  verdict moves without it. A check-in from rules newer than the app keeps its own words;
  its notes on what was never compared, for which no words are sent, are still composed.
- **The caregiver names the person, on the phone.** A name never leaves the check-in device
  (KV-32), so the phone asks for one, says it stays there, and refuses one already used. It
  is kept with the share's keys, and outlives the share only until its "sharing has ended"
  is taken off the list: with two people followed, that line has to say whose. Until named,
  a share says when it was paired, so two left unnamed can be told apart. Ended, it says no
  date (KV-31), so two that ended unnamed read the same.
- **What is wrong is said beside the cards, never instead of them** (T13). Each way a
  delivery stops, each answer that is not a mailbox, and what is held aside has words of its
  own, saying that what is shown may not be the latest. None gives a cause this phone does
  not know. A message a newer app could read is told from one nothing could, so nobody is
  sent to an update that would not help.
- **A card that is not from today says so**, by the person's day and not the phone's, or
  yesterday's "looks normal" reads as this morning's. When that is longer than usual for them,
  it says that instead (KV-346).
- **It asks on opening, on coming back to the app, every five minutes while shown, and when
  asked to.** Never while hidden (review of #319): a check-in fetched at 3 in the morning by an
  app nobody was looking at would be shown to the person as fetched then. Asking an empty
  mailbox hands nothing over, so that adds nothing to those times (KV-311).
- **An ended share is read once when it is drawn**, which is what deletes check-ins left by
  an app killed between marking the end and deleting them (T12, review of #319).
- **"Follow someone else" goes back to a pairing still open**, where it can be stopped: only
  one may be, and a form refused for it has no way to.
- **A shell stood in for by a browser** (`caregiver/dev/`), to try the screens before #179.
  It keeps the phone's keys in `localStorage`, so lint refuses to let anything import it and
  the bundle test fails if it is reached.

*Seen outside the tests:* at a phone's size in Chromium, over the real relay and the check-in
device's own code: paired by code, named, a day's check-in with every rule that fired, the
relay gone, and the share ended, which left nothing in storage but its id and the name. Not
on a phone, and not with a screen reader.

**History, trends and several people (KV-321).** Built 2026-12-27, the last of the screens #42
asks for. Each person's section opens a page of its own: the dashboard's chart, then every
check-in this phone holds for them.

- **No usual is drawn unless it is the one the latest card had.** A viewer holds what it was
  sent, and a usual worked out from less would contradict the card under it. Most often it
  holds everything that counts, since sharing starts at the earliest check-in behind the
  usual (KV-32). `trendAsSent` checks rather than trusts that: the check-ins held must match
  the card's own count of them and when the first and last were taken, under rules this app
  has. Otherwise there is no line, no band, and a sentence saying why. It catches seeded days,
  which never leave, one held aside, and one deleted at the check-in device since. Matching a
  count and two times is not proof that every one between is the same, so a swap inside the
  span would pass; nothing in the app makes one, and a digest on the card is #323's (review
  of #322).
- **What an earlier day was found to be is read off its card**, not worked out again, and on
  the dashboard now too (review of #322). The days nearest the start of sharing were compared
  with check-ins this phone was never sent; and on the check-in device, once a check-in had been
  deleted, a day worked out again could differ from the card the note said "says otherwise". A
  card with no verdict, or one from rules this app does not have, is not counted.
- **Where what is shown starts is said**, and that their check-in computer may hold earlier
  ones, so a chart that begins where sharing did is not read as beginning where they did.
- **Days with none are counted, and no more is said of them.** "No check-in is shown here for
  the 3 days between", by the days where the person was. Some people check in twice a week:
  that a gap was long is said only while it lasts (KV-346). A gap in the *stream* cannot be
  inside the history, since receiving stops at one (T13); it is said above it, as on the first
  screen, by the same code.
- **A fortnight of days at a time**, every rule in full on each. A press adds a fortnight and
  puts the focus on the first day it added, so reading goes on from there.
- **Several people are a line each at the top, in the order they were paired.** Never whoever
  needs a look first: that would rank people by how they are, and move a line under a thumb.
- **A line may not reassure more than the cards do.** It gives every verdict of the day in
  order ("Looks different, then Looks normal"), gives a date and no verdict when the latest is not
  from today, and says there may be newer when the relay did not answer, a delivery stopped,
  or a check-in is held aside that is not on the screen.
- **Each share's state is kept above the screens** (`share-states.ts`, review of #322), not in
  each: a history opens on what the list had, going back finds the list as it was, at the
  person it was left for, and each share is asked after when it was due and by one ask at a
  time. Only for a share that is on the screen: the person's list of when this phone fetched
  is not to fill with people nobody was looking at.
- **The chart is drawn narrow on a phone**, near the size its text is given; the dashboard's
  drawing scaled down put its dates at about five pixels. A tapped day stays up until it is
  tapped again, by its check-in and not its place, since a new one moves every place along. A
  tap is a finger that lifts where it landed, so scrolling past the chart picks nothing.
- **The card wraps.** At twice the text size its date and last reading ran off a phone's edge.
  The dashboard's cards wrap the same way when as cramped, and its chart answers a tap.

*Seen outside the tests:* at 375 by 812 in Chromium, over the real relay and the check-in
device's own sealing, before the review of #322: two people, one of 34 check-ins with
their usual drawn and one with a check-in missing from behind it and none drawn; the rest
of a history opened; the relay stopped; the people's lines by keyboard; and the history,
the list and the pairing form at twice the text size with nothing past the edge. Not on a
phone, and not with a screen reader, which wait for the shell (#179).

After it, the desktop app on a scratch history: its cards and chart as they were, and the chart by
real touch events, where a scroll picks nothing, a tap shows a day and a second takes it down.
The rest of what the review changed was checked in tests only.

### What a record carries on its own (KV-30)

Decided 2026-10-02. A record used to have to make sense only inside one file on one machine.
Shared, it lands on a viewer's phone, is read there by code of another age, and outlives the
code that wrote it. What #30 asked, and what was decided:

- **Its format, on the record.** `format` (`RECORD_FORMAT` in `core/session/format.ts`) is
  written on every record, and always on one that leaves (KV-37). A reader refuses a record
  in a format newer than it knows rather than reading it as one it does: the check-in device
  refuses the whole history, as it refuses a newer file (`NewerStoreError`): leaving one
  record out would score every later check-in against a usual missing a day, and it cannot
  be left out of one person's history only, since a record in a format this build does not
  know cannot be trusted to say whose it is. A viewer is placed differently (review of
  #182): it never rescores (KV-32), and it knows whose a record is from the share it came
  in, not from the record. So a viewer holds just that record aside and shows the rest,
  saying a check-in needs a newer version of the app; refusing everything there would cost
  a caregiver every person they look after and protect nothing. The phone says so, and says
  it only of one a newer app could read (KV-318).
  An entry the device cannot read at all — not a record, or a format that is not one — is
  refused the same way as a newer one, with no offer to set the history aside
  (`UnrecognisedRecordError`): the file is as intact, and archiving a baseline over one
  entry somebody needs to look at would be the destructive answer. **It is bumped only when a reader of the old format would
  misread the new** — a field that changes meaning, or is renamed or removed. KV-16's meal
  question would have been one. Adding a field is not: every reader leaves behind what it
  does not know (`toShared` does by construction), so bumping for one would lock older
  readers out of records they read correctly. **Since KV-181, any change to an existing
  field's type bumps it too**, widening included: every field is checked as it is read,
  so an older reader would refuse such a record — and its whole history — as one it cannot
  read, where bumped it says what is true, that a newer version wrote it. Format 1 is
  every record so far, both meal questions included, since today's reader reads both. **One number covers both shapes a
  record is read in** — as stored, by an older check-in app, and as it leaves
  (`SharedRecord`), by a viewer — and is bumped when a reader of either would misread the
  new. So a change to what leaves can need a bump with nothing stored changing, and a test
  pins the share tables beside the number so that is decided, not missed; the other way
  round, a change to a field that never leaves bumps it too, and viewers hold back records
  they could have read until they are updated. That cost was taken over two numbers kept in
  step by hand (review of #182).
- **No migration that rewrites history.** A record from before KV-30 carries no format; it
  is format 1 by definition and read as that (`formatOf`), and nothing on disk is rewritten
  to say so. A migration editing every record would be the riskiest write the store ever
  made, to record what is already true. The file's own `version` is unchanged, so a build
  from before KV-30 still reads a file written since, ignoring the new fields. A future
  format that does change a meaning is read through a function from the old to the new,
  applied as it is read and never written back — the way `asAskedNow` already reads a
  seeded day from before KV-16.
- **Which rules gave the verdict.** `assessment.rulesVersion` (`RULES_VERSION` in
  `core/scoring`) is written on every verdict. A viewer never rescores (KV-32), so without
  it a caregiver reading last year's flag could not tell it came from rules the app no
  longer has; with it, #42 can say so where the check-in device says it with a drift line
  (KV-138). It is bumped whenever the scorer would store something different for the same
  check-in and history, and `core/tests/rules-version.test.ts` makes that a check rather
  than a rule someone remembers: it scores a fixed set of check-ins, straddling each
  comparison rule's line, and pins a hash of what comes out beside the version. A change
  to a threshold, weight, rule or sentence fails until both move together. It catches what
  that set exercises, which is why it straddles the lines. Verdicts from before it carry
  none, and read as unknown: several earlier scorers gave them, and which is not recorded.
  **A different version does not by itself mean a different verdict.** Version 2 (KV-227)
  changed a sentence and no rule, so the check-in device shows a version 1 card with no
  drift line. What each version changed is listed beside `RULES_VERSION`; whether #42 says
  "older rules" for a words-only version is #42's to decide, and a viewer that wants the
  current sentence can compose it from the stored facts, which needs no rescoring.
- **Person identity was settled by KV-32.** `personId` never leaves the device — the
  share's own opaque id replaces it (KV-37) — so a readable local id like `demo-margaret`
  is sent nowhere, and the global uniqueness the ticket asked for is the share id's. A
  person added once #18 allows more than one gets a random UUID as their local id as well,
  so the file names nobody; the existing id stays, since rewriting it would rewrite every
  record.
- **No field for the device that wrote it.** Its three uses are answered better elsewhere.
  Pairing and revocation (#40, #45) work by device keys (KV-33), and every envelope a
  viewer receives is signed by the check-in device's key, which proves who sent it where a
  field could only claim it — and two names for one device could disagree. For debugging,
  the format and the rules version say which code wrote a record and which scored it.
- **The same record arriving twice is one record.** Ids are UUIDs and never reused, and
  `append` on any store behind the `SessionStore` seam is idempotent (`sameRecord`): a
  record already held, arriving again, writes nothing; a *different* record under a held id
  is refused — not merged, and not taken for a duplicate, since either would lose one of
  the two unseen. Key order, and a format of 1 left unsaid, are not differences. A record
  that does have to change on a viewer — the pain note turned on or off for them later, or
  a deletion — travels as its own message, by id (#41, #45), never as a second copy that
  quietly replaces the first. A deletion wins over the record it names whichever of the two
  arrives first (KV-325).
- **Every field is checked as it is read (KV-181).** A signature proves who sent a record,
  not that it is well formed, so the format is not the only thing read before a record is
  trusted. `checkRecord` (`core/session/check.ts`) checks each field against its type —
  required fields present, the meal question answered exactly one way, verdicts, moods and
  reasons within their values, and `null` only where a field can hold it — and gives the
  first reason, naming the field. It never repairs. Fields it does not know are left
  alone, since adding one does not change the format. It checks types, not ranges: a
  `confidence` of 95 — a percentage a sender failed to convert — passes, so ranges stay
  with whoever produces a value and whoever leans on one. Every shape the store has ever
  written passes: each field added since the first commit is optional, and the one
  required field that changed widened (`confidence`, KV-12). One spec per shape, typed
  over its keys, so a new field does not compile until it is checked. What a refusal does
  is each reader's:
  - **the check-in device refuses its whole file**, under the same no-button sentence as an
    unrecognised format (`UnrecognisedRecordError`), now naming the field — an entry it
    cannot read cannot say whose it is, and a file set aside over one entry would cost a
    baseline;
  - **a viewer holds the one record aside** and shows the rest: `checkShared` asks of a
    received record what `checkRecord` asks of a stored one, steered by the share tables
    so the two cannot drift, and the viewer knows whose it is from the share. How it says
    so is #42's.
  `toShared` refuses a record `checkRecord` refuses, so nothing leaves that a viewer would
  have to hold aside.

### Exporting, deleting, and how long a history is kept (KV-21)

Decided 2026-10-04, revised in review of #184. There was no way to export a person's
history, no way to delete it, and no retention policy — `sessions.json` grew forever —
and `README.md` was silent on all three. For an identified person's physiological data,
"it's local" is necessary and not sufficient. It applies on one machine before anything is
shared, and sits here because its tombstones are what sync will carry (#45). Built in
`core/session/lifecycle.ts` (removal, export, the restore plan and the sentences the
screens show), with tombstones in `store.ts` and the controls in `HistoryPanel` and
`ConfirmRemoval`; `README.md`'s privacy section says what is true.

- **Export is a restorable file, one per person.** Their records exactly as stored —
  format, verdict and pain note included — inside a small container that says what it is
  (its own `kind` and `version`, and when it was made), with the tombstones below. Not a
  spreadsheet: a file someone can read but not restore would do nothing for KV-33's limit,
  that a dead check-in device takes the history with it. This makes the history
  recoverable **if the person exported it** — export is manual, so T14 stays a limit for
  anyone who did not. **Nothing schedules or nags; the date is shown instead**: beside
  the export control, "Last exported: never", or "Last exported 3 October (41 check-ins
  since)", so how much a dead device would take is visible without a prompt an older adult
  may not follow (review of #184). A readable form can come later, on top. **Seeded demo
  days are not exported**: they are about nobody. **The pain note goes with its
  check-in**: it is the person's own data, exported at their own device.
- **Restoring writes everything it accepts, or nothing, and says which.** A restore that
  stopped halfway would look like success, so the file is read in full before anything is
  written, in this order (review of #184):
  1. **The container's `kind` and `version`.** Not a Kinvue export: refused. A newer
     container: refused as *made by a newer version of Kinvue, which can restore it*.
  2. **Each record's format** (KV-30). One newer than this build reads: the whole file is
     refused with the same newer-version sentence, never entry by entry — the person needs
     a newer app, not a list of entries.
  3. **Every field of every record** (`checkRecord`, KV-181) **and every tombstone.** Any
     refusal refuses the file, naming the entry and the field.

  Then records are merged by id: one already here is the same record (`sameRecord`, KV-30)
  and changes nothing; a different one under an id already held refuses the file. **A
  record this device has a tombstone for is skipped, and the screen says so** — "None
  restored: all 60 check-ins in this file were deleted on this device on 3 October, and
  stay deleted", or "Restored 12; 3 others were deleted here and stay deleted". Skipped is
  an outcome reported, not a partial write. A refused restore changes nothing, and offers
  nothing that would: the history already here is never set aside to make room (the
  mistake #182's review took out of the store). Restoring the same file twice changes
  nothing.
- **The three version numbers answer three questions.** The store file's `version`
  (KV-13) is the shape of `sessions.json`; an export's container `version` is the shape of
  an export; each record's `format` (KV-30) is the shape of a record, the same inside both.
  Each moves on its own, and each is read before the thing it describes.
- **Deleting: one check-in, every check-in before a date, or a person's whole history.**
  "Before a date" is one instant — midnight at the start of that date, in the device's own
  zone when the person deletes — compared with each `capturedAt`, so a record from before
  KV-28, which has no local day (`localDateOf` answers null), is decided like any other
  rather than left behind by an unstated rule; and the screen shows how many check-ins it
  will delete, and when the last of them was taken, before anything goes. It is the
  person's action, at their own device, confirmed on screen, which says it
  **cannot be undone, not even by restoring an export** — the export it offers first is a
  copy to keep, not an undo (review of #184). The record is removed from the store, not
  hidden in it; what a disk keeps of a file rewritten over is a cost below. What is kept
  is a **tombstone**: the record's id, whose it was, and when it was deleted — no reading,
  no answer, no note — so a deletion can travel (KV-325) and outlast an export. **Tombstones
  live in `sessions.json`, beside the records.** **A seeded day leaves none**: it never
  leaves the device, so there is nothing to tell, and its id repeats across installs —
  a tombstone for `seed-demo-margaret-4`, exported and restored elsewhere, would delete
  another install's demo day the file never mentioned (review of #184).
- **A tombstone wins over the record it names, whichever arrives first — for a copy that
  comes back through the app.** A restored export, or a record arriving by sync, cannot
  bring a deleted check-in back. This is KV-30's rule, made concrete: a deletion an export
  can undo is not one.
- **Restoring never deletes** (review of #185). A tombstone that arrives in a restored file
  is kept only to stop that check-in arriving later — so an older export cannot bring back
  what a newer one says was deleted — and is ignored for a check-in this device holds.
  Deleting stays one action: the person's own, confirmed on screen. An export is not
  signed (T16), so a restore that could delete would hand that power to whoever could edit
  the file on its way; and it would be a deletion reached by choosing a file, with no
  confirm. A deletion that travels to a phone travels signed (KV-33, KV-325). A tombstone from
  an edited file can still reach one, but only for a check-in this device no longer holds.
- **A tombstone does not yet say where the deletion happened** (review of #185). There is
  no device identity to record until #40 brings device keys — KV-30 chose no device field
  for records for the same reason. Adding one then is additive under KV-30's rule; the
  tombstones written before it lack it, and read as unknown. **Not against a rollback of the file itself** (review of #184): restore
  yesterday's `sessions.json` from File History, Time Machine or a sync client's version
  history, and the records come back with the tombstones gone in the same step — nothing
  is left to win. That is the operating system's backups doing what they do, and it is
  T7's limit, below; #175 decides what protects the store at rest.
- **Verdicts already given stand.** A card is a record of what the app said (KV-138).
  Deleting a day does not rescore the cards that were compared against it: they keep their
  stored verdicts and counts. Check-ins after it are compared against what remains. A card
  whose usual included the deleted day may gain a drift line, which says the verdict would
  differ now and not why — the same line a change of rules produces. Rescoring was
  rejected: it would rewrite what a caregiver had already been told. **The confirm screen
  says so** (review of #184): older cards compared against these days may note that they
  would read differently now — so a line appearing on a settled card, on a day when
  nothing about the person changed, has been explained before it appears.
- **Kept until the person deletes it, deliberately.** No automatic window. A person's own
  log, on a device they control, deleted on a schedule nobody chose, would surprise more
  than protect; and the usual reaches back by count (14 usable check-ins), not by age, so
  age is not what makes old data matter. What is held elsewhere has its own limits — the
  relay keeps ciphertext at most 14 days (KV-33) — and protection at rest is #175's.
- **The pain note shares its check-in's lifecycle.** Exported, kept and deleted with it. It
  is already treated apart where that matters — sent only to a viewer the person chose
  (KV-32) — and how it is protected at rest is #175's question. Deleting only the note
  would edit a record, which is never done.

**What it costs.**
- **Anyone at the device can export or delete.** The app has no notion of who is at a
  shared computer: the same limit #40 meets for approving a viewer, and #175 for data at
  rest (T2, T7).
- **An exported file is the whole history in plain JSON**, wherever it is put — a USB
  stick, a synced folder, an email — outside `userData` and any account boundary. The
  screen that makes one says so. Its own row: T16.
- **What a disk keeps of a deleted record.** A deletion rewrites `sessions.json` through a
  temporary file and a rename, so the old file's blocks are released, not overwritten:
  reachable for a while from free space, a filesystem journal, an SSD's spare area, a
  shadow copy, or a sync client's version history. Since KV-175 that residue is
  ciphertext where the computer holds a key, and plain where it does not (T7). "Deleted"
  means gone from the app and from the store, not from the disk.
- **Tombstones outlive a whole-history delete, and say something** (review of #184). A
  person who deletes everything leaves one entry per check-in they ever took, with whose
  it was and the day they erased them — at a shared computer (T2), in a plain file (T7),
  that is how many check-ins there were and when they were wiped. They cannot be removed:
  they are what stops an export made earlier, or a copy arriving by sync, bringing the
  records back. The confirm screen says so before a whole-history delete. They accumulate,
  one small entry per deleted check-in, for as long as a copy could exist — which on one
  machine is indefinitely.

### The check-in device's own data at rest (KV-175)

Decided 2026-10-06. Every remote defence assumes the check-in device belongs to the person,
but its own history had no protection beyond the operating system's account boundary:
`sessions.json` was plain JSON, readable by anyone who could read that account's files — a
backup, a sync client's copy, the free space a deletion left behind (KV-21) — and on the
shared family computer this app is likely to sit on, that boundary may not exist (T7). An
export (T16) is the same history outside even that boundary.

- **The history is encrypted with a key the operating system holds** — Electron's
  `safeStorage`: DPAPI on Windows, the Keychain on macOS, the desktop keyring on Linux.
  The whole file: check-ins, pain notes, tombstones and the last-export date alike, so the
  pain note is treated as everything else is (KV-21). Nothing for the person to set or
  remember, and nothing to lose but the account itself.
- **What that protects, and what it does not — said in `README.md`, not only here.** It
  protects a copied file, a backup or a sync client's copy opened under another account or
  on another machine, and the residue a deletion leaves on disk, which is now ciphertext.
  It does **not** protect against anyone signed in as the same user — family on a shared
  login, opening this app — or malware running as them: the operating system decrypts for
  this app whoever is at the keyboard. On Windows and Linux any program that user runs can
  ask for the same key; on macOS the Keychain ties it to the app that made it, which is
  narrower, and brittle (below). **It does not stop a rollback either** (review of #186): a
  `sessions.json` restored from File History, Time Machine or a sync client under the same
  account opens as the app does, so restoring yesterday's file still brings back what was
  deleted since, tombstones and all. That stays T7's limit, and README says so in those
  words rather than "protection at rest is #175's".
- **Why the store has no passphrase when an export may** (review of #186). The case that
  opens this section — family sharing one login — is the one the operating system's key
  does nothing for, and only a secret the person knows would. It was weighed, including as
  an optional second layer, settable once a protected export exists, so that forgetting it
  costs the device copy and not the history. It is not taken now, for two reasons the
  export does not share. A store passphrase is asked every time the app opens, before the
  person in front of the camera can check in — daily friction for the older adult, where
  an export's is once, at the moment someone chose to make one. And the boundary that shared
  login lacks is better given back where it belongs: a separate account for the person on
  that computer, which README recommends, or a lock on the screens that change who sees
  what (#40, T2), which guards decisions rather than reading. An optional store passphrase
  stays open as a later layer; the envelope's `version` is what would carry it.
- **Where the operating system holds no key, the file stays plain, and the dashboard says
  so.** On Linux without a keyring, `safeStorage` falls back to `basic_text`, which is
  obfuscation, not encryption; it is not called encrypted. **Checked by sealing a word, not
  by asking whether encryption is available** (review of #186, KV-378): on Linux, only a
  seal marked as the keyring's counts; on Windows and macOS, any seal made at all. *Asked by
  a trial seal*, below, says why.
- **Every file of it is its own user's to read** (KV-257): `sessions.json`, a history set
  aside and the note beside it, and `api-key.json` are written `0o600`, from before a byte
  is in them. What an earlier build left is dealt with the first time each is read: the
  history, the histories set aside and their note are brought to `0o600`, and a
  temporary file a crash left — the whole history, or the key — is removed (review of
  #258). That matters most where the file stays plain — the history, and the household's
  key, in the clear — but it holds either way. It narrows who on the same computer can
  read the file to its own user, which the home directory usually did already; it does
  nothing against that user, which is the case above. **POSIX only.** On Windows a mode
  sets at most the read-only bit, and what holds is the profile folder `userData` sits
  in, readable by that account and administrators. **A mode that cannot be set is no
  reason to refuse:** a file system that keeps none — FAT on a USB stick — still saves
  every check-in, and a file owned by another account still opens, with a line in the
  log saying it is not private; its next write replaces it with one of its own. The
  relay follows the same policy, through the same helper (`keepToOwnUser`).
- **The same file, and two version numbers, named apart** (review of #186). The encrypted
  history is still `sessions.json`: an envelope with its own `version` and the sealed
  bytes. **The envelope's `version`** starts at 2, above every plain file a build before
  KV-175 knows, so such a build refuses it as written by a newer version
  (`NewerStoreError`) — true, and it leaves the file alone. **The sealed file keeps its
  own `version`** — `FILE_VERSION`, 1 when this was decided and 3 since KV-18 — checked
  as any plain file's is once opened. They move apart: a change to the plain file's shape
  raises the inner number, and a change to the envelope itself raises the envelope's. A
  build that knows the envelope opens it and refuses a newer inner number as newer, so a
  change inside the sealed file needs no outer bump to be refused (corrected in review of
  #206; this used to say any change an older build must not read raised both, which
  KV-18's versions 2 and 3 did not need and did not do). Under a new name,
  an older build would find no `sessions.json`, take the ordinary first run, and start
  and write an empty history while the real one sat unread under the other name — a
  history stranded, the outcome KV-98's review kept *Start a new history* away from newer
  files to avoid.
- **The seam: a cipher handed to the store, not Electron in `core/`** (review of #186).
  `core/` imports no Electron (KV-15), and the file format lives in `core/session/store.ts`.
  So `createJsonSessionStore` takes a cipher — seal, open, and whether it encrypts at all
  — built in `app/main` from `safeStorage`, and a plain one in tests, which stay in plain
  node. The export's passphrase sits in `core/` beside `planRestore`: `node:crypto` is
  allowed there.
- **A plain history is encrypted once the key is on disk — seconds after the first
  start**, where the operating system can, in one write through the temporary file and
  rename. Not on the next check-in: an install only read from would stay plain
  indefinitely. What the plain file left — its old blocks, and every backup taken before —
  stays as it was; that is said too.
- **Nothing is sealed with a key that is not yet on disk** (found building it). On
  Windows, `safeStorage`'s key is wrapped by DPAPI and kept in the app's own `Local State`
  file, which Chromium writes some seconds after the key is made — measured: absent five
  seconds after the first start, there by fifteen. A history sealed in that gap, then a
  crash or a forced quit, and the next start made a new key that opened nothing: the
  whole history unreadable, on the same account. So the cipher seals only once the key
  is in `Local State` (`os_crypt.encrypted_key`); until then writes stay plain, and the
  seal lands as soon as the key has, the dashboard saying meanwhile that encryption is
  being set up. On macOS and Linux the Keychain or the keyring keeps the key itself. Every
  write to the store now runs one at a time, so that seal cannot race a check-in's.
- **Asked by a trial seal** (KV-378). Electron 46 removes `safeStorage`'s synchronous
  methods, so everything here is sealed and opened by the asynchronous ones, which use the
  same key. Tried on Windows under 45.8.3: what either seals, the other opens, so a store
  can go back to an earlier Kinvue, and the key reaches `Local State` as late as before.
  What changed is how the key store is asked:
  - `isAsyncEncryptionAvailable()` is not the old question under a new name. From Electron
    45's source, it answers true once the key store has been asked, a refused Keychain prompt
    included. So `tryKey` in `cipher.ts` seals a word and looks at what came back: this
    account's own key, the fixed key any Linux install holds, or no seal. A test in
    `tests/pins.test.ts` fails if the main process calls that method, or a removed one.
  - **On Linux a locked keyring does not stop a seal.** Chromium falls back to the fixed
    key, and says so only in the seal's mark. Where a keyring is selected, that is read as
    locked, and nothing is sealed; where the backend is `basic_text`, as no key store.
  - **The key is asked for once a run, by Chromium and so by `osCipher`** (review of #384).
    Chromium keeps the first answer, so a key held is held until the app closes, and a store
    locked at the first asking stays locked until then, unlocked or not. Measured on Windows
    with a damaged key in `Local State`: every seal of the run refused. So the sealing loop
    stops at a refusal, and the words for it, sharing's included, say to close Kinvue and
    open it again.
  - **Nothing is decided on the guess before the answer** (review of #384). `holdsKey` is
    only what the platform suggests until the key store has been asked. A household key typed
    while a Keychain prompt was open would have been held in memory for a seal that never
    came, and lost at quit; so keeping it, and setting up sharing, wait for the answer.
  - `decryptStringAsync` also says when text would be better sealed again under another key.
    It is not acted on: with one key on Windows and macOS it is never said, and on Linux it
    marks a seal under the fixed key, which the history's next write replaces and the files
    that decide who is trusted already refuse.
  - **A save waits for its seal in its place in the queue**, as it already did for the disk,
    so a slower seal is never overtaken by the save after it.

  The Linux and macOS parts are from Chromium's and Electron's source, not measured here.
  That includes the backend: Electron 45 and 46 select it as they start, so it is known after
  `ready` though nothing calls a synchronous method.
- **"Encrypted" is said of the file, not of the key** (review of #187). The line on the
  dashboard is a statement about `sessions.json`, so it is read from what is on disk —
  sealed, plain, or nothing yet — never from whether the key is ready: the key can be
  ready while the seal has not landed, or has failed (a rename refused while another
  program holds the file), and the app must not say "encrypted" over a plain file. The
  seal is tried until it holds — every two seconds at first, then every thirty, never
  given up while the key store holds a key — and any write once the key is down is sealed
  anyway. Asking where protection stands changes nothing: the seal is the main process's
  own timer's to make, and it starts only once the window is up, so a key store's prompt —
  the macOS Keychain, a locked Linux keyring — has the app behind it rather than a hung
  app with none.
- **A sealed history is never written plain again** (second review of #187). Whether a
  write is sealed is decided from the file as well as the key: over a file that is
  sealed, every write is sealed, whatever the cipher says at that moment. `encrypts` can
  go false for reasons that are nothing to do with the file — `Local State` caught
  mid-rewrite, the key not yet looked for since this start — while the key in the
  process still opens what is there; written plain then, the whole history would land on
  disk in the clear. If the cipher cannot seal, nothing is written at all.
- **A history that cannot be opened is one of two things, and they are not said alike**
  (review of #186). `safeStorage` fails the same way for a key that is not this account's
  and for a key it cannot reach *right now* — a Linux keyring not yet unlocked this
  session, a macOS Keychain prompt dismissed or locked behind the screen lock — and in the
  second case the file opens on the next launch. Offering *Start a new history* then
  would set a whole readable history aside, and `startNewHistory`'s re-read, which exists
  to stop exactly that, fails the same way while the key is out of reach. So:
  - **The key store is not available** — no trial seal, or on Linux one under the fixed key
    where a keyring is selected — : "This history is encrypted, and this computer's key
    store is not available just now. It may be locked. Nothing has been changed. Once it is
    unlocked, close Kinvue and open it again." **No** *Start a new history* under it.
  - **The key store answered, and the file still would not open** — which includes, on
    Linux, `basic_text` meeting a history sealed under a keyring (second review of #187):
    an answer, with a key that was never the one that sealed it, so not "locked", which
    would have refused the way out for good. "This history could not be opened with this
    account's key. It may have been encrypted for another account or computer, or that
    key may be gone — after a password reset, a history can be readable nowhere." Only
    then is *Start a new history* offered, keeping the file byte for byte beside the new
    one (KV-98), and the sentence says moving computers is what restoring an export is
    for.

  On macOS the two may not be told apart — a Keychain that refuses a prompt can look like
  an answer — so there the second sentence also says that if the computer's key store was
  locked, the history may open on the next launch, and to try that first.
- **An export can be protected with a passphrase, if the person chooses** (T16). It cannot
  use the operating system's key — it exists to be restored somewhere else. Exporting asks
  whether to protect the file; yes encrypts it with a key derived from the passphrase
  (scrypt, then AES-256-GCM: Node's own `crypto`, no new dependency). Restoring asks for
  the passphrase only for a protected file, and a wrong one changes nothing. A forgotten
  passphrase loses that copy, not the history on the device. A plain export stays
  possible, and its screen still says it is unprotected. **A protected export is still a
  Kinvue export** (review of #186): the same `kind`, its container `version` raised, the
  scrypt parameters and sealed bytes in place of the records. A build that knows no
  protection then refuses it as made by a newer version — true — not as "not a Kinvue
  export", about a file Kinvue made.

  Opening one is bounded by what it may cost, not parameter by parameter (review of
  #187): the file names its own scrypt parameters, and limits on each alone let through
  one that took two minutes and 3.5 GB. Four times the app's own cost is the most a file
  may ask. The header the tag covers is read field by field in a fixed order, so a
  formatter that sorts keys does not turn the right passphrase into a wrong one. The
  suggested name says `-protected`, so the copy whose passphrase must be remembered is
  told apart unopened; and an export copied over `sessions.json` is named as an export,
  not mistaken for a history sealed with a key that is gone.

**What it costs.**
- **Same login, malware, a same-account rollback: unprotected**, as above — the limits T7
  keeps.
- **Downgrading is locked out further.** An older build cannot read an encrypted history
  at all, and says it was written by a newer version (README's *Downgrading strands the
  history*).
- **The history is bound to the account.** A new Windows profile or a restored system
  cannot read it, and nor can a backup of the file restored there; an export, made
  beforehand, is the only way across — so how recently one was made (KV-21) matters
  more.
- **What was plain stays plain**: backups and disk blocks from before the first encrypted
  write, and histories set aside by KV-98.
- **A protected export is only as good as the passphrase is remembered.**
- **On Windows, the key lives beside the history, not only in the account** (found
  building it). DPAPI protects the key, but the key itself is in the app's own `Local
  State` file. Lose that file — a cleanup tool, a profile reset, a backup of
  `sessions.json` alone — and the history cannot be opened, even on the same account. A
  backup worth having keeps both files, which is one more reason an export is the way
  across.
- **On macOS, the key belongs to the app that made it, not only the account** (review of
  #186). A history encrypted by a development build and then opened by the first signed
  build (#19), on the same account, meets a Keychain prompt, and is refused if it is
  dismissed: the "not available" case above, retryable, never the set-aside one. #19 must
  keep the signing identity stable across releases for the same reason.

Built: the envelope and the two errors (`LockedStoreError`, `UndecryptableStoreError`) in
`core/session/store.ts`, handed a cipher from `app/main/cipher.ts`, which holds the
key-store checks; protected exports in `core/session/protect.ts`. The envelope is known by
its `sealed` field rather than by its `version`, so a plain file of a later format and a
sealed one can never be taken for each other. `README.md`'s privacy section says what is
true. #19's API key is the same question for a credential (T15), decided the same way:
asked for on first run and held with `safeStorage` (*Packaging and distribution*, below).

### Packaging and distribution (KV-19)

Decided 2026-10-09, on #19. `npm run dev` is not a product: nobody outside this repo can
run Kinvue today. This settles how it reaches a household, and what that costs. Built in
the three PRs listed at the end.

**What was decided.**

- **Windows first.** An x64 installer, because Windows is the only platform Kinvue has run
  on for real — the capture, and since KV-175 the encryption. macOS (Apple Silicon only:
  there is no `darwin-x64` SDK runtime, so an Intel Mac is refused, not installed and left
  broken) and Linux each follow once they have run on a real machine. macOS waits on
  signing as well: its Keychain ties the history's key to the app's signature (KV-175,
  above), so an unsigned or re-signed update could prompt on every release, or leave the
  history unopenable.
- **electron-builder packages it** — 26.17.0, the version this was checked against, pinned
  exactly when it is added, as Electron is. It takes electron-vite's output as it is, and
  has built in the NSIS installer, Electron's fuses (`electronFuses`) and Windows signing
  through Microsoft's service (`win.azureSignOptions`). The updater is a separate package,
  `electron-updater`: a new runtime dependency shipped inside the signed app, so it is
  pinned exactly too (T9), and kept external to the main bundle.
  - **The SDK's runtime takes configuration, not a default** (review of #192). The SDK
    declares all four platform runtimes as hard dependencies — measured, win32-x64 98 MB,
    linux-x64 100 MB, linux-arm64 92 MB, darwin-arm64 66 MB — so `files` excludes the
    three that are not the installer's, or every installer carries all four. And the
    runtime cannot load from inside the app archive: the SDK finds its library with
    `require.resolve` and hands that path to `koffi.load()`, which opens it with the
    operating system's own loader, which knows nothing of archives, and unpacking does not
    change the path it is handed. So the Windows runtime ships beside the archive as an
    extra resource, and the main process points the SDK's own `SMARTSPECTRA_CAPI_PATH`
    override at it before the SDK is imported — set, not defaulted, so a value inherited
    from the environment cannot point the SDK at another library.
- **Installed per user, in one click, with no elevation** (review of #192): NSIS's
  one-click per-user mode, into the person's own profile. Installing an update on quit
  then needs no administrator prompt. Per machine it would, with no window behind it, and
  a household that dismissed it would never update and never be told. On a shared computer
  each account installs its own copy, which is the separate account `README.md` already
  advises.
- **The SmartSpectra key is the household's own, asked for on first run** (T15). The key
  is free to register. The first-run screen asks for it before the first capture, says
  where to get one, and stores it encrypted with the operating system's key, as the
  history is (KV-175) — in its own file under `userData`, never in `sessions.json` and
  never in the installer, so there is no key of the developer's to extract and bill. The
  dashboard can replace it, and never shows it back. Where the computer has no key store,
  it is kept unencrypted and the screen says so, as for the history.
  - **Never sealed before the operating system's key is on disk** (review of #192). On a
    first start on Windows the screen can be answered inside the seconds before Chromium
    writes `Local State` (KV-175, above), and a key sealed then, with a crash before that
    write, could never be opened again. A credential cannot be left plain on disk the way
    a history is in that gap, so the typed key is held in the main process's memory until
    the key lands — usable by a capture, never written — and sealed as soon as it has. If
    the app is closed in between, it is asked for again.
  - **A key file that will not open is one of KV-175's two cases, kept apart the same
    way** (review of #192). The key store not available just now — it may be locked, or a
    Keychain prompt was dismissed — keeps the file, says so, and tries again at the next
    start: a good key is never thrown away for a locked store. A key store that answered
    and still would not open it means the key that sealed it is gone; then the screen asks
    for the key again, and the new one replaces the file.
  - **A packaged build reads only its own sealed key** (review of #192).
    `SMARTSPECTRA_API_KEY` and `.env` are read only by a development build, so a variable
    left in a household's environment can neither override the key the dashboard replaces
    nor quietly meter another account.
  - **A refused key is said to be the key, not the network** (review of #192; narrowed in
    review of #195). The household's own key makes a wrong key possible for the first time
    — mistyped, revoked, over quota — and it cannot be checked when typed, since only a
    capture uses it. The SDK has codes that say so — authentication failed, credit
    exhausted — and those say the key. #192's review also had online `kProcessingFailed`
    name it, reasoning from the offline run, where a failed licence check came back as
    that code (KV-65); but an ordinary bad capture gets it too, and naming the key for
    every reading that did not work is the wrong-cause screen KV-104 removed. So only a
    code that itself says the service or the network names the service, with the key as
    the thing to check if it keeps happening; 8 stays the camera's.

    **Then measured (2026-10-12), and settled by when it fails.** In the packaged app
    with a made-up key, online, every SmartSpectra endpoint answered HTTP 401, and the
    SDK reported it as `kProcessingFailed` (8) — not `kAuthenticationFailed` — so #192's
    review was right that a wrong key arrives as 8, and #195's that the code alone
    cannot tell it from a bad capture. A diagnostic build then logged the SDK's events
    for two runs. The wrong key: idle, starting, error, at 1.6 seconds, with no frame
    judged — not one validation event. The real key with the camera covered: frames
    judged ("no face") from the first second, its full 90 seconds, and no error at all;
    it ended with nothing measured. The error's `retryable` flag was true and told
    nothing. So an online 8 before any frame was judged is the service refusing the
    session, and its sentence names the key first and the service second; an online 8
    after frames were judged stays the camera's.
- **Signed from the first release** (T9). Microsoft's Artifact Signing (formerly Trusted
  Signing), from a release workflow on a GitHub Actions Windows runner; the signing
  credentials are repository secrets and are never on a developer's machine. What that
  costs, checked against Microsoft's documentation on 2026-10-09:
  - **An individual developer must be located in the United States or Canada**; elsewhere
    it takes an organisation (a wider list of countries), or an OV certificate on a
    hardware token or cloud HSM instead, at a few hundred dollars a year.
  - **A paid Azure subscription**: free and trial subscriptions are refused. Microsoft's
    pricing page showed no figures when checked; the Basic tier's price is the one shown
    when the account is created.
  - **Identity validation** with a government ID through Microsoft Authenticator.
  - **The certificate names the signer**: the legal name, with city, state or province,
    and country, in every installer signed. That is published, so it is said here.
  - **SmartScreen still warns at first.** A signature does not silence it; reputation
    builds as the signed installer is downloaded.
  - **The signing identity stays the same from release to release.** The updater checks it
    (below), and macOS's Keychain will.
- **Updates download quietly and install on quit.** `electron-updater` reads this
  repository's GitHub Releases (the repository is public). An update downloads in the
  background and is installed the next time the app closes, so it never restarts in the
  middle of a check-in; the dashboard says when one is waiting.
  - **Checked against the publisher the running app was built to trust** (T9). Before
    installing, the updater checks the new installer's signature against the publisher
    named in the running app's `app-update.yml`, written at build time from
    `win.azureSignOptions.publisherName`. **That field must be set** (review of #192):
    when it is missing, `electron-updater` skips the check altogether and installs
    anything, signed or not, and nothing in the build says so — with Microsoft's service
    electron-builder has no certificate to read the name from, and leaves it empty unless
    it is given. The release workflow fails if the built `app-update.yml` names no
    publisher.
  - **A build that is not signed never updates itself, by two checks rather than by
    intent** (review of #192). Nothing at run time tells an app whether its own binary is
    signed, so the updater is switched on by a build-time flag that only the signing
    workflow sets, and it refuses to start when `app-update.yml` names no publisher. A
    fork, or the owner's own unsigned build, carries an updater that never runs.
- **The update check is the first network contact of the app's own code, and is said so.**
  The SDK already opens three small connections at each launch, and its licence traffic
  during each capture (KV-65); this joins them, at start and once a day after. Each check
  tells GitHub this install's address and the version it runs, and carries no check-in.
  `README.md`'s privacy section says so in the PR that turns it on.

**Decided with it** — what #29 and the first-run scope left here, which need no choice
from the owner:

- **A custom protocol instead of `file://`** (Electron's checklist item 18). The built
  page is served as `app://kinvue/` from the app's own files and nothing else. The scheme
  is registered as privileged — standard and secure — before `ready`: without that the
  page's origin is opaque, `'self'` in its CSP matches nothing, and it cannot load its own
  bundle. **The checks match protocol, host and path, never the origin** (review of #192).
  `app/main/security.ts` uses Node's `URL` so that it imports no Electron, and Node knows
  only its own special schemes: it gives `app:`, `javascript:` and `data:` URLs alike the
  origin `"null"`, so comparing origins would make every URL without one our page again —
  the bug #169's review removed. The `file:` branch already matches this way. The dev
  boundary is re-read then, as the note under KV-29 asks.
- **Fuses** (checklist item 19), flipped on the packaged binary: `ELECTRON_RUN_AS_NODE`,
  `NODE_OPTIONS` and the Node inspector arguments off; the app loaded only from its own
  archive, with that archive's integrity checked; cookies encrypted; no extra privileges
  for `file://`. **What the integrity check does not cover** (review of #192): the SDK's
  runtime — its library, OpenCV, the Vulkan loader and the graph data, about 98 MB — sits
  outside the archive, above, where the fuse does not reach. A file swapped in the install
  folder goes unnoticed by the app; only the installer's signature, checked when it is
  installed, covers it. Writing there takes the person's own account, since the install is
  per user: T7's boundary, not a new one.
- **The camera is checked on first run, not on the first failed capture.** On Windows a
  desktop app cannot raise the camera prompt. Three switches in Settings decide — *Camera
  access* for the whole computer, *Let apps access your camera*, *Let desktop apps access
  your camera* — and a fourth value Windows keeps for each desktop app by its own path,
  with no switch in Settings, which policy or a computer's maker can set (review of #193).
  When any is off, the first-run screen says which, widest first, and where to change it,
  before anyone sits down to a capture that cannot run.
- **The installed app reads the history a development build wrote.** The same `userData`
  folder, for two reasons, either enough (review of #193): the packaged `package.json` is
  named `kinvue` with no `productName`, so the folder is `%APPDATA%\kinvue` exactly; and
  were electron-builder ever to write the `productName` in, `Kinvue` is a name Windows
  does not tell from `kinvue`. The same `Local State`, the same account: what KV-175
  encrypted opens. Checked when built: a history the development build sealed opened in
  the packaged app, all of it.

**What it costs.**
- **A household registers with SmartSpectra once**, for the key.
- **The vendor can tell whose routine it is** (review of #192). T10's licence meter — each
  session's times and per-metric counts — went, under one developer key, to an account
  with no tie to the person measured. Under the household's own key it arrives under that
  household's registration, so the vendor can join when check-ins happened to a named
  account. Traded for there being no shared key to extract and bill; T10 says so too.
- **The owner pays for signing every month, and publishes their name and town** in the
  certificate.
- **Every install contacts GitHub** at start and daily, for the update check.
- **Windows only, for now.**

**Built in three PRs**, each testable without the next:
1. The installer: electron-builder, a per-user x64 NSIS build carrying only the Windows
   runtime beside its archive, the fuses, `app://`, and the first-run screen with the
   camera check on it (review of #192: the check needs a screen to be said on). Unsigned,
   so it never updates itself.
2. The key: its field on the first-run screen, held in memory until the operating system's
   key is down and then sealed, a key file's two failures told apart, a refused key said
   as one, and replacing it from the dashboard.
3. The release: the signing workflow, GitHub Releases, the updater, the "update waiting"
   line, and `README.md`'s privacy section. It needs the owner's Artifact Signing account
   and its three credentials as repository secrets first — accounts this project cannot
   create for them. The workflow builds the installer, so it also reads the fuses back
   from the binary it built and fails on any that differ (review of #193): the config is
   tested, but the config and the binary are two things, and a pinned electron-builder is
   pinned for the difference.

**Built: the installer (PR 1).** `npm run dist` builds
`app/dist/Kinvue-Setup-<version>.exe` (at the root's `dist/` until KV-38), about 157 MB,
from `app/electron-builder.config.ts` — TypeScript, so `tsc` checks it
against electron-builder's own types and `app/tests/packaging.test.ts` reads what the
build reads. Found building it:

- **`boot.ts` owns everything before `ready`; `index.ts` everything from `ready` on.** The
  SDK loads its runtime the moment it is imported, and the bundle hoists every
  dependency's `require` above the module's own code, so a line in `index.ts` setting
  where the runtime is would have run after the SDK had looked. `app/main/boot.ts` is the
  main process's first code: it turns on the sandbox for every renderer, registers
  `app://`'s privileges — standard and secure, and no more: the page loads its module
  bundle without `supportFetchAPI`, checked in the packaged app — and sets
  `SMARTSPECTRA_CAPI_PATH` in a packaged build, then loads `index.ts` by a dynamic import.
  The two calls Electron needs before `ready` moved there in review of #193: behind that
  import they held only by an accident of the bundle's module format. A packaged build
  with no runtime for its platform says so as the packaging fault it is; a failed start
  says so in a dialog, rather than no window and no word.
- **electron-builder only finds a config named `electron-builder.<ext>`,** and builds with
  its defaults when it finds none — an installer named `kinvue`, natives rebuilt, no fuses
  — saying nothing. `npm run dist` names the file, and the test holds that.
- **koffi ships its native module for eighteen platforms;** only Windows x64's is packed.
- **The first-run screen** (`SetupScreen.tsx`) is shown whenever one of the four camera
  values is off, read from where Windows keeps them, not only on the first run. Every
  button that starts a reading — "Take a reading" and "Try the camera again" alike — asks
  again first (review of #193). Nothing is drawn until Windows has answered, so the
  dashboard is never shown only to be swapped away.
- **"Go to the check-ins" lasts until the app is closed, on purpose** (review of #193). A
  camera Windows keeps from Kinvue stops every reading, and a household that cannot change
  it — the whole-computer switch may need whoever looks after the machine — meets the
  screen again at each start, before the check-ins it can still read. The screen costs one
  press; a remembered "go past it" would hide, at the next start, a camera that still
  cannot work.
- **One link out, from a fixed list** (checklist item 15): `app/main/links.ts` opens
  Windows's camera settings by name, and lint refuses `shell` and `openExternal` anywhere
  else in `app/main/`.

Checked in the packaged app (`app/dist/win-unpacked` since KV-38, against copies of the
real history): the
page at `app://kinvue/index.html` with the origin `app://kinvue`, its bundle loaded under
the CSP, IPC answered, the history listed, the camera read as allowed; the fuses read back
from the binary; and a history the development build had sealed opened, whole. **Not
checked:** running the installer itself, which installs for the account it runs in and
would open the real history there; a camera value turned off, which is a system setting —
both covered only by tests; and **a capture from the packaged app** (review of #193). A
packaged build reads no `.env`, so until the key's PR it has a key only from its
environment, and that takes the owner's own key: the capture is theirs to run. It is where
the runtime's new place is tested — the library beside the archive, found by the override,
with its graph and manifest beside it.

**Built: the key (PR 2).** `app/main/api-key.ts` keeps the household's key in
`userData\api-key.json`, apart from the history and sealed the same way, and the page is
only ever told a `KeyStatus`. As decided:

- **A key typed before the operating system's key is on disk is held in memory**, usable
  by a capture, and sealed by main's own seal loop once the key lands. Checked in the
  packaged app on a first start: the key was `held` with nothing on disk, sealed about
  twenty seconds later, and opened at the next start.
- **A key file that will not open is `locked` or `lost`.** Locked keeps the file and
  refuses a replacement until the next start; lost asks again, and the new key replaces
  it. A sealed file is never written plain again, the history's ratchet (review of #187),
  and writes go one at a time.
- **A packaged build reads only its stored key.** Checked: relaunched with a decoy
  `SMARTSPECTRA_API_KEY` in its environment, it still used the saved key. A development
  build takes the variable when it is set.
- **A refused key is named — where the SDK says so.** The SDK's account codes say Kinvue
  is not set up to take a reading — the key missing or not accepted, or its configuration
  (review of #195: `kConfigurationFailed` is not the key, so the title claims setup).
  Online, the service refusing has its own sentence, `service-refused`, "The reading
  could not be started", the key named first: a network or server code, or code 8 before
  any frame was judged — which is what a wrong key does, measured (above). Code 8 after
  frames were judged stays the camera's. After either, the dashboard's key section says
  the key may be why, until a reading is accepted.
- **Every state is said on the dashboard** (review of #195): none, lost and locked too,
  from records total over `KeyStatus`, so a new status does not compile until it has
  words. While locked there is no field — a save would be refused — and instead **"Forget
  the saved key and enter it again"**, asked twice, the way out of a key store that stays
  locked. On Windows that can be lasting, and the key, unlike a history, is a paste away.
  A status that could not be asked is `unknown`, which claims nothing.
- **Found in review of #195, and fixed:** a write refused kept the old key in use, not the
  new one; the key and the history seal in separate tries (`seal-loop.ts`), so an
  unreadable history no longer keeps a typed key in memory only; a development key from
  the environment passes the same check a typed one does; and Enter saves the field.
- **Where to get one** opens SmartSpectra's registration page, from `links.ts`'s fixed
  list.

Checked by the owner (2026-10-11): a key pasted on the first-run screen of the packaged
app, saved encrypted, then a reading, scored and saved.

### What must hold before real check-ins are stored

Each is owned by a Phase 1 ticket that has to land before the check-in flow (#2) stores
real sessions, because a record written without them cannot be repaired afterwards. All
three hold:

- **Records are never edited in place, and have globally unique ids.** Both hold.
  Sessions are only ever appended, which is the property sync needs, and an id is a UUID
  rather than the local clock, so two devices — or two submits in the same millisecond —
  cannot produce the same one (#25). The same record arriving twice is one record
  (KV-30). Seeded ids repeat across installs, which is acceptable only because seeded
  records never leave the device (#37). When a record is
  removed — by the person, since KV-21 settled on no automatic retention — sync must
  carry that as a tombstone, not as silence, and the tombstone wins over the record
  whichever comes back first through restore or sync (KV-21, #45).
- **Vitals originate in the main process and nowhere else.** This holds: `submit` takes
  the id of a capture main is holding, never the numbers. The rule, and what else that
  held capture is pinned to, is under *Why the API key lives in the main process*. (#25)
- **Every record knows its local time zone.** This holds since #28: each check-in stores
  the zone it was taken in. `capturedAt` is UTC; a caregiver in another zone needs the
  cared-for person's *today*, and a UTC timestamp recorded without its zone can never be
  placed on the right local day afterwards. Records from before #28 have none: they are
  displayed in the reader's zone, and have no local day at all (`localDateOf` answers
  null). A zone this device cannot read — empty, or unknown to its `Intl` — is displayed
  in the reader's zone too, but is not passed off as none (KV-166): the card says, in a
  line of its own, that its date is in the caregiver's zone because the recorded one could
  not be read; the chart marks such a point's date in its hover and its table, and counts
  them in a note. The day shown may be another calendar day. On one device such a zone is
  a store damaged outside the app; once records arrive from another device it can also
  be a real zone newer than this build's time-zone data, so the code calls it unreadable,
  not damaged.

**And a fourth, since KV-175: the history encrypted at rest, where the computer holds a
key.** This holds, with one gap said here rather than left to be found (review of #187).
Plaintext written to disk cannot be repaired afterwards either — its blocks, and every
backup taken of it, stay plain — so the same reasoning applied (review of #186). The
development machine's history was past that already, and is residue. On macOS and Linux
an install a household uses encrypts before its first check-in, since the app seals at
start. On Windows it seals once the key is in `Local State`, seconds after the first
start (measured: by fifteen): a check-in finished inside that gap is written plain, and
the seal that follows writes a new file rather than over the old one, so those plain
blocks are left on the disk, the residue described above. A capture and its questions
take longer than the gap, so it is unlikely; it is not impossible. Where the computer
offers no key store, it holds only as a limit, and the dashboard says so.

### The scope it is built for (KV-35)

Decided 2026-10-31 with the owner. **This is reasoning, not legal advice:** no qualified
advice was taken, because a personal project has no one to take it from. What it does
instead is fix the scope the design is built for, say why that scope is where most
health-data obligations are aimed elsewhere, and name the changes that leave it — each of
which needs qualified advice first. It closes #35 for that scope only.

- **"The household", here, is one family:** the people measured on the check-in computer
  (KV-18) and the relatives who look after them, wherever each of them lives — the
  relatives are elsewhere, which is why remote access exists. It is not one home, and not
  anyone outside the family: a paid carer, an agency, a neighbour who is not family.
- **Kinvue is that household's software, not a service.** The household runs it for
  itself. It is not published — #19's signed release was deferred by the owner on
  2026-10-11 — not offered to anyone outside the household, and nothing is sold or
  charged for.
- **The relay is the household's own.** Remote access (Phase 5) runs through a relay the
  household sets up and runs for itself, on a server it controls — not a Kinvue service
  that others sign up to, and not one run for it by someone else. #33's design does not
  change: the relay still holds only sealed envelopes.
- **Who runs it matters, and here it can cut the wrong way** (review of #213). The threat
  model's T3 and T4 make the relay's operator an adversary, and moving the operator into
  the household narrows them. But T1 and T2 are about the household — a viewer, or someone
  at the device, who is the danger — and the person's main defence against a viewer, the
  access history (KV-31), is taken from the relay precisely because a viewer does not
  control it. Run by a viewer, it is: that viewer can alter what it records about them,
  and T4's limits are enforced by them. So **the relay should not be run by a viewer**
  where that can be avoided, and where it cannot, the access history is no defence
  against the viewer who runs it, and the person should be told so at the device. This is
  a limit of the scope, stated rather than solved.
- **Why this scope, by the regimes #35 named.** Each is a reading of where the rule is
  aimed, not a ruling on it:
  - **EU and UK.** GDPR does not apply to processing by a natural person in the course
    of a purely personal or household activity (Article 2(2)(c); the UK GDPR keeps it). A
    family keeping and sharing its own check-ins among itself is what that exemption is
    aimed at. The exemption is read narrowly, and this design sends special-category data
    over the internet between homes, so the reading is not certain; it is surest with no
    one outside the family involved, which is why the relay is the household's own.
  - **United States.** HIPAA covers healthcare providers, health plans and those who work
    for them; none is involved. The FTC's Health Breach Notification Rule is aimed at
    vendors of personal health records and those around them; a household running
    software for itself offers one to no one. State consumer-health-data laws
    (Washington's My Health My Data Act among them) are written about entities doing
    business with consumers; how any would read a household's own use is not
    established here.
  - **Medical-device rules** attach to placing a product with a medical purpose on a
    market. Kinvue is placed on none. "Not a diagnosis, not an emergency alert" stays the
    product's framing because it is true, not as a defence.
- **Where the relay is hosted** (#35's last question). While the household reading holds,
  it turns on whose activity this is, not on where the server sits, so the location does
  not change it. Because the reading may not hold everywhere, and the law where a server
  sits can still reach whoever hosts it, the relay is best hosted in the household's own
  country, or the same legal area — for a household in the EU, inside it — rather than
  wherever is cheapest.
- **What holds under any reading.** Choices already made that shrink what any regime
  would ask, kept whatever the scope: end-to-end encryption, so the relay can read
  nothing (KV-33); what leaves decided field by field in one place, the pain note per
  viewer (KV-32, KV-37); only the person's own consent, visible and revocable at their
  device (KV-31); a calm daily summary, never a real-time alert (KV-43); no secondary use.
- **The SDK's licence meter (T10) is still a question for the person measured** (review
  of #213). Under KV-19 each household registers its own SmartSpectra key, so the meter
  reports under that household's own account and the vendor terms its registrant
  accepted. That settles who agreed to the terms, not who is told: the registrant is the
  caregiver, and the meter reports on someone else. **Both are told on screen since KV-232**
  (`LicenceMeter.tsx`):
  - **The person measured**, wherever a press opens the camera, while not pressing is still a
    choice: beside *Take a reading*, and above the names at *Who is taking the reading?*,
    where it is the name that opens it. *Take a reading*, the first name, and the button that
    takes a reading again are each described by the note, so a screen reader says it as focus
    reaches the first of them on that screen, and not again with every name (reviews of #373).
    And under *Stop* while the camera runs, since someone else may have pressed. Sized as the
    rest of their path (KV-20), and announced over nothing.
  - **Every time, and not every few weeks** as who has access is (KV-313). A computer with one
    person does not know who is at it, so a note shown now and then could be spent on the
    caregiver, and counted as the person's.
  - **Whoever registers the key**, with the key on the setup screen and on the dashboard, which a
    household set up before this still sees: that the reports go under their account, and show
    when each reading was taken, whether or not it became a check-in. Main's own question before
    a key is kept says the same, where the page cannot change it (KV-296).

  All three take their facts from `app/shared/licence-meter.ts`, and say what KV-65 found and no
  more: when a reading started and ended, how many measurements it took, and that the video
  "is not being uploaded". None says that nothing else goes, that the readings do not, or when
  a report is sent. *Not established:* whether a reading stopped partway is reported. *Left:*
  in a window under about 680 pixels tall the line under *Stop* is reached by scrolling, since
  the picture and the advice come first. And being told is not being asked: a reading cannot
  be taken without the meter.
- **The tripwires.** Each of these leaves the scope above, and needs qualified advice —
  #35 reopened — **before** it happens, not after:
  1. **Publishing Kinvue**, or anyone outside the household installing it: #19's release
     resumed, or **a store listing of the caregiver app** — KV-34's channel, which #179
     owns, since anyone can install from a listing. Builds that go only to the household
     (an installer it is handed, a store's internal testing among its own members) do not
     leave the scope.
  2. **A relay operated by anyone but the household** — a hosted service that runs it on
     the household's behalf, or one relay serving more than one household.
  3. **Consent for someone who cannot give it** — a guardian or power of attorney
     approving viewers. It stays deliberately unsupported (KV-31) until advice says what
     valid consent looks like.
  4. **Pooling outcomes across people** to calibrate the thresholds (#22, #47). It already
     needed its own consent; it needs qualified advice too, before any session is used
     for it.
  5. **Selling, charging for, or advertising** Kinvue in any form.
- **What it changes elsewhere.**
  - **#31:** nothing in the design — proxy consent stays unsupported, now as tripwire 3.
  - **#32:** nothing.
  - **#33:** the relay's operator is the household, with the limit above about a viewer
    running it; the "no Kinvue server" fallback it records stays the fallback.
  - **#34 and #42: the aide with six clients is outside this scope** (review of #213).
    KV-18 and KV-34 name it as the caregiver app's many-people case. A paid carer
    following several families is outside the household and would make one relay serve
    several, so it is tripwires 1 and 2. #42 is built for a household's relatives, who
    may still follow more than one person — a parent each, a grandparent — so its person
    index and switcher stay.
  - **#19 and #179:** a public release of either app is tripwire 1. Signing and the update
    channel are still decided (T9); what is gated is shipping them to anyone outside the
    household.
  - **#39: unblocked once it is rescoped to this.** Its ticket still describes a service
    others sign up to — caregiver accounts, rate limiting and abuse protection — which is
    tripwire 2. Under this scope it is one household's relay: identities for that
    household's devices and viewers, enrolled by pairing (#40), with no open sign-up.
    Abuse protection shrinks to what any server on the internet needs. The ticket is
    rewritten to say so before work on it starts.
  - **#46:** running the relay becomes the household's job — backups, monitoring, and a
    breach plan sized for one operator (`relay/RUNNING.md`, KV-363): a new relay, given
    nothing from the old one, and tell the people whose check-ins were on it. **No key of the
    device's or the phones' has to be changed for it**: the relay never has one. With no forward
    secrecy (KV-33, T5), envelopes copied off it stay readable to whoever later holds a
    viewer's key, so telling the people involved is the remedy, not a formality; removing a
    phone and pairing it again has it delete that key. No regulator notice is assumed under
    this scope; crossing a tripwire is what would add one.

End-to-end encryption is decided (KV-33, above). It does not keep the privacy guarantees
in `README.md` true: any sync ends *no network* and *session data is local*, encrypted or
not, and the other three are unaffected either way. What it adds is a new guarantee —
neither the relay's operator nor anyone who compromises the relay can read a check-in, or
alter one undetected (#36).

When remote access ships, the privacy section of `README.md` is rewritten in the same
change. The docs must never describe a device that sends nothing after it starts sending
something.

### Threat model (KV-36)

Written 2026-10-01, against #32 (what leaves) and #31 (who controls it), and updated for
#33 (how it travels) the same day; T12, T14 and T16 for KV-21 (2026-10-04, reviews of #184
and #185), and T7, T14 and T16 for KV-175 (2026-10-06, review of #186). **Revisited
2026-12-02 (KV-233) against the relay as built** — #216, #218 and #219, and since them
#250, #253 and #256 — which was owed before #39 shipped and came after it, with nothing
yet connecting to the relay: T17 to T21 are what the relay brought, and T1 and T3 gained a
line each. **Revisited again 2026-12-09 (KV-292) against the check-in device's half as
built** — its keys (#281, #289), the relay client (#284), the pairing (#285), the list of
viewers (#287) and the sharing calls that join them (#291) — before #40's screen pairs a
real viewer: T22 is what it brought, T8 is open again, and T2, T3, T13, T14, T17 and T18
gained a line each. **Revisited a third time 2026-12-18 (KV-308) against #40's screen and
#41's outbox as built** — the dialogs main draws (#297), the sharing screen (#299),
removing access (#301) and the outbox, filled and sent (#303, #305) — before sharing
ships: T1's record was not shown then, so the defence it names was not there to see, and
#42 was not to ship until #40 offered it to the person (KV-313); T8's dialog is done, and T8 is narrowed, not closed; and
T3, T4, T5, T7, T8, T11, T12, T13, T14, T17, T18, T21 and T22 gained a line each. No row
was added: what sending brought falls under rows already here. T1's record has been shown
since, and the page's asking limited (KV-311), and it is offered to them unprompted
(KV-313). **Revisit it next once
#42's caregiver client is built, before it ships**, and again whenever #32, #31 or #33
changes. A mitigation counts only when a ticket owns it.

**What is protected, from being read:** the readings, the answers and the pain note. **The
routine itself:** a history of check-in times says that an older person lives somewhere,
probably alone, and is at home at a predictable hour — so timestamps are as sensitive as
the vitals. The relationships: who looks after whom. And who looks, and how often — the
access history #31 shows the person is itself the most revealing record in the system.

**And from being changed** (review of #176). A caregiver acts on what a card says: one
altered from "normal" to "different", or a fortnight with its flagged day removed, sends
someone two hundred miles for nothing or keeps them home when it mattered. A viewer's device
composes each card from its own record and never rescores it (KV-32), so it has no history
to check a card against. Integrity is protected as deliberately as confidentiality.

| # | Threat | From whom | Mitigation | Owner | Status |
|---|---|---|---|---|---|
| T1 | A viewer uses legitimate access to watch or control the person | **A remote viewer who is the danger** | What #31 keeps as defence: the person sees who looks and how often, from a record the viewer cannot alter (what the relay delivered, not the viewer's own report); removal is immediate and silent; viewers cannot see each other. Coerced consent cannot be detected — a limit. Presence at the device is **not** a defence here: see T2. **Two limits on that record, from the relay as built:** a fetch captured in the five minutes before the relay restarts can be replayed once after it (`relay/server.ts`: nonces are held in memory). What was already handed over is kept in the file (KV-224), so the replay records nothing unless envelopes arrived in between; when they did, it records a fetch at a time the viewer did not fetch, and the viewer's own fetch of those envelopes later may go unrecorded, so one look in the history can be at the wrong time and #40 shows the history as close, not exact; and a relay run by a viewer lets that viewer alter what it records about them (KV-35's scope, above), so where one does, the person is told at the device that the history is no defence against that viewer. **Shown since KV-311**, under each viewer in *Who has access*: when their phone last fetched something, and each time in the 30 days, read from the relay's record (`GET /v1/deliveries`) and checked, with both limits said beside it, and "not known" where the relay did not say. It says *fetched*, not *looked*: the relay cannot see the app being opened (KV-224). **The dashboard's "collected" is no part of this** (KV-304): it is the viewer's own acknowledgement, which a viewer who is the danger can withhold while fetching everything, and look absent or lost while reading every check-in. **Offered unprompted since KV-313**, as #31 asks: after a check-in, every four weeks, the person is shown who can see their check-ins, when each phone last fetched them, and a way to remove each, which #42 waited for (KV-308, review of #312). **Its limit:** the app cannot tell who closes it, so one closed by someone else at the computer counts as shown (T2): what is sure is that it was drawn for them after a check-in, not that they read it; the sharing section says when it last was. **Removal stays immediate** whatever the page has asked for: it runs behind only the call already running, on a limit of its own (KV-311). | #31, #40, #42, #45 | Done on the device: the record shown, with its two limits (KV-311), and offered unprompted (KV-313); **limited by T2**, until that is closed: whoever is at the computer can close it unread |
| T2 | Someone at the check-in device acts with its authority: approves their own phone, revokes the viewer who might notice, and — removal being silent — leaves that viewer told only that sharing ended | **A household member who is the danger**, at a shared computer | Approval and revocation need only presence at the device, so until there is a lock on the sharing screen, separate from the check-in itself, the model assumes the device is the person's (#31's first limit). The recovery card's mass revocation needs no presence at all, which is why its use is delayed and announced (T14): built at the relay and the phone (KV-332), and said at the top of the dashboard, where it can be cancelled (KV-340); the phone's words to come. **Built so far (KV-290):** sharing is not offered on a computer more than one person takes readings on — the shared computer this row is about — so where it is offered, one person takes readings there, and anyone else who uses it still has its authority. A person cannot be removed while anyone can see their check-ins, so removing them cannot leave shares nobody's screen can end. **Since KV-300**, removing a viewer is confirmed in a dialog main draws, so code in the page cannot end a share on its own; anyone at the computer still can, and removing is not withheld where more than one person takes readings, because the viewer who is the danger (T1) must be removable (review of #301). | #40, #290, #300 | **Gap → #40**; withheld where more than one person takes readings (KV-290) |
| T3 | The relay's contents read in a breach, or by its operator | Outside attacker; the operator | End-to-end encryption: each envelope sealed per viewer, so the relay holds nothing it can read; the pairing code derived from all four public keys, so a key substituted at pairing is caught — without it the seal protects nothing (KV-33) — and from two random values committed before they are revealed, so a relay in the middle gets one guess in a million at it per pairing the household opens (KV-276). A miss need not show: the relay learns it from the viewer's reveal first and can stall the pairing instead, so the device's pairing closes a stall, or a reveal that does not match its commitment, by itself (KV-283); codes that differ it closes when the person says so, and #40's screen says each (review of #279), in the words main's pairing gives (KV-298). The same comparison catches a stranger who joined the pairing first, and only if it is made against the screen of the viewer who was meant to join (T18). Retention limits and operator access are policy, not controls, against this actor. No forward secrecy: envelopes archived now are readable by whoever later takes a viewer's key (T5). Encrypted, restore-tested backups; logs with no health data. | #33, #39, #40, #46, #283, #298 | Decided; the relay built (#39), the device's pairing (KV-283) and its screen (KV-298); #46 to operate |
| T4 | The relay infers behaviour from metadata it must hold even under end-to-end encryption: when check-ins arrive, who shares with whom, and **when each viewer fetched** — the access history #31 takes from it | The operator; whoever breaches it | Ciphertext kept until fetched, at most 14 days; delivery records for #31's 30-day access window only, then deleted; no analytics (KV-33). **These limits are enforced by the relay, which is this row's adversary**: an operator who kept more is undetectable from either device. Arrival timing and the pairing graph remain visible — a limit, and from the timing a deletion may be inferred, though not from its size (KV-325); sending on a schedule rather than at capture time is noted, not required. **Since KV-304 the check-in device asks the relay on its own, not only when a check-in is saved:** every 5 minutes while anything waits uncollected, after 30 seconds and then up to every 15 minutes while the relay does not answer, which since KV-361 is with nothing waiting too, every hour while the relay says that something is wrong there, or once a day where that is only its backups (KV-361), and, asked by the page, each time the sharing screen reads where sharing stands (`sharing:status`, one `GET /v1/deliveries` a call) or, asked again, when each phone fetched (`sharing:fetched`, KV-311), and every 3 seconds while it has a pairing open (`sharing:pollPairing`, at the rate the screen sets). So the relay also learns when the check-in computer is on and online — a limit, with arrival timing. Each check-in is still posted as soon as it is saved. **How often the page asks is limited in main** (KV-311, review of #309): ten requests at once and then one a second, whatever code in the page (T8) does, for each of a pairing, removals and the rest, with the outbox on a limit of its own. So such code can still tell the relay the computer is on for as long as the app is open, which it learns from the rest too, but cannot load it without end. | #33, #39, #40, #304 | Decided as policy, enforced by the relay (#39); a limit against the operator, and the device's asking with it (KV-308); the page's asking limited in main (KV-311) |
| T5 | A caregiver's phone is lost or stolen with shared check-ins on it | Whoever finds it | The client opens only after the phone's own authentication — an app lock, its own plugin — and its keys are held in the phone's Keystore (KV-34); the person can revoke that viewer from the check-in device (#45; the device's half built in KV-300). A device offline after revocation keeps its copy until it connects — a limit. With no forward secrecy (KV-33), the phone's key also opens any envelopes an attacker archived from the relay. **Until it is removed, a lost phone is still sent every check-in** (KV-304): what waits for it is kept here, sealed, and posted until its mailbox at the relay is full, and whoever can open the app on it fetches all of it. The dashboard's line under the latest check-in says when a phone has not collected it, and when its mailbox is full — but "collected" is the phone's own acknowledgement, so it tells a lost phone from a phone still reading only if that phone is honest (T1). When each phone last fetched, from the relay's record, is shown under *Who has access* (KV-311): a phone nobody opens stops there, and one somebody else opens goes on, which the person can only tell by asking whose it is. **On the phone** (KV-315), being told it was removed deletes its check-ins and its keys, the mark first. **On Android the lock and the key storage are written, and have not run on a phone** (KV-327): the app locks when it starts, when the screen goes dark, after a minute in another app, or as Back leaves it, nothing kept is read while it is locked, and it does not open on a phone with no screen lock. It opens on a strong fingerprint or face, or the PIN, and shows in no screenshot. Whoever knows the phone's PIN opens it, and the key is not tied to the unlock, so code running as the app is not held by it — limits. | #34, #40, #42, #45, #179, #315, #327, #337 | Decided; the deletion on the phone built (KV-315); the app lock and its key storage written for Android and not yet seen on a phone (KV-327), the iPhone put off (KV-337); two limits stand; a lost phone sent to until removed, its last fetch shown (KV-311) |
| T6 | The daily summary leaks on a lock screen, or through the push provider | Bystanders; Google's push service | **There is no push (KV-43)**, so no provider: the phone reminds its owner by its own alarm, every day at a time they chose, whether or not there is a check-in. What it shows is one fixed text with no name, count or verdict, the same every day, held whole by a test; what there is to see is fetched and composed once the app is opened and unlocked (T5). **Not covered:** that this phone has Kinvue on it, which the notification shows as the app's icon does. | #33, #43 | Done for Android (KV-43), run on an emulator and not yet on a phone |
| T7 | Data on the check-in device itself: `sessions.json` is plain JSON, readable by anyone with that operating-system account, its backups (File History, Time Machine, a sync client), or malware running as it | Others on the computer; malware; a backup service | **Decided (KV-175):** the whole history encrypted with the operating system's key (`safeStorage`), so a copy, a backup or a sync copy read under another account or machine, and the residue a deletion leaves, are ciphertext; where the operating system holds no key (Linux `basic_text`) it stays plain and the dashboard says so. **Built** (KV-175), checked by the mark on a trial seal on Linux (KV-378), so `basic_text` is never called encrypted. **Not covered:** anyone signed in as the same user, malware running as them, and a same-account rollback of the file from a backup, which still brings deleted check-ins back; a separate account for the person is the boundary (README). **Beside the history, sharing keeps six files:** the device's keys (KV-280, KV-288), the list of viewers (KV-286), the relay's address (`relay.json`, KV-290) and, since KV-302, each viewer's waiting check-ins (`outbox.json`), each sealed the same way and kept rather than replaced when it will not open; and, sealed the same way but replaced when it will not open, when each person was last shown who has access (`access-shown.json`, KV-313); and, plain, since when the relay has not answered and when it was last asked (`relay-silent.json`, KV-361): two times, that name nobody, kept only while it does not answer. Sharing is not offered where the operating system holds no key (T13), so none of them is filled there. What waits is not the history itself but `toShared`'s output for each viewer — what may leave, with the pain note only where it was granted (T11) — sealed to that viewer as well, kept until their phone has it (T12). | #175, #280, #286, #290, #302, #313, #361 | Done (KV-175), where the operating system holds a key. Anyone on the same login, malware, a same-account rollback, and a computer with no key store, remain limits |
| T8 | The renderer is compromised (a bug, a malicious dependency) and reaches the camera, the key's use or the history, **and since KV-290 sharing** | Malicious code in the page | Sandbox, one page, IPC answered only for it, every handler through one checked wrapper, enforced by lint (KV-29). Its CSP (`default-src 'self'`) stops the page fetching, posting, or loading scripts, images or styles from elsewhere. **What it does not govern was measured from the built app's page (KV-294, `app/scripts/page-network.ts`):** WebRTC reached a STUN server and a peer at a remote ICE candidate over UDP, and a TURN server over TCP and over TLS and a peer at a remote ICE candidate over TCP; `<link rel="dns-prefetch">` sent the name it carried to the network's DNS. Preconnect, prefetch, preload, `<a ping>`, speculation rules, a form, an iframe, `EventSource`, a WebSocket, a beacon, a navigation and a spellchecked field did not, stopped by the CSP or the navigation guards, or fetching nothing. Each that got out is closed in the main process, and measured closed: Chromium resolves no name in this app, which closes DNS prefetch and every WebRTC route over TCP, since it resolves an address too; and WebRTC sends UDP only through a proxy, of which there is none. The probe is run on every Electron bump, because these are Chromium's behaviour. **Not covered:** a route nobody has found yet, and a proxy set for the whole system, under which this was not measured. **Sharing lets the page have check-ins sent where it chooses (KV-290).** The sharing calls let it name a relay, enrol with it, open a pairing and approve the viewer that joins, and nothing tells them from the person's own clicks. Where nobody has access yet, code in the page could point the device at a relay of its own, pair its own phone, and have every check-in from then on sealed to it, with no screen at the device saying so. Where someone has, it can open a pairing at the household's own relay: the page is shown the pairing's id, and getting it out now takes a route the measurement did not find (KV-294); with one, its own phone joins, and approving it keeps a second viewer. **And the household's SmartSpectra key** (`setup:setApiKey`, KV-19) decides whose vendor account the licence meter reports each reading's times to (T10), so the page can send the routine somewhere it chose without sharing at all. What still stands: the page holds no key (the device's keys are kept in the main process, KV-280, and only words and states cross to the page, KV-290), and the relay cannot change once anyone has access or while a pairing is open (KV-290), so a household already sharing is not moved from under its viewers. **What closes it, both:** (1) the steps that send somewhere the person did not see — keeping a relay, approving a viewer, keeping a new SmartSpectra key — each confirmed in a dialog the main process draws, which the page cannot answer, showing everything that will be kept from main's own copy rather than the page's request: for an approval, whose check-ins, the viewer's name, whether the pain note is shared (T11) and the code — **done (KV-296)**, refusing by default, asked before anything is kept, and held from the source for each of the three; (2) no way out for the page beyond what its CSP already stops, so a dialog missed, or a later call that skips one, does not reopen this — done for every route measured (KV-294). **Not covered:** a person who agrees without reading (the code an approval shows is what catches a phone that is not theirs), and a page that opens dialogs the person keeps refusing. Removing a viewer, and taking one off the list without the relay, are confirmed the same way (KV-300). **So are making, replacing and cancelling the recovery card (KV-340), whose code the page never has:** main shows it in a window of its own that runs no script and has no way to the app, and the page is told only how it went. **It is typed into such a window too** (KV-342), which the page can open, and can neither read nor press; clearing the list of who had access, once a card has ended sharing, is confirmed in main's dialog. **Not covered either** (KV-313): the page draws the list the person is shown every four weeks, so code in the page could leave it out, or say it was closed once a check-in has been taken; main takes that at no other time, so it puts nothing off by saying it early or again (review of #314). **Sending is main's alone** (KV-304): the page never holds the relay client, the outbox or a seal, and is told of a check-in only whether each viewer has it (`sharing:delivery`). The page can still have the device ask the relay — the screen's status reads, fetch times and pairing polls are its to call — but main limits how often, and how many calls may wait, and runs a removal ahead of them (T4, KV-311). | #29, #40, #280, #290, #294, #296, #300, #304, #313, #340, #342 | Done for the camera, the key's use and the history (KV-29); the dialog done (KV-296), removing too (KV-300); the page's ways out past its CSP closed, as measured (KV-294) |
| T9 | A malicious release reaches installs through the update channel or a dependency | Supply-chain attacker | **Today:** Electron and the SDK pinned exactly, each bump alone and launched before merge (KV-131, KV-145); packages with a known security problem looked for each week (KV-375). **Decided (KV-19):** installers signed with Microsoft's Artifact Signing from a release workflow whose credentials never reach a developer's machine, and updates installed only when signed by the publisher the running app was built to trust — a name the release build refuses to leave empty, since without it the updater checks nothing; a build that is not signed never updates itself, by a build-time flag only the signing workflow sets. **Not yet:** building that (#19), deferred by the owner on 2026-10-11, and since KV-35 a public release is a tripwire. **No dependency runs a script when it is installed** (KV-147), here or in CI, and a test fails on one with a script that nobody has read; what the build itself runs is trusted. **The caregiver's app** (KV-367) is signed by a key its owner alone holds, whose password reaches none of our code; a release is built from `main` alone and refused if any key but the one `main` names signed it, the first included; its packages run no scripts of their own; Android holds every update to that key, and nothing holds the first install, which the owner hands over; whoever got the key and its password could make an update that phones would take, and it cannot be called back. **Its Android shell** (KV-327) has one plugin of ours and none of anybody else's added; Capacitor is pinned exactly, each bump its own PR; and a test fails on a page loaded from an address, a live-update package, a dependency or a permission nobody decided on. What Gradle fetches is pinned by version and not by checksum, Gradle itself excepted. | #19, #147, #179, #327, #367 | Partly done; decided on #19, deferred; open on #179 |
| T10 | **The SDK's own traffic reveals the routine:** the licence meter carries each session's times and per-metric datapoint counts to the vendor, today, whatever Kinvue builds | The SDK vendor; whoever breaches it | Not mitigable in the app: a capture cannot run without it (KV-65). Established from the runtime's own schema, not by decrypting the traffic; *when* each report is sent is only partly known, but a report carrying the session's times says when the check-in happened whenever it arrives. `README.md` says so. Under KV-19 each household registers its own key, so the meter arrives under that household's registration rather than pooled under a developer's: the vendor can tie the routine to a named account (review of #192). Under KV-35's scope the vendor's terms are the household's own, accepted by whoever registered; the person measured is someone else, and is told what the meter reports by each button that opens the camera and while it runs, as whoever registers is with the key and as it is kept (KV-232). | #19, #35, #232 | **Accepted. Told on screen, before each reading, to the person measured, and to whoever registers (KV-232)** |
| T11 | The pain note, the most personal field, reaches people the person did not mean it for | Any viewer | Off by default; turned on per viewer by the person; the note field says who will read it as they type (KV-32, built in KV-355), and the approval that notes already written in their history are shared too. The grant is kept with each viewer on the device, sealed, and read by `toShared` from there (KV-286). What is sent is `toShared`'s output and nothing else, made for each viewer from the grant kept with them, when the check-in is given to their stream (`shareSince`, `sharingWith`, KV-302). | #31, #37, #40, #286, #302 | Decided; the grant's keeping built (KV-286), what is sent read from it (KV-302), and the note field's line (KV-355) |
| T12 | Data the person deleted, or withdrew, survives elsewhere | Any copy holder | Deletion travels as a tombstone; a revoked viewer's app deletes its copy on next contact, and one that never reconnects keeps it — a limit; partial deletion is tested as a flow because it looks like success. **A check-in deleted here is deleted on the phones** (KV-325): one never offered to the relay is taken out of what waits, so the phone never learns of it; one offered is followed by a signed deletion, and the phone removes it in the write that keeps the deletion, before it acknowledges. The relay cannot tell a deletion by its size, since every message is padded alike; by its timing it may (T4). The person sees which phones have said they did. A phone that never collects keeps its copy, as does one made not to delete — a limit. **What an offered one leaves here:** its place, its link and its sealed bytes in `outbox.json`, which only that phone can open; its text goes as its deletion is added. Check-ins set aside by starting a new history (KV-98) were not deleted, so no phone is told, and the text of any still waiting stays in `outbox.json` until acknowledged. That copy is T7's: sealed under the operating system's key, and brought back with the rest by a same-account rollback. | #21, #45, #175, #179, #304, #315, #317, #325, #337, #364 | Decided (KV-21: a tombstone wins over a copy coming back through restore or sync); #21 built, and its deletions reach the phones (KV-325); revocation built at the device and the relay (KV-300) and on the phone (KV-315), which deletes when the check-in device, or its recovery card (KV-332), signed that sharing ended, unless the phone has been told that card is void (KV-336), and never on the relay's word (KV-317). A relay that withholds that signature leaves a removed phone with what it already had — a limit, as a phone that never reconnects is; it gets nothing new. Where the relay is gone, or no longer knows the phone, the caregiver may delete it after a week (KV-364). A copy of the phone's files in a cloud backup is sealed under a key the ending deletes (KV-315), which rests on the shell keeping that key out of the backup — on Android nothing of the app's is in one (KV-327); the iPhone is put off (KV-337) — and until sharing ends an old copy of the file can still hold a check-in deleted since. A rollback of the store file restores records and tombstones together — T7's limit |
| T13 | **A delivered card is altered, fabricated, replayed or dropped**, so a viewer reads a day that did not happen, or misses one that did | The relay; a network attacker; whoever breaches the relay | A per-viewer envelope — viewer id, stream number, previous envelope's hash, record — signed by the check-in device (Ed25519) and verified on the viewer's device before it is shown, so drops, renumbering, replays and reordering show, and a gap is shown as one (with #44); the pairing code derived from all four public keys; the daily summary composed from verified records only (KV-33). **Rests on the check-in device's signing key**, which is protected only as T7's data is: malware running as the person can sign forgeries. **Kept (KV-231):** in the main process, encrypted with `safeStorage`, never in an export; sharing is not offered where the operating system holds no key. **Read only from a seal made under the operating system's own key** (KV-288): a keys file sealed under a fixed key, as Linux's `basic_text` seals, could have been written by anyone who can write to the folder, so it is refused rather than signed with. The pairing commits before it reveals (KV-276), so its six-digit code leaves a relay in the middle one guess in a million per pairing; each further guess costs a pairing the household opens. A miss shows as two codes that differ, or as a pairing that stalls once the viewer could show its code. The device's pairing closes a stall, or a reveal that does not match its commitment, by itself (KV-283); codes that differ it closes when the person says so, since only the person compares them (T18). #40's screen says each (review of #279), in the words main's pairing gives (KV-298). **The chain is now made** (KV-302, KV-304): each viewer's stream numbered and linked from `FIRST_LINK`, and nothing once handed to the relay changed again, so a phone that fetched an envelope without acknowledging it is never sent a different one at that number. One waiting 13 days is sealed again so the relay does not drop it: the signed text — viewer, number, link and record — is byte for byte the same, and Ed25519 signs deterministically, so the signature is too; only the sealed bytes around them are new. So **#42 must take a second delivery at a number it already holds, whose signed text and signature are byte-identical to the one it holds, as the same envelope**, and anything else at that number as tampering. It compares bytes, never parsed fields, which could call a reordered field the same or a true reseal different (review of #309). **The phone does** (KV-315): it keeps the signed text and signature themselves, and checks each envelope — opened, signed, its own key and number, linked — before keeping it and before acknowledging it. It stops at the first that fails, naming what failed, and what it holds is checked again each time it is read. The relay can always withhold — a limit. It cannot say falsely that sharing ended either (KV-317): the check-in device signs that, or a recovery card it signed for, whose 72 hours the phone counts too (KV-332) and which the phone refuses once told, signed, that it is void (KV-336), and without its signature the phone keeps what it holds and says it could not check. It cannot make the phone show, or delete, anything the device did not sign for. | #33, #39, #40, #42, #43, #175, #231, #276, #280, #288, #302, #304, #315, #317, #318 | Decided; the device's key built (KV-280, KV-288), the chain it signs (KV-302, KV-304), and the phone's checks (KV-315); rests on #175; the screens say what failed (KV-318); a false ending deletes nothing (KV-317) |
| T14 | **The check-in device is lost, broken, wiped or replaced**, and with it every share's authority: nothing can be revoked, and the person cannot see who still holds their check-ins | Accident; theft | A printed recovery card that can see who has access and end every share, never approve anyone new; using it is delayed 72 hours and announced to every viewer, and can be cancelled from the check-in device if it still exists, so a card misused to cut the person off alerts every caregiver instead of silencing them (KV-33). A replacement device starts fresh, each viewer approved again at it. **When the operating system's key is gone and the device is not** (KV-292), it is worse than a lost device, which a replacement starts fresh from. The device's keys are sealed with that key (KV-280) and read only under it (KV-288), so after a password reset that loses it — the case KV-175's history already says can leave a file readable nowhere — or on a profile copied to another computer, the keys file will not open. Then: no share can be ended from that device; nothing can sign, so its check-ins stop reaching viewers, who see a gap (#44); the recovery card is the way to end the shares. **It can start fresh there (KV-357):** sharing says the keys are gone and, once the person confirms, sets them aside with the list of viewers, the relay's address and the outbox, which are otherwise kept and never replaced (KV-280, KV-286, KV-290, KV-302). That ends no share, and the screen says so and names the card first. The relay still has a check-in device enrolled, under a key nobody holds, so new keys enrol there only after the card's 72 hours, or once whoever runs it starts it with a new file (T17), which leaves the phones from before never told. **The card does not need the device on the day** (KV-332): the device signed for it when it was made, so a phone checks the card's ending through that, and after its 72 hours the relay takes a new check-in device. Whoever has the card and the relay both could skip the wait — a limit; a card replaced or cancelled is refused by every phone told so (KV-336); and **a thief who can open the device can cancel the card and replace it**, so the card answers a device lost, broken or locked, not one open to whoever took it: there, stopping the relay is what is left (review of #333) — a limit. **A card is made and printed at the device (KV-340), and used from any computer Kinvue is on (KV-342)**, which says how many phones have access and not whose, since the relay knows no names. **Every caregiver's phone then says when sharing ends, and who can call it off** (KV-344), once it is opened, and says when that is called off. One never made helps nobody: the dashboard says when there is none, and does not insist. **The history is recovered only if it was exported:** a restored export brings back the history and its baseline as of that export (KV-21); without one it goes with the device — a backup of the encrypted file cannot be read under another account or on another machine (KV-175) — and the baseline restarts from zero. | #33, #40, #45, #21, #302, #332, #340, #342, #344, #357 | Done for ending the shares: the card (KV-332), made, printed and cancelled at the device (KV-340), used from any computer (KV-342), and announced on the phones (KV-344); **Gap → #45** for saying whose the phones are; history loss a limit, unless exported (KV-21); done for the operating system's key lost (KV-357), but for macOS, where it cannot be told from a locked key store, and for a list or an address damaged on its own: **Gap → #40** |
| T15 | **The SmartSpectra API key at rest.** In development it is plain text in `.env`, beside `sessions.json`; an installed copy keeps the household's own key in `userData`, beside the history (KV-19). A stolen key means vendor account abuse and billing, and reaches the metered record of when check-ins happen (T10) | The same actors as T7 | **Built (KV-19):** a packaged install never carries a key, and ignores `SMARTSPECTRA_API_KEY` in its environment; the household's own is asked for on first run and held encrypted with the operating system's key, as the history is (KV-175), and kept unencrypted, said so, where there is no key store. | #19, #175 | Done (KV-19): the household's key, sealed; the vendor can tie the meter to it (T10) |
| T16 | **An exported history, read where it was put.** A complete, identified physiological history in plain JSON, copied by the person to a USB stick, a synced folder or an email (KV-21) — outside `userData`, so outside even T7's account boundary | Whoever finds or receives the file; the services it passes through | The screen that makes an export says it is the whole history, unprotected, and that it should be kept as carefully as the device. Restoring never deletes, so a file altered on its way can add check-ins, which are checked, but cannot remove any (review of #185). **Decided (KV-175):** an optional passphrase (scrypt, then AES-256-GCM), the container keeping its `kind` with its `version` raised, so a build that knows no protection says the file is newer. **Built** (KV-175): exporting asks first; a plain export's screen still says it is unprotected. | #21, #175 | Done (KV-175): an optional passphrase. A plain export remains a limit, said on its screen |
| T17 | **The enrolment token, read inside its 15 minutes, makes its reader the check-in device** | Whoever can read `<data>.token` or the relay's terminal: another account on the server, someone watching the screen | One token at a time, redeemed once, for 15 minutes, with only its hash in the relay's file; written to a file of the relay's own user (`0o600`, KV-226) and shown only to a person at a terminal, never logged (#219). Reading it otherwise takes the relay's own user, who has the relay's file anyway — the operator's shell, as the protocol says. **On Windows a file mode says nothing**, so there the token is as private as its folder. A token used first by someone else is not silent, but it is not named either: the token is gone once redeemed, so the real device's enrolment is then refused (401, "not a token here") — the refusal a mistyped or expired token gets — and counted as a failed attempt (T19); and the relay, started again for a new token, says a check-in device is enrolled rather than giving one. Nothing has been shared before the real device enrols, so stopping the relay, removing its data file (a file emptied is refused as not JSON) and starting it again undoes it. #40's screen has to say exactly that — the token was refused, someone else may have used it, and how to tell — not report a failure to connect. The words are `relay-client.ts`'s (KV-282), said only once the relay has also said it does not know this device, so a device whose own answer was lost is not told a stranger may have its relay; the relay answers that device's own keys again, uncounted, before it looks at the token (review of #284). | #39, #40, #46, #282, #290, #298 | Built (#39); the refusal's wording built (KV-282), returned by the sharing calls (KV-290) and shown on #40's screen (KV-298); Windows a limit |
| T18 | **A pairing joined by someone else first**, so a stranger's phone becomes a viewer | Anyone who learns the pairing's id inside its 10 minutes — overheard, or read off a screen | The id is 50 random bits and a pairing takes one viewer, so it cannot be guessed in time (and failures count, T19); learning it is another matter. Whoever joins first is handed the device's keys and shows a code, and the viewer who was meant to join is refused (409, "someone joined it already"), which is not counted against their address (T19, #269): only someone who already holds the id can reach it, so it counts no guessing, and the one it would lock out is that viewer, trying again. A viewer who joined and lost the answer is answered again when they ask with the same keys, so the refusal only ever means someone else joined (review of #270). An id that ended — closed, replaced by a new pairing, confirmed or expired — is answered 404 "that pairing has closed" for 10 minutes after, and not counted (review of #279): the viewer polls its join until the device's value is there (KV-276), so a pairing the household abandons would otherwise cost that viewer's address a strike every time, and behind a proxy without `KINVUE_RELAY_TRUSTED_PROXY` ten abandoned pairings would close pairing to everyone (T19). The relay remembers only the id, which a guesser cannot know without having seen it, and no keys. After the 10 minutes the id is "no such pairing", counted as a guess is. What catches it is the confirmation at the device: the person confirms only when its code matches the one on the intended viewer's screen, read aloud or side by side (KV-33, T3). So #40's confirmation has to be that comparison, not a button beside a code, and the caregiver app has to say that a join refused that way means "do not confirm", and never retry a 404 by itself. The reveal (KV-276) is open to a key nobody enrolled, as the join is, but only the key that joined is taken there; an unknown pairing at it is counted as a guess, and nothing else is, since only the viewer holding the id reaches the rest. The commitment does not stop a stranger who joined first — they commit and reveal like anyone — so the defence is still the two screens. **On the device** (KV-290), a viewer is kept only once the person approves while a code is shown, and the keys kept are the ones that code was derived from, so what the person compares is what is kept. **The device's half of the comparison is built** (KV-296): main's dialog shows the code from its own pairing and asks for yes only if the phone shows exactly it, with "The codes differ" a button of its own, and anything but yes closes the pairing. **The caregiver's half is built beneath its screen** (KV-315): the phone keeps a share only once its caregiver has said the codes match as well as the person, a join refused because someone else joined closes with words that say not to approve it, and a 404 is never asked again by itself. The screen that offers the comparison is #42's. | #40, #42, #269, #276, #283, #290, #296, #315 | The relay's half built (#39, #269), the device's keeping (KV-283), the viewer kept only from the code compared (KV-290), and the device's comparison (KV-296); and the phone's refusal and both answers it needs (KV-315); **Gap → #42**: the caregiver app's screen; the defence is the two screens |
| T19 | **The open routes' lockout, used to keep the household out** | Anyone who can reach the relay | 10 failed attempts from one address inside 10 minutes close enrolment and pairing to that address until the window passes (#218). Fail-closed on purpose — refusing someone in is safe — and check-ins are never affected: bad signatures are counted only at the open routes (`relay/server.ts`). Behind a reverse proxy every connection comes from the proxy, so unless the relay is told the proxy's address, a stranger's failures close them all to everyone, and can be repeated; a limit at the proxy changes nothing. Told it (`KINVUE_RELAY_TRUSTED_PROXY`, #268), the relay counts a request from that address by the last address in its `X-Forwarded-For`, and reads that header from no other connection. That address is the stranger's real one only if the proxy writes it. A proxy that passes the client's own header through unchanged — nginx's default, without `proxy_set_header X-Forwarded-For $remote_addr;` — lets a stranger pick the address they are counted as: never locked out, and able to name the household's to lock it out instead. That fails open, and the relay cannot tell; the PROXY protocol, which would refuse a connection that brings no address rather than read one the client wrote, is not built. On loopback, the proxy's address is every account on the server (T17's adversary), and any of them can connect directly and forward what it likes. A proxy that forwards no address the relay can read is counted as itself, shared, and the relay says so once. An IPv6 address is counted by its /64, and past 10000 addresses the rest are counted as one, so a stranger with many addresses neither escapes the limit nor grows the relay's memory without end; their tries stay far too few to guess the pairing id's 50 bits (T18) or the token's 128. What is left is #46's: setting it, having the proxy write the header, and, where other accounts share the server, a socket only the proxy can open. | #39, #46, #268 | Built (#39, #268), fail-closed; per address behind a proxy once #46 sets it, and open if the proxy passes the client's header through |
| T20 | **The relay's file read on the server, or from a backup of it**, and its log | Other accounts on the server; its host; whoever holds a backup or the log | The file holds no private key and nothing the relay can open: public keys, sealed envelopes, token hashes. What it does hold is T4's metadata — when each envelope arrived, who is paired with the device, when each viewer fetched and when each was ended — and T4 is about the operator, not these. Retention bounds the arrivals and the fetches: at most 14 days of arrivals and 30 of fetches. It bounds nothing else: a viewer's keys and when they were enrolled stay for as long as they are one, and an ended viewer's key and when they were ended stay for the relay's lifetime, with the device's signature that they were (KV-317), or a recovery card's and when it was used, and the key of each device whose shares one ended (KV-332), and the keys of cards replaced or cancelled, with the device's signature for each (KV-336), so that a viewer coming back after any gap is told (KV-31) — so the file, and any backup of it, says who was ever cut off, and when. The file, its lock and the token are the relay's own user's (`0o600`, KV-226; POSIX only). A backup is a copy outside that mode, so it is encrypted, and what the server keeps can make one and not open it (KV-359). The relay's own are kept 7 days past what retention drops, or as the newest three where backups had stopped; copies elsewhere are for whoever made them to delete. The log carries no key, body or address, but each line is a request, and whatever keeps the log stamps it, so it shows when check-ins arrived as the file does, for as long as the log is kept: 14 days at most, by the guide to running it, which the relay cannot see to itself (`relay/RUNNING.md`, KV-363). A proxy's own log holds more, callers' addresses and some keys in paths, and the guide has it turned off. | #39, #46, #359, #363 | Built (#39) on POSIX, and its backups (KV-359); the log's retention is written, and up to whoever runs it; Windows a limit |
| T21 | **The relay's file restored from a backup taken before a change**, so the relay serves a past it has forgotten | Whoever restores it, by mistake or not | A viewer ended since the backup is enrolled again rather than ended: they are not told sharing ended, so their app keeps its copy (T12); the envelopes that waited for them at the backup, which ending them erased, can be fetched; and their fetch times, erased with them, return (T4). Nothing new reaches them, because the device no longer seals to them. A recovery card replaced or cancelled since is good again at the relay, its 72 hours running if it was in use, and its replacement unknown (KV-332); a phone already told it is void still refuses it (KV-336). A viewer paired since is unknown, and the device's envelopes for them are refused (422, "not a viewer here"). A post is taken whole or not at all, and that refusal does not say which viewer, so a post carrying that viewer's envelopes beside others' delivers nothing to anyone. **The check-in device reconciles** (KV-351), from the deliveries it already reads, which list every enrolled viewer: one it removed that the relay still lists is ended again, by the key it remembers, so what waited for them goes and their phone is told; one it approved that the relay does not know is put back, without pairing again; and one the relay says has less than before is put forward. A card it made void is taken away again, and the one made last given back (KV-352). Until it next asks, at a check-in or the app's start, the past is served as above. Its outbox posts each viewer's envelopes apart, so a viewer the relay no longer knows stops only their own, and reports that viewer rather than retrying forever (#41); the relay's own command restores only what it knows to be the newest backup it finds, unless told otherwise, and stops to ask where a recovery card was in use in it (KV-359). | #41, #45, #46, #359 | Viewers are reconciled (KV-351), and the recovery card (KV-352), and the Sharing screen says what happened, pointed to on the dashboard. The procedure is built (KV-359). A file copied back by hand goes round it: from while a card since called off was in use, restored after its 72 hours, that ends every share before the device can ask anything, so everyone is paired again, and a phone never told that the card was void deletes its copy. Not mended: a use of the card since the backup, which only the card can sign again, and is said; someone both approved and removed since the backup is unknown to the relay, so their phone is not told that sharing ended (T12). The outbox's part is built (KV-304): each viewer posted apart, and a relay behind or ahead of what it said, or that no longer knows a viewer, said on the dashboard for that viewer, with the newest backup named (review of #305) |
| T22 | **The check-in device pointed at another relay**, so its pairings, and from then on what it sends, go somewhere the household did not choose | Someone at the device before anyone has access (T2's); anyone or anything running as the person's account (T7's); code in the page (T8) | The address is kept sealed with the operating system's own key and read only when it is (KV-290), so an address written into the file by hand, or a file brought from elsewhere, is refused and said, never followed. It changes only while nobody has access and no pairing is open, so viewers already paired are not moved from under, and it is reached only over `https://`, or `http://` to this computer by number (KV-282). A relay chosen by someone else reads nothing: every envelope is sealed to a viewer the person approved, and the code at pairing catches a key it substitutes (T3). It gets T4's metadata, as its operator, and can offer a viewer of its operator's choosing, which still takes the person's approval at the device — or the page's (T8). **Not covered:** the person's own account, which can seal an address as the app does (T7); at the device, choosing the relay is part of the authority T2 is about. | #40, #282, #290, #296 | Built (KV-282, KV-290); keeping a relay confirmed in main's dialog, which shows main's own reading of the address (KV-296); the same account a limit (T7) |

These are the ones most likely to be argued with. **T10 is live now**, not a Phase 5 risk:
the vendor already receives when each check-in happened. **T2, T7, T15 and T22 are the
check-in device's own weakness** — every remote defence above assumes the device is the
person's, and a shared family computer is exactly where this app is likely to sit. **T8 is
open again since KV-290, and narrowed**: sharing is the first thing that lets code in the
page have sealed check-ins sent to someone it chose, beside the SmartSpectra key, which
already sends their times where it chooses (T10). Keeping a relay, approving a viewer,
removing one and keeping a key are now each confirmed in a dialog the main process draws,
which the page cannot answer (KV-296, KV-300), and the page's other ways out past its CSP
that were tried were measured and closed (KV-294), which is not every way there is; what
stays open is its *Not covered* list. **T1 is the one sending made urgent** (KV-308): what
the person is meant to see of who fetches is now shown to them, from the relay's record
(KV-311), and brought to them every four weeks (KV-313). **T13 is the one whose failure makes a caregiver act on
something that never happened.** And **T18 is the one #40 must not get wrong**: the relay
cannot tell a stranger who joined first from the viewer who was meant to, and only the
code on two screens can.

---

## What this architecture is bad at

- **No sharing from a computer more than one person takes readings on, until #40.** Since
  #18 a household may share a computer, each person saying who they are before a reading
  (KV-18, above). Remote access makes it many-to-many — a parent with three children who
  each want to see, a relative following more than one person; an aide following six
  clients, once the caregiver app's case, is outside KV-35's scope — and on such a
  computer sharing is not offered at all until each person has a lock of their own on the
  sharing screen (#40; #36's T2).
- **No caregiver app yet.** The check-in device now pairs phones and sends them its
  check-ins through the household's relay (#40, #41), and the code that receives and
  checks them on a phone is built (KV-315), with its screens (KV-318, KV-321). The Android
  app around them is written (KV-327), but has not run on a phone, and none is signed or in a
  store: until #179 has done that, the caregiver still has to be at the same machine as the
  camera, which is precisely backwards for the family-member-at-a-distance case the
  product is for. Remote access renegotiates the privacy guarantees, which is why it is
  planned deliberately above, and why the threat model is revisited before each half ships
  (KV-308).
- **Severity weights are unvalidated.** They are ordered sensibly and tested for the
  behaviour we want, but no number in `rules.ts` is calibrated against an outcome.
- **A single daily sample is a weak signal.** Time of day, having just walked upstairs,
  and caffeine all move these metrics more than a mild illness does. The baseline absorbs
  some of that; nothing here corrects for it.
