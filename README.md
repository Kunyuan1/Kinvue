# Kinvue

Kinvue is a daily check-in that tells a **caregiver** when the older adult they look
after is having a day that is different from that person's own usual. Sit in front of a
camera for up to a minute and a half → the Presage SmartSpectra SDK reads pulse, breathing
and HRV from the video → three or four short questions cover mood, sleep, food and pain → the
session is scored against that person's own baseline and surfaced on a caregiver
dashboard, with the reason it was flagged written out in plain language.

It is **not** a diagnosis tool and **not** an emergency alert system. It answers one
narrow question honestly: *does today look like their normal, and if not, what
specifically is different?*

This document is the entry point for both humans onboarding and AI agents contributing.
It should be enough to understand how the system fits together and where to make a change.

> **Project status: early.** Kinvue is a personal project, developed in the open with no
> deadline. **The loop closes as of KV-2**: a capture, four questions, a scored session on
> the dashboard, all on real hardware. The SmartSpectra capture has returned real pulse,
> breathing and HRV from a webcam (KV-1) — on one machine, in one room, which corrected
> several assumptions this code was built on. What the SDK sends to Presage has been
> measured (KV-65): a licence meter, not the video. Since KV-18 one check-in computer can
> hold a household — several people, each with their own baseline, and, where more than
> one takes readings, asked before each reading who is taking it. Remote access (Phase 5)
> has begun with the household's own relay (KV-39): a phone can be paired through it and
> removed again (#40), and each approved phone is sent its check-ins through it, sealed so
> only it can open them (#41, KV-304). Of the caregiver's app that reads them (#42), the
> part that receives and checks them is built (KV-315), and its screens, to pair and to read
> the latest check-ins (KV-318), their history and trends (KV-321), and a daily reminder to
> look, which the phone gives by itself (KV-43). The Android app around them is written
> (KV-327) and has not run on a phone, so there is nothing to install yet.
> Nothing here has been used by anyone it was built for.

---

## Tech Stack

| Layer | Stack |
|---|---|
| **app/main** | Electron 45 (Node 24) · owns the camera, the API key and the session file |
| **app/preload** | `contextBridge` · a named-call IPC surface, no generic passthrough |
| **app/renderer** | React 19 · Tailwind CSS v4 · TypeScript — the caregiver dashboard |
| **core/** | Framework-free TypeScript: baseline, rules, scoring, session types, demo seed, the share set, the sync protocol |
| **ui/** | React components and theme colours that both of the caregiver's screens draw with: a check-in, the trend (KV-318) |
| **relay/** | Node 22+ · `node:http(s)` and `node:crypto` only, bundled with core into one file by esbuild — the household's own relay (KV-39), which the desktop app sends through (KV-304) |
| **caregiver/** | TypeScript and React 19 for a phone's webview, with no Node: libsodium and WebCrypto — what receives, checks and keeps the check-ins sent to a caregiver (KV-315), and its screens for pairing, the latest check-ins (KV-318), and history and trends (KV-321). Its Android app is Capacitor 9 and Java, with one plugin of ours and no other added (KV-327) |
| **Vitals** | [Presage SmartSpectra](https://smartspectra.presagetech.com/) `@smartspectra/node-sdk` v3 — camera-based pulse, breathing and HRV |
| **Data** | A single JSON file under Electron's `userData`. No server and no database of ours; the SDK itself calls out during a capture (KV-65) |
| **Build** | electron-vite 6 on Vite 8 · TypeScript 5.9 · Vitest · ESLint 10 |

**Why Electron and not a web app.** The SmartSpectra SDK ships no browser build — the
supported targets are Android, iOS, C++ and Node/Electron. The SDK binds a
platform-specific native runtime through `koffi` (FFI), so the capture has to live in a
Node process. The UI is still written as a web app; it just ships in an Electron shell.

---

## Architecture & Flow

Check-ins happen on one machine and stay there. The SDK itself talks to Presage while a
capture runs (KV-65): a licence meter whose report, read from the runtime's own schema
rather than by decrypting the traffic (the limit is set out a few paragraphs below),
carries session times and per-metric datapoint counts — enough for Presage to know *when*
each check-in happened, whenever the report is sent (ARCHITECTURE.md, threat T10).
Nothing else here opens a socket.

**A capture needs an internet connection.** Not a preference — measured: with the network
down a capture fails fast, as an error rather than a hang, and produces no reading at all —
including straight after a successful capture in the same launch. The SDK reports that as
`kProcessingFailed`, the same code a genuinely bad capture gets, so the app decides from
`net.isOnline()` instead and says so plainly rather than blaming the camera (KV-104).

**The video is not being uploaded.** Measured with Wireshark over two captures of
different lengths, one of each (KV-65), and confirmed in a second run of two captures in
one launch:

| | 28s capture | 50s capture |
|---|---|---|
| Sent to Presage | 55 kB | 66 kB |
| Received from Presage | ~2.05 MB | ~2.10 MB |

Uploading even heavily compressed 320px video for fifty seconds would be megabytes. 66 kB
is not that, and the traffic runs overwhelmingly *inwards*: about 2 MB is fetched at the
start of **every capture**, not once per launch, and nothing crosses between captures.

Why a capture cannot run offline is in the SDK's own log: offline, its metric authorization
fails ("Authorization server unavailable"), and then the model it loads for the capture
fails to load — most likely the 2 MB it would otherwise have fetched. Both a licence check
and a model load stand in the way. See ARCHITECTURE.md for what that means for offline use
later.

What is sent does **not** grow like a stream of readings. Nearly doubling the capture length
raised outbound by a fifth, and the growth is all in short connections that each carry about
the same ~2.1–2.2 kB whatever the length — about a TLS handshake plus a small request, since
the SDK opens a fresh connection every five seconds, and another every fifteen, rather than
reusing one. A payload that grew with the measurement would not hold steady like that.

**What those pings carry is a licence meter.** The endpoints compiled into the 3.3.0
runtime were device-key registration and rotation, metric authorization, and usage sync —
and its only upload-shaped message reports session start and end times plus, per metric, a
datapoint count, an output frequency and a precision. Counts and timings: *how much* was
measured, never *what*.

That was read out of the shipped runtime's own schema rather than by decrypting the
traffic, so the honest limit is this: it held no message for uploading a measurement, and
the traffic volume matches a meter rather than a stream. Two independent lines of evidence
agreeing is as far as this goes without asking Presage directly.

**From 3.5.0 the runtime can upload more, for readings Kinvue does not ask for** (KV-385).
It holds code that sends data drawn from the picture to Presage, which measures from it.
By the runtime's own messages that serves two new "strict" readings, and cannot be asked
for beside the ordinary ones. Kinvue asks for three ordinary ones by name, so an SDK update
cannot change what it asks for, and a test fails if anything else in the app asks for more.

Three readings on 3.5.0 agreed: every connection seen went to the address the meter has always
used, and none to the new one those readings came with. In the first, 81 seconds long, the
whole computer sent 223 kB, other programs included. The small connections did come more
often than measured before, up to about twice, each about as small as it was. Why is not
known. See ARCHITECTURE.md for what this rests on.

```
                     ┌──────────────────────────────────────────┐
  the cared-for      │  app/renderer  (React, no node access)   │
  person sits here   │  check-in questions · caregiver dashboard│
        │            └────────────────┬─────────────────────────┘
        │                             │  named IPC calls only
        ▼                             │  (app/preload — no generic invoke)
   ┌─────────┐                        ▼
   │ webcam  │───────────►  app/main  ── owns API key, camera, session file
   └─────────┘                 │
                               ├─ 1. captureVitals()          (app/main/vitals.ts)
                               │     SmartSpectra SDK, up to 90s: ends once
                               │     every metric has reported, plus 5s
                               │     → pulse · breathing · HRV + confidence
                               │
                               ├─ 2. answers from the renderer (mood/sleep/food/pain)
                               │
                               ├─ 3. scoreSession(session, history)   (core/scoring)
                               │     ├─ computeBaseline(history)      (core/baseline)
                               │     │    this person's own trailing 14 sessions
                               │     ├─ run every rule                (core/scoring/rules.ts)
                               │     └─ sum severities → normal | elevated | insufficient-signal
                               │
                               └─ 4. append to sessions.json          (core/session/store.ts)
                                     └─► dashboard re-reads and renders the explanation
```

The session being scored is **never** part of the baseline it is compared against.

---

## Repository Layout

Five npm workspaces (KV-38): `core/` is the `@kinvue/core` package, `app/` is the desktop
app, which imports it by that name, `relay/` is the household's relay (KV-39), `caregiver/`
is the caregiver's client (KV-315), and `ui/` is what the desktop app and that client both
draw (KV-318). Every check is run once, from the root, over all of them.

```
package.json             the workspace root: which workspaces there are, and the checks
tsconfig.base.json       compiler options every workspace's tsconfig extends
vitest.config.mts        one test run, a project per workspace

app/                     the desktop app (its package is still named `kinvue`, because
                         Electron names the history's folder after it)
  electron.vite.config.ts
                         main, preload and renderer, each bundled with core inside
  electron-builder.config.ts
                         the Windows installer (KV-19)
  main/
    boot.ts              the main process's first code: everything before `ready`, and
                         where the SDK's runtime is, then index.ts (KV-19). Chromium's
                         resolver rules are set here (KV-294). It takes the
                         single-instance lock before index.ts is loaded: one Kinvue for
                         each history (KV-222)
    index.ts             window, IPC handlers, store wiring
    app-page.ts          the page the window loads, worked out once for boot.ts and
                         index.ts, and what Chromium may resolve: nothing but the dev
                         server (KV-294)
    security.ts          which page is Kinvue's own, and the only frame IPC answers (KV-29)
    window-show.ts       the window reaches the screen by more than one road (KV-139)
    single-instance.ts   started again while running: the window comes forward (KV-222)
    links.ts             the one place app/main opens a link out, from a fixed list
    api-key.ts           the household's SmartSpectra key: held, sealed, or asked again
                         (KV-19)
    app-protocol.ts      app://kinvue/: the built page, and nothing else (KV-19)
    camera-access.ts     whether Windows's camera switches let Kinvue use it (KV-19)
    runtime-path.ts      where a packaged install keeps the SDK's runtime (KV-19)
    device.ts            what the device can honestly say about its time zone
    advice-feed.ts       the camera's hints → the line on screen, and down again (KV-234)
    frames.ts            camera frames → a small picture a screen can show
    validation-log.ts    what the SDK said of the shot, printed when asked for (KV-234)
    env.ts               loads .env into process.env before anything reads it
    history-file.ts      reads and names an exported history; no Electron (KV-21)
    protected-restore.ts a restore's file held in main while the screen asks: for a
                         protected export's passphrase (KV-175), or whose an export from
                         before keys is (KV-18); bound to the page that asked
    cipher.ts            the history's cipher from safeStorage, and which key store counts
                         as one, found by a trial seal (KV-175, KV-378)
    seal-loop.ts         the key and the history sealed once the OS key is on disk; no
                         Electron (KV-175, KV-19)
    envelope-seal.ts     an envelope signed and sealed to one viewer with libsodium,
                         for the outbox, and a request to the relay signed
                         (KV-231, KV-304, KV-282)
    relay-client.ts      the device's requests to the relay, signed through the key
                         store, HTTPS off this computer; enrolment with the
                         household's token, and what each refusal says
                         (KV-282, #40)
    ask-limit.ts         how often the relay may be asked: a burst, then one at a time,
                         with a limit each for a pairing, removals, the rest of what
                         the page asks, and the outbox; no Electron (KV-311)
    call-queue.ts        sharing's calls one at a time: only so many wait, and a removal
                         goes next; no Electron (KV-311)
    access-shown.ts      when each person was last shown who can see their check-ins,
                         and when next, sealed like the history; no Electron
                         (KV-313, #40)
    relay-health.ts      whether the relay answers, since when not, across restarts, and
                         what it says is wrong there, for the dashboard; no Electron
                         (KV-361, #46)
    fetched.ts           when each viewer's phone fetched check-ins, from the relay's
                         answer, each viewer known or not known apart; no Electron
                         (KV-311, #40)
    device-pairing.ts    the device's half of a pairing: the commitment kept, the
                         reveal checked, the code derived, closed on a mismatch or a
                         stall (KV-283, #40)
    device-viewers.ts    who has access: each viewer the person approved, for whom,
                         under what name, with which grants, since when; kept
                         before the relay confirms, shared with only after;
                         sealed under the OS's own key and read only then, never
                         written over a file that will not open (KV-286, #40); one
                         being removed is kept, never sealed to, until the relay
                         has ended their share (KV-300, #45); then only their key
                         is remembered, to end it again (KV-351); and which recovery
                         card is good, by public key, never its code (KV-352)
    outbox.ts            each viewer's stream: their check-ins as messages, numbered
                         and linked, each sealed once and kept so, until the relay
                         says it was acknowledged; nothing once handed to the relay
                         changed, a deleted one never handed over taken out, and
                         one handed over followed by its deletion;
                         sealed under the OS's own key, never written over a file
                         that will not open (KV-302, KV-304, KV-325)
    outbox-fill.ts       who is given what: every viewer still sent to gets the
                         check-ins they are missing, from the start kept with
                         them, loses what was deleted before they had it, and is
                         told of what was deleted since; one pass at a time, never
                         waited on; no Electron (KV-302, KV-325)
    outbox-send.ts       each viewer's entries posted to the relay apart, sealed to
                         them, and let go once acknowledged; retried with backoff;
                         whether a check-in reached each viewer, and whether their
                         phone has deleted those deleted here; no Electron
                         (KV-304, KV-325, #41)
    relay-agrees.ts      a relay restored from an older backup told again who has
                         access: one removed ended again, one it forgot put back,
                         from where their phone had got to; no Electron (KV-351)
    card-agrees.ts       and which recovery card is good: a void one it has again
                         taken away, the one made last given back; no Electron
                         (KV-352)
    set-aside.ts         sharing's files moved into a folder of their own, never deleted,
                         to start sharing again where the device's keys will never open,
                         and put back where that stops part way;
                         and whether that is still being got over; no Electron (KV-357,
                         #40)
    device-keys.ts       the check-in device's own keys: made when asked, sealed under
                         the OS's own key and read only then, written once and never
                         replaced, only set aside once they will never open; signs for
                         the relay client and seals for the outbox without handing them
                         out (KV-280, KV-282, KV-304, KV-357)
    recovery-card.ts     the recovery card: made, its code handed back once and kept
                         nowhere, and used from any computer by typing it, to see who
                         has access or end every share after 72 hours (KV-332, #45)
    card-page.ts         the card as it is shown and printed: plain HTML, no script; no
                         Electron (KV-340)
    card-place.ts        which card's window opens, hides, comes back or goes, so none
                         offers a void card to print; no Electron (KV-340)
    card-window.ts       the window main shows it in, once, which the dashboard's page
                         cannot read (KV-340)
    use-card.ts          using a card, on any computer: what is typed, who has access,
                         then every share ending, a press each; no Electron (KV-342)
    use-card-page.ts     the pages that takes: plain HTML, no script; no Electron (KV-342)
    use-card-window.ts   the window main shows them in, which the dashboard's page cannot
                         read (KV-342)
    relay-address.ts     where the household's relay is: sealed under the OS's own key
                         and read only then, never written over a file that will not
                         open (KV-290)
    sharing.ts           the above joined up for #40's screen: where sharing stands,
                         the relay kept and the keys made, enrolment, one pairing at a
                         time with its viewer kept first, pending viewers settled;
                         words and states only reach the page (KV-290, #40)
    confirmation.ts      keeping a relay, approving a viewer, keeping a key, and making or
                         cancelling a recovery card, each confirmed in a dialog main
                         draws, which the page cannot answer, showing main's own copy;
                         refusing by default (KV-296, KV-340); and clearing the list a
                         card ended (KV-342)
    one-at-a-time.ts     the queue the key and viewer stores' writes take turns in
    vitals.ts            SmartSpectra capture → one Vitals object   ← KV-1, highest risk.
                         The only module that imports the SDK; what is worth testing is
                         split out of it, beside it:
    metrics.ts           the SDK's message stream reduced to one Vitals
    capture-errors.ts    the errors a capture throws, and what the SDK's codes mean
    requested-metrics.ts the three readings the SDK is asked for, by name
    capture-length.ts    KINVUE_CAPTURE_SECONDS read and clamped
    release.ts           waiting for the camera to actually close (KV-84)
    in-flight.ts         which capture is running, so Stop reaches it (KV-76)
  preload/
    index.ts             contextBridge surface. The API key never crosses this line.
  shared/
    capture-reply.ts     how a capture crosses IPC, so a pressed Stop is not logged as
                         a fault (KV-89). Main and preload both use it; no Electron here
    protection.ts        where the history's encryption stands, as the dashboard says it
    camera-access.ts     the camera switches' answers, as the setup screen says them
    api-key.ts           where the key stands, as the screens say it — never the key
    people.ts            who takes readings here, as the screens see them — never a key
    sharing.ts           where sharing stands, who has access and a pairing, as the
                         sharing screen is told them — never a key (KV-290)
  renderer/
    index.html           CSP: default-src 'self' — the UI loads nothing off the
                         network. img-src also allows blob:, for the self-view.
                         The routes past the CSP that were measured to reach the
                         network, WebRTC and DNS prefetch, are closed in the main
                         process (KV-294); one nobody has found is not
    main.tsx             mounts App
    App.tsx              caregiver dashboard shell
    dashboardError.ts    a sentence for every store failure, should one arrive without its own
    components/
      CaptureScreen.tsx  the time in front of the camera, up to 90s (settable) — the one
                         screen the cared-for person reads, not the caregiver
      HistoryPanel.tsx   export, restore and delete, at the foot of the dashboard (KV-21)
      ExportChoice.tsx   whether to protect an export with a passphrase (KV-175)
      ConfirmDeletion.tsx
                         the step before any deletion: what goes, what deleting means,
                         an export first
      ConfirmRemoval.tsx deleting check-ins, in that step
      ConfirmPersonRemoval.tsx
                         deleting a person and every check-in of theirs, in it (KV-18)
      QuestionFlow.tsx   the four questions, also addressed to them
      SetupScreen.tsx    before the first reading: a camera Windows keeps Kinvue from,
                         where to turn it on, and the household's key (KV-19)
      KeyField.tsx       the key, typed in; KeySettings.tsx replaces it from the dashboard
      LicenceMeter.tsx   what each reading reports to Presage: told to the person measured,
                         and to whoever registers the key (KV-232); its facts are in
                         app/shared/licence-meter.ts
      SharingSettings.tsx
                         sharing, from the dashboard: where it stands, the relay and
                         enrolment, a pairing from its code to the person's decision,
                         who has access, and when each phone fetched check-ins
                         (KV-298, KV-311, #40)
      AccessReview.tsx   who can see their check-ins, shown to the person after one,
                         every four weeks, with a way to remove each (KV-313, #40)
      access.tsx         what those two share: when each phone fetched, and the words
                         for a removal; and who will read the pain note, for its
                         question (KV-355)
      RecoveryCard.tsx   whether there is a recovery card, making one, and saying at the
                         top that one was used, with the way to cancel; never its code
                         (KV-340, #45)
      UseCard.tsx        the way to use one, under Sharing and on the first screen: only
                         the button (KV-342, #45)
      RelayNoted.tsx     at the top: that the relay had forgotten something, with where
                         to read what it means (KV-352)
      RelayHealth.tsx    at the top: that the relay has not answered for a day, or says
                         something is wrong there, or nothing (KV-361)
      SinceLast.tsx      at the top: that it has been longer than usual since their last
                         check-in, or nothing (KV-346)
      DeliveryLine.tsx   under the latest check-in: whether each viewer's phone has
                         it, from what this computer keeps (KV-304, #41)
      DeletedThereLines.tsx  under the controls that delete: whose phones have deleted
                         the check-ins deleted here (KV-325, #45)
      ForgetKey.tsx      the saved key deleted, for a key store that stays locked (KV-19)
      NameField.tsx      a person's name, typed in: on the setup screen, and to add or
                         rename someone from the dashboard (KV-18)
      WhoIsReading.tsx   "Who is taking the reading?", before each reading where more than
                         one person takes them (KV-18)
      person.ts          the sizes of the cared-for person's path, sharing included
                         (KV-20, KV-355)
    styles.css           Tailwind v4, the theme from ui/, and where their classes are read from
  tests/                 the app's: the screens (jsdom, opted into per file), main's
                         modules, the bridge, packaging and the trust boundary

core/                    `@kinvue/core`. Plain TypeScript, no dependencies: no Electron,
                         no React — unit-testable, and typechecked without the DOM's
                         types (`document`, `window`), since the relay runs it on Node;
                         the web globals Node has itself still typecheck.
  session/
    types.ts             Vitals, CheckInAnswers, FiredRule, Assessment, SessionRecord
    store.ts             JSON session store (MAIN PROCESS ONLY — imports node:fs)
    replace.ts           one file in place of another, flushed before the rename, so a
                         power cut cannot leave it empty (KV-223); and one written once,
                         never over another (KV-280)
    usable.ts            whether a capture is one the scorer and the baseline will use
    validate.ts          runtime checks on everything the renderer sends to main
    answers.ts           the four questions: complete, or not a check-in at all
    people.ts            the people on this computer (KV-18): the name rule, the record
                         kept of someone deleted, and the demo as a person of its own,
                         whose seeded days are read as its days
    format.ts            what a record says about itself: its format, and when two
                         arriving are one record (KV-30)
    check.ts             every field of a record read, checked against its type (KV-181)
    lifecycle.ts         export, restore and delete, with tombstones (KV-21); whose an
                         export is, matched by key (KV-18)
    protect.ts           a passphrase-protected export: scrypt, AES-256-GCM (KV-175)
    checkin.ts           holds a capture until its answers arrive, then scores and stores it
    time.ts              which local day a check-in belongs to, where it was taken
    gap.ts               whether it has been longer than usual since the last check-in,
                         by this person's own gaps (KV-346); nothing that scores reads it
  baseline/index.ts      per-person trailing baseline + MIN_BASELINE_SESSIONS
  scoring/
    rules.ts             every rule, each independently testable
    index.ts             the engine: severity sum → flag + explanation
  capture/guidance.ts    which of the camera's hints are worth showing the person, and until when
  capture/failure.ts     telling apart the ways a check-in fails to happen
  capture/length.ts      how long a capture runs: the ceiling, the settle, the floor
  seed/persona.ts        the demo persona's invented history (KV-8, disclosed)
  trend/index.ts         the trend's series and its sentences, shaped here so the
                         caregiver's own client draws the same thing (KV-4)
  share/index.ts         what may leave the device: every field classified, the
                         pain note per viewer, seeded records never (KV-37); which
                         check-ins a viewer's stream gets, from the start kept with
                         them (KV-302)
  sync/protocol.ts       how the devices and the relay talk: signed requests, envelopes
                         the relay cannot open, the retention KV-33 sets, and the
                         refusals a client reads (KV-39, KV-282)
  sync/envelope.ts       what an envelope signs, how each links to the one before,
                         and how what is sealed is laid out (KV-231)
  sync/card.ts           the recovery card: its code, what the check-in device signs for
                         it, what it signs to end a share, its 72 hours, and what makes
                         one void to every phone (KV-332, KV-336)
  sync/ending.ts         what the check-in device signs when a viewer's sharing ends,
                         which their phone checks before it deletes (KV-317)
  sync/message.ts        what an envelope's record holds: a check-in as it left for
                         that viewer, or that one was deleted, and how a viewer's app
                         reads one or holds it aside (KV-302, KV-325)
  sync/pairing.ts        what a joining viewer commits to, and the six-digit code both
                         screens show, from four keys and two values (KV-276)
  sync/vectors.ts        fixed keys, envelopes and a pairing, with the signatures,
                         lengths, commitment and code every app must arrive at (KV-231)
  tests/                 core's: scoring, baseline, the store, export and restore,
                         people, protection, check-in, time, validation. Plain node.
    fixtures/            files made by an earlier build, which this one must still open

relay/                   `@kinvue/relay`: the household's relay (KV-39), on Node. Built
                         into one file with core inside it, so it needs nothing installed
                         where it runs. The desktop app enrols, pairs and removes
                         viewers through it (#40), and posts each viewer's sealed
                         check-ins to it (#41).
  main.ts                `npm run relay`: its configuration, its lock, the device's
                         one-time token at start, its log on standard output, and
                         the backup and status commands
  troubles.ts            what is wrong at it that the check-in device is told: no backup
                         for two days, a file it cannot write, old data it cannot
                         delete (KV-361)
  status.ts              `node main.js status`: whether one runs and answers, can write,
                         and is backed up, for whoever runs it (KV-361)
  backup.ts              encrypted backups of its file, made beside a running relay and
                         opened only with a key kept elsewhere; the newest one restored,
                         never over a file that is there (KV-359)
  server.ts              the routes: envelopes in from the check-in device, out to the
                         viewer they were sealed to; acknowledgements; when each viewer
                         fetched; a viewer told they are one; a viewer's sharing ended.
                         Who gets in: the device by the household's one-time token, a
                         viewer by a pairing the device opened, which commits before it
                         reveals (KV-276), and confirmed. Failed attempts limited per
                         address; logs with no key, id or body
  store.ts               what it holds, in one file: keys, sealed envelopes, fetch times,
                         and briefly a token's hash, an open pairing, or an ended
                         pairing's id; with each ended viewer, the check-in device's
                         signature that they were (KV-317). Older files are upgraded, a
                         version 2 one without its open pairings (KV-276)
  keys.ts                checking a request's Ed25519 signature, with node:crypto
  tests/                 over real HTTP, with real signatures
  RUNNING.md             for whoever runs it: setting it up, its log, who can get in, and what
                         to do after a break-in or a lost phone or computer (KV-363)
  dist/main.js           the bundle `npm run build` makes and `npm run relay` runs

ui/                      `@kinvue/ui`: what the desktop app and the phone both draw (KV-318)
  SessionCard.tsx        one check-in: readings, every answer, the rules that fired
  TrendChart.tsx         one metric over the baseline window, drawn from core/trend (KV-4)
  SectionBoundary.tsx    a card, the chart or a screen that fails to draw leaves a
                         sentence, not an empty window (KV-163)
  boxes.ts               the box a card and the chart are drawn in, shared with the
                         gap each leaves when it fails to draw
  focus.ts               where focus goes as a screen changes (KV-20)
  theme.css              the colours and the focus marks; their contrast is tested (KV-20)

caregiver/               `@kinvue/caregiver`: the caregiver's client (#42), for a phone's
                         webview: what receives check-ins (KV-315) and its screens (KV-318,
                         KV-321). It shares core and ui, and none of the other ends' code
  phone.ts               the whole of it, over the storage and `fetch` the shell hands it:
                         pair, receive, read back, and forget a share that ended, or
                         one the caregiver stops following (KV-317)
  pairing.ts             joins a pairing, commits before it reveals, and is paired only once
                         both people say the codes match
  receive.ts             one delivery: opened, checked, kept, and only then acknowledged
  check-ins.ts           what a share has brought, as it was signed, sealed under the
                         share's own key; what a deletion removes of it, and what a
                         screen shows
  shares.ts              who this phone receives from, with the keys for each
  lost.ts                how long a share's relay has been no use to this phone (KV-364)
  crypto.ts              signing, opening and hashing, over libsodium and WebCrypto
  relay-client.ts        its signed requests, and what the relay's answers mean
  keeping.ts             the two places the shell keeps things for it
  screens/
    App.tsx              everyone this phone follows, a line for each when there are
                         several, and the way to follow someone
    Followed.tsx         one person's latest day
    History.tsx          one person's trend, and every check-in this phone holds, by day
    CheckIn.tsx          one check-in on the dashboard's card, saying what was sent
    share-states.ts      what is held of each share and what asking came to, kept while
                         the screens over it come and go
    useShare.ts          one share while it is on a screen: asked after when it is due
    Delivery.tsx         whatever went wrong with that, said beside the check-ins
    card-stage.ts        whether a recovery card's countdown is still to come, due, or past
                         with the relay not showing that sharing ended (KV-344)
    CardNotice.tsx       that a recovery card will end sharing, and when, or that this was
                         called off (KV-344)
    Reminder.tsx         the daily reminder: off, or on at a time of the caregiver's (KV-43)
    Ended.tsx            sharing that has ended, and taking it off the list
    StopFollowing.tsx    the way out when only the relay says it has (KV-317), or when the relay
                         has been no use for a week (KV-364)
    Pair.tsx             a pairing, from what was read out to both people's yes
    NameForm.tsx         what the caregiver calls them, kept on the phone alone
    words.ts             what is said when it is not simply a check-in
    sizes.ts, styles.css the phone's controls and text
  shell/                 the page of the phone's app: the client over the phone's own
                         storage and requests, and the build that packs it (KV-327)
  android/               the Android app around that page: what it keeps, the lock, the
                         requests to the relay, and nothing from a backup (KV-327), and the
                         daily reminder, which the phone sets and shows by itself (KV-43).
                         `emulator.sh` runs its tests on an emulator (KV-329), and
                         `updates.sh` the signed app's opening and updating (KV-367)
  RELEASING.md           for whoever makes the app and puts it on the family's phones: its
                         key, Google's rules, installing, updating (KV-367)
  scripts/               `release.ts` builds it from `main`, has it signed, and refuses another
                         key; `trial.ts` is CI's, and takes only a throwaway one
  dev/                   those screens in a browser on this computer, for trying them. It
                         keeps keys where a page's scripts can read them: never shipped
  tests/                 against the real relay and the check-in device's own code, and
                         bundled as a webview loads it

scripts/                 known-problems.ts: packages with a known security problem, and
                         why those that are left can wait (KV-375)
tests/                   the repo's: the lint guards, the lockfile, the pins, the
                         workspaces themselves (KV-38), and what is run by its path,
                         through a linked folder (KV-369)
```

---

## Key Concepts (read these before changing scoring)

- **The baseline is the person, never a population.** Comparing an 82-year-old's resting
  pulse to a textbook range produces a dashboard that cries wolf every morning. Comparing
  it to their own last 14 usable check-ins (a fortnight, for someone who checks in daily)
  is the thing a caregiver cannot do by eye, and it is the only comparison this app makes.
  Those 14 have no age bound yet, so for someone who rarely checks in they reach further
  back (KV-99).
- **The explanation is the product, not a debugging aid.** A flag without the numbers
  behind it is a black box asking a family member to worry. Every rule that fires carries
  a plain-language sentence naming the actual values, and `firedRules` is rendered even
  when the verdict is `normal` — "normal, and here are the two things that did register"
  is more trustworthy than a bare green tick. Pulse and breathing are compared in both
  directions, below their usual as well as above, at the same thresholds (KV-9). The
  z-rules also say how far out the reading is, because "75 bpm, above their usual 72"
  reads as trivially true when the point is that three beats is a lot *for them*;
  `hrv-drop` carries no such clause, since a percentage already carries its own
  magnitude. They quote a spread only when one was measured — never the
  `MIN_SD_FRACTION_OF_MEAN` floor, and never a real spread rounded down to "about 0" —
  because a number nobody produced is worse than saying plainly that there is nothing to
  measure the difference against.
- **A baseline only contains captures the scorer would use.** A capture withheld as
  `insufficient-signal` — nothing measured, cut short, unrated, or rated below
  `MIN_CAPTURE_CONFIDENCE` — never becomes part of "their usual", and never counts toward
  the check-ins a caregiver is told they are still waiting for. `computeBaseline` filters
  on the same `unusableReason` the scorer gates on, which is why that predicate lives in
  `core/session/usable.ts` rather than in either of them. Declining to show a number on
  one card and quoting it as normal on the next is one failure, not two.
- **Rules, not a trained model — on purpose.** There is no labelled dataset of "days
  before an older adult got ill", and a model trained on synthetic data would be a
  confident guess dressed as evidence. See `ARCHITECTURE.md`.
- **`insufficient-signal` is a real answer.** A poor camera reading, a capture cut short,
  or a baseline that is still building all produce a withheld verdict rather than a
  cheerful green. So does a metric measured at the check-in with too few readings of its
  own to have a usual: "Looks normal" would claim a comparison that did not happen, so a
  would-be `normal` is withheld and the card names the metric. An `elevated` verdict
  stands and names it too (KV-87). Scoring the answers alone and calling it `normal`
  would misrepresent what was actually measured.
- **Missing is not zero.** A metric the SDK never reported with usable confidence stays
  `null` through the whole pipeline. A reading of zero and no reading at all must never
  look alike to a rule.
- **Severity is not risk.** The 0..1 severity on each rule exists only to order and
  combine rules against `ELEVATED_SEVERITY_THRESHOLD`. It is not a probability, it is not
  calibrated against outcomes, and it must not be shown to a caregiver as a score.

---

## Local Development

Needs Node `^22.22.2 || ^24.15.0 || >=26.0.0` (`engines` in `package.json`) — the range
every direct dependency supports, jsdom 30 setting the floor on 22 and 24. Node 20 cannot
run the test suite. CI runs the checks on 24 and the tests on 22.

```bash
npm install

# 1. Get a free SmartSpectra API key
#    https://physiology.presagetech.com/auth/register
cp .env.example .env         # then paste the key into SMARTSPECTRA_API_KEY

# 2. Run the app (Vite dev server + Electron, hot reload on the renderer)
npm run dev
```

Checks — these four are what CI runs, beside building the Android app (KV-327):

```bash
npm run lint         # eslint, one config over every workspace
npm run typecheck    # tsc, once per workspace and once for the root
npm test             # vitest, a project per workspace; seconds warm, longer cold
npm run build        # electron-vite build, in app/
```

`npm test` needs neither a camera nor an API key: `core/` is deliberately free of
Electron and React imports, so the rules are testable in a plain node environment. That
separation is load-bearing — keep Electron out of `core/`.

Building the Windows installer (KV-19):

```bash
npm run dist         # electron-vite build, electron-builder, then a check of the app's fuses
```

It writes `app/dist/Kinvue-Setup-<version>.exe`, unsigned, and `app/dist/win-unpacked/`,
the app it installs. **Installing it, or running `Kinvue.exe` without `--user-data-dir`,
opens the real history in `%APPDATA%\kinvue`** — the same folder `npm run dev` uses —
and, since KV-175, encrypts it at start. **So the two cannot run at once** (KV-222): one
Kinvue for each history, and whichever starts second leaves, brings the first one's window
forward, and says so on its terminal — which for `npm run dev` is one line and no window.
A copy on a folder of its own runs beside either. To try a build, run the unpacked app on
a scratch folder:

```powershell
app\dist\win-unpacked\Kinvue.exe --user-data-dir="$env:TEMP\kinvue-try"
```

An unsigned build never updates itself, and nothing is published from this script; the
release, signing and update channel are #19's next step.

Without a key in `.env`, the app asks for one on its setup screen, as an installed copy
does, and keeps it encrypted in `userData` (KV-19). Going past that screen with no key,
pressing "Take a reading" brings it back. There is no synthetic fallback, because a
check-in that quietly invented vitals would be worse than no check-in at all.

### The caregiver's app on Android (KV-327)

Building it needs a JDK 21 or later and Android Studio, or its SDK, with Google's licences
accepted there. CI builds it on every pull request without either. It opens on Android 11
and later. The page is built first, and Gradle refuses to pack an app without one:

```powershell
npm run build -w caregiver
```

Then open `caregiver/android` in Android Studio and press Run, or, with a phone plugged in:

```powershell
caregiver\android\gradlew.bat -p caregiver\android installDebug
```

A debug build may reach a relay on this computer, at `http://127.0.0.1:8787`, once
`adb reverse tcp:8787 tcp:8787` has pointed the phone's own port at it. A release speaks
HTTPS alone.

Its tests on Android (`caregiver/android/app/src/androidTest`) run in CI. To run them on an
emulator of your own:

```powershell
caregiver\android\gradlew.bat -p caregiver\android connectedDebugAndroidTest
```

They set a PIN of 1111, take it off again, and remove the app and what it kept when they are done.
So not on a phone somebody uses. Nor is `installDebug`: no release goes over a debug build, and
removing one takes its check-ins with it.

The app that a family installs is signed with a key its owner makes and keeps (KV-367). It is built
in a folder kept for releases, and nowhere else:

```powershell
npm run release -w caregiver -- "$HOME\kinvue-caregiver.p12"
```

[`caregiver/RELEASING.md`](caregiver/RELEASING.md) says how to make the key, what Google has to be
told first, and how to put the app on a phone and update it. It is in no store, and has not been on
a real phone yet (#179).

### The relay (KV-39)

The household's own relay, for remote access (Phase 5). The desktop app pairs phones
through it (#40) and posts each one its check-ins, sealed so only that phone can open them
(#41). The Android app that collects them has run on an emulator and not on a phone
(KV-329, #179), so running one now is for trying it; what it is sent is under *Privacy*.

To try it in a checkout, which builds it and then runs it:

```bash
KINVUE_RELAY_DATA="$PWD/relay-data/relay.json" npm run relay
```

To run it on a server, build it once and copy one file: `relay/dist/main.js`, from
`npm run build`, has core inside it and needs nothing installed beside it but Node.

```bash
KINVUE_RELAY_DATA=/var/lib/kinvue/relay.json node main.js start
```

| Variable | Default | Purpose |
|---|---|---|
| `KINVUE_RELAY_DATA` | — | The file it keeps: keys, sealed envelopes it cannot open, when each viewer fetched, and the recovery card's public key, with those of the ones replaced or cancelled and the check-in device's signature for each (KV-33, KV-332, KV-336). Required, and absolute: `npm run relay` runs in `relay/`, so a relative path would name a different file depending on how it was started. `relay-data/` in a checkout is ignored by git. |
| `KINVUE_RELAY_HOST` | `127.0.0.1` | Where it listens. Anything but this machine needs a certificate, or it refuses to start. |
| `KINVUE_RELAY_PORT` | `8787` | Its port. |
| `KINVUE_RELAY_TLS_CERT`, `KINVUE_RELAY_TLS_KEY` | — | Its certificate and key, PEM. Both or neither. Without them it serves plain HTTP on loopback, for a reverse proxy in front of it to serve HTTPS. |
| `KINVUE_RELAY_BACKUP_DIR`, `KINVUE_RELAY_BACKUP_KEY` | — | The folder its backups go in, and the file this server keeps its half of their key in. Both absolute. For the backup commands below, and not for running it. |
| `KINVUE_RELAY_TRUSTED_PROXY` | — | The reverse proxy's IP address, as the relay sees it connect: `127.0.0.1` for one on this machine. Set, failed attempts arriving through it are counted by the address it forwards; unset, they are all counted as the proxy, one limit for everyone (KV-268). An address, not a name. The proxy must write `X-Forwarded-For` itself — in nginx, `proxy_set_header X-Forwarded-For $remote_addr;` — or a stranger chooses the address they are counted as. |

- **The check-in device's one-time token** is issued once the relay is listening, while
  no device is enrolled, and is valid for 15 minutes. It is written to `<data>.token`,
  readable by the relay's own user only (not on Windows: see below), and the console
  says where; it is shown itself only to someone at a terminal, never into a log. One is
  outstanding at a time. Missed the window? `kill -USR2 <pid>` has the running relay
  issue another, or restart it. Once a device is enrolled, no token enrols another
  until a recovery card has ended every share (KV-332; one is made at the check-in computer, KV-340, and used from any, KV-342).
- **One relay per file:** a second one started on the same file refuses. A lock left by a
  crash or a power cut is taken over; one it cannot read is not, and the message says
  what to do.
- **Its files are readable by the relay's own user only** (KV-226): the data file, its
  temporary file, its lock and the token, `0o600`, with a data file from before brought
  to that at start. The data file is who is paired with whom and when each viewer
  fetched. **On Windows none of this holds:** a file mode there sets at most read-only,
  so who can read these files is down to the folder they are in. Put it somewhere only
  the relay's user can open.
- **Behind a reverse proxy, tell the relay the proxy's address, and have the proxy write
  the header.** Ten failed attempts at enrolment or at joining or revealing in a pairing,
  from one address, inside ten minutes, close those routes to that address until the window
  passes. Behind a proxy every request has the proxy's address, so unless
  `KINVUE_RELAY_TRUSTED_PROXY` names it, ten failures from anyone close them for
  everyone: a viewer trying to join gets `429` until then. Named, the relay counts each
  request from it by the last address in `X-Forwarded-For`, and reads that header from
  nobody else. **The proxy has to write that address itself.** nginx passes a client's
  own header through unless told otherwise, and then a stranger picks the address they
  are counted as: never locked out, and able to lock out the household's address
  instead. With one proxy in front, set `proxy_set_header X-Forwarded-For $remote_addr;`,
  which replaces whatever the client sent. On a server other people have accounts on,
  any of them can connect to the relay as the proxy does. A proxy that forwards no
  address the relay can read is counted as itself, and the relay says so once on
  standard error. IPv6 is counted by /64. Only those open routes are ever locked:
  check-ins, fetches and everything else enrolled devices do never are.
- **A forged request costs it no body at all.** A request carries its body's hash in a
  signed header (`kinvue-body-sha256`), so the signature is checked before a byte of the
  body is read, and the body then has to match it. Under any key, the check-in device's
  included: that one is given to every viewer, so it is no secret. A key that signed is
  then read 4 KiB at most, except the check-in device posting envelopes.
- **Its log is one JSON line a request** on standard output — method, route, status,
  time — with no key, no body, no address. What a person should know goes to standard
  error.
- **Its own failures go to standard error too** (KV-225), under the same rule. A request
  it could not carry out — a full disk, a file it cannot write — is a `500` in the log and
  one line saying why, in the operating system's words: `The relay failed on POST
  /v1/envelopes: ENOSPC: no space left on device, write.` Expect a path of the relay's own
  in some of them (a failed rename names both files). A fault in the relay itself carries
  its kind: `…: TypeError: Cannot read properties of undefined.` The route is written as
  the log writes it, with no key in it; nothing of the request is quoted; and anything in
  an error shaped like a key or sealed bytes is left out, whoever wrote it there. An
  hourly retention run that fails says so each time, since until it works envelopes and
  fetch times are kept past their time, and the first run to work again says that. These
  lines are what whoever runs it has to watch, so they are kept to the relay's own
  failures: a request it refused, or one cut off before it was whole — a phone leaving
  Wi-Fi mid-upload — says nothing here. A pipe closed behind either stream loses its lines
  and does not stop the relay.
- **Running it for real: [`relay/RUNNING.md`](relay/RUNNING.md)** (KV-363) has a service to run it
  as, who should be able to get into the server, how long to keep its log, and **what to do after
  a break-in**, or when a phone or the check-in computer is lost. Who runs it is still to be
  settled (#46). The household runs it for itself, and ideally not on a viewer's machine (KV-35).
  The threat model was revisited against the relay as built (KV-233), and its rows T17 to T21 say
  what that asks of whoever runs it: the token's file on Windows, where a mode protects nothing;
  encrypted backups, and restoring only the newest (below: KV-359); a log kept no longer than 14
  days, since it shows when check-ins arrive; and, behind a reverse proxy, setting
  `KINVUE_RELAY_TRUSTED_PROXY`, without which a stranger's failures close pairing to
  everyone, and having the proxy write `X-Forwarded-For` itself, without which a stranger
  chooses the address they are counted as (KV-268; `ARCHITECTURE.md`, *Threat model*).

#### Knowing when the relay stops (KV-361)

**The dashboard at the check-in computer says so**, near the top, while anyone is shared with:

- the relay has not answered for about a day. Check-ins are kept there and sent once it does.
  Failed tries more than three days apart are not counted as one silence;
- the relay refuses what that computer sends because their clocks disagree, which is said at once;
- no backup has been made for two days, or ever;
- the relay cannot write its file, or cannot delete what it should no longer keep.

It goes by itself once the trouble does, if Kinvue is open: within the hour, or within a day where
it was only the backups. **Nobody is told until
someone opens Kinvue there**, and nothing is emailed or sent to a phone. If you run the relay from
somewhere else, use the command below for an alert of your own.

```bash
node main.js status
```

It is run as the relay's own user, with the variables the relay is started with, and says whether
one is running and answers, whether its file can be read and there is room to write another, when
it was last backed up, and whether its certificate, if it has one of its own, runs out within a week. It exits with 1 if
anything is wrong, so a timer can run it and tell you. It looks at the relay from the same
machine, so it cannot say whether the check-in computer reaches it. Nor does it see that deleting
old data failed for a reason of its own: that goes to the relay's standard error and to the
dashboard. **Each run leaves one line in the relay's log**, a `401` for `GET /v1/standing`: it asks
without a key, as a stranger would, and is refused. Leave that line out of any alert on the log.

**If you back the relay up another way**, such as with copies of the whole server, the relay does
not know, and the dashboard goes on saying that there is no backup. Have whatever makes them say so
after each one, as the relay's own user. The file holds the time in milliseconds:

```bash
echo "{\"madeAt\": $(date +%s)000}" > "$KINVUE_RELAY_DATA.backup"
```

Write it only once the backup is known to have worked, since nothing else is checked. What is below
about restoring only the newest is then yours to see to.

#### Backing the relay up (KV-359)

If the relay's file is lost and the check-in computer is not, sharing can go on without a backup:
start the relay with no file and enter its new token there, and that computer puts every phone back
without pairing again (KV-363). A backup saves the token. It also keeps what only the relay has:
when each phone fetched, who was removed but whose phone has not heard yet, and that a recovery
card was used. If the check-in computer is lost as well, a backup is the only way the recovery card
goes on working. **After a break-in, do not restore one**, but for the one case in
[`relay/RUNNING.md`](relay/RUNNING.md#restoring-a-backup-instead).

Every command here is run as the relay's own user, with `KINVUE_RELAY_DATA` and the two backup
variables set.

**Once, make the key:**

```bash
node main.js backup-key
```

It prints a **restore key**, once. Keep that somewhere other than the server, such as a password
manager or on paper: without it no backup opens. The server keeps the other half, which makes
backups and cannot open one. It also puts a file, `kinvue-relay-backups.txt`, in the folder for
backups, so have that folder's disk mounted. No backup is made where that file is not, since the
disk is then most likely not mounted. If you move to another folder, copy that file there. The
command says so if the backups go on the same disk as the server's half of the key.

**Then every day, from cron or a timer:**

```bash
node main.js backup
```

It is safe beside a running relay. Each backup is encrypted and has its date in its name. Once one
is made, the command removes those older than a week, but always leaves the newest three. Give
each relay a folder of its own. It exits with an error, and removes nothing, if it could not make
one; and with an error, with the backup made, if one in the folder is dated later, which means
that the clock is or was wrong. So have the timer tell somebody. It also notes when it was made in
`<data>.backup`, beside the relay's file, which is how the relay and `status` know; if it cannot,
it says so and exits with an error, with the backup made.

- **Keep copies off the server**, on another machine or disk. A backup on the disk that fails is
  no backup. Copy the folder after each backup.
- **Delete those copies after a week too.** A backup keeps what the relay has since let go of,
  such as when check-ins arrived, and an old one is the wrong one to restore.
- **Try one now and then**, on any computer with Node and a copy: `node main.js restore --check`
  asks for the restore key, says what the backup is, and restores nothing.

**To restore**, with the relay stopped:

```bash
node main.js restore
```

- **Only if the relay's file is gone or will not open.** A file that opens is newer than any
  backup. The command never writes over one: move a damaged file away, and keep it.
- **It takes the newest backup it finds**, and says how old it is. Name a file to restore a copy
  from somewhere else.
- **It stops if that may not be the newest**, named or not, and says why: a newer one is there, or
  one that may be newer is damaged, was made with another key, or is dated in the future. A relay
  restored from an older one has forgotten more of who was removed. If a date is wrong, check this
  machine's clock first. `--not-newest` restores it all the same.
- **If a recovery card was in use when it was made**, it stops and asks. A relay started on that
  file ends sharing for everyone once the card's 72 hours are over, even if the card was called
  off since. Ask at the check-in computer, or whoever has the card. Then add
  `--card-was-called-off`, or `--card-still-in-use` if it was not or that computer is gone. If you
  cannot find out and the 72 hours are not over, add `--card-still-in-use` and open Kinvue at the
  check-in computer before they are: it calls the card off again if it was.
- **Then start the relay, and open Kinvue at the check-in computer.** It tells the relay again who
  was approved and removed since, and which card is good, and sends again what phones had not
  collected. Do it soon: until then, someone removed since the backup can fetch what was waiting
  for them, and a card called off since can be used again.
- **On a new server, make its half of the key again** from the restore key you have, so that there
  is still only one to keep: `node main.js backup-key --from-restore-key`. Then set up the timer.
  If someone may have read the old server's files, make a new key instead, with `backup-key`, and
  keep the old restore key for the older backups.
- **What does not come back:** when each phone fetched, since the backup. And someone both
  approved and removed since is unknown to the relay, so their phone is not told that sharing
  ended.

What it keeps, and for how long, is fixed in code — in `core/sync/protocol.ts`, where both
ends of the protocol read it, or in `relay/server.ts` for what only the relay enforces:

| Constant | Where | Value |
|---|---|---|
| `ENVELOPE_RETENTION_MS` | `core/sync/protocol.ts` | 14 days — a sealed envelope not fetched by then is dropped; the check-in device is the outbox (KV-33), and seals one not yet collected again a day before (`RENEW_AFTER_MS`, KV-304) |
| `ACCESS_SHOWN_EVERY_MS` | `app/shared/sharing.ts` | 28 days — how long after the person was last shown who can see their check-ins they are shown again, after a check-in; under the 30 days fetch times are kept (KV-313) |
| `DELIVERY_RETENTION_MS` | `core/sync/protocol.ts` | 30 days — how long a viewer's fetch times are kept, for the person to see when check-ins reached them (KV-31, KV-311) |
| `MAX_WAITING_PER_VIEWER` | `core/sync/protocol.ts` | 256 envelopes in one viewer's mailbox; a post past it writes nothing |
| `MAX_DELIVERIES_KEPT_PER_VIEWER` | `core/sync/protocol.ts` | 256 fetch times per viewer, the newest kept; a fetch is recorded only when it hands over something new (KV-224) |
| `ENROL_TOKEN_TTL_MS` · `PAIRING_TTL_MS` | `core/sync/protocol.ts` | 15 min for the device's token · 10 min for an open pairing |
| `REQUEST_WINDOW_MS` | `core/sync/protocol.ts` | 5 min — how far a signed request's time may be from the relay's |
| `MAX_VIEWERS` | `core/sync/card.ts` | 400 — the most people a relay lets in, all that one use of a recovery card has room to sign for (KV-332) |
| `MAX_VOID_CARDS` | `core/sync/card.ts` | 100 — how many replaced or cancelled recovery cards a relay keeps the check-in device's signature for, the newest, and hands each phone (KV-336) |
| `CARD_WAIT_MS` | `core/sync/card.ts` | 72 hours — from a recovery card's use to every share ending. The relay counts it, and each phone again before it deletes (KV-332) |
| `MAX_FAILED_ATTEMPTS` in `ATTEMPT_WINDOW_MS` | `relay/server.ts` | 10 failures in 10 min from one address at the open routes (the device's token; joining a pairing, and revealing in one), then refused until the window passes. Behind a reverse proxy that is one limit for everyone, unless `KINVUE_RELAY_TRUSTED_PROXY` names it |
| `MAX_ADDRESSES_COUNTED` | `relay/server.ts` | 10000 addresses the attempt ledger counts apart, an IPv6 address by its /64. Past it, a new address is counted with every other new one, as one: bounded memory, fail-closed |
| `MAX_CONNECTIONS` | `relay/server.ts` | 64 open at once |
| `KEEP_BACKUPS_MS` · `KEEP_AT_LEAST` | `relay/backup.ts` | 7 days — how long the relay's own backups are kept, once newer ones are made · 3 — how many of the newest are kept whatever their age (KV-359) |
| `EXPIRE_EVERY_MS` | `relay/server.ts` | 1 hour — how often retention runs |
| `BACKUP_LATE_MS` · `CERTIFICATE_SOON_MS` | `relay/troubles.ts`, `relay/status.ts` | 2 days — without a backup before the household is told · 7 days — what a certificate has left when `status` says so (KV-361) |
| `SILENT_SAID_AFTER_MS` · `SILENT_GAP_MS` · `ASK_TROUBLED_MS` · `ASK_BACKUP_MS` | `app/main/relay-health.ts`, `app/main/outbox-send.ts` | 20 h — how long the relay goes unanswered before the dashboard says so, so that the next day's check-in finds it said · 3 days — how far apart two asks may fail and be one silence · 1 h, and 24 h where it is only the backups — between asking a relay that said something is wrong, with nothing else to ask it (KV-361) |
| `RETRY_FIRST_MS` · `RETRY_MOST_MS` · `ASK_AGAIN_MS` | `app/main/outbox-send.ts` | The check-in device's side (KV-304): 30 s, doubling to 15 min, between tries while the relay does not answer · 5 min between asking what each phone has, while one has not collected something |

---

## Configuration

Everything is env-driven and read in the main process only.

| Variable | Default | Purpose |
|---|---|---|
| `SMARTSPECTRA_API_KEY` | — | SmartSpectra SDK key, **development builds only**. Free from the [Presage portal](https://physiology.presagetech.com/auth/register). Read in `app/main` and never exposed to the renderer. When set, it is used over the key saved on the setup screen. A packaged build ignores it: an installed copy uses only the household's own key, asked for on first run (KV-19). |
| `KINVUE_CAPTURE_SECONDS` | `90` (`DEFAULT_CAPTURE_SECONDS`) | The **longest** a capture runs. A capture ends once every scorable metric has reported, plus `SETTLE_AFTER_COMPLETE_SECONDS`, so this is the ceiling for the run where something is slow, not the length of every capture (KV-63). Clamped to `SHORTEST_USEFUL_SECONDS`–`LONGEST_REASONABLE_SECONDS` (30–180); a value outside that, or one that cannot be read, is replaced and the replacement is printed at startup. The countdown and the sentence under the button both follow it. Generous on purpose: HRV did not arrive at 43s of capture and did at 58s. |
| `KINVUE_LOG_CAPTURE` | unset | Any non-empty value prints how long the camera took to close after each capture — `[capture] camera release: released in 340ms`. That figure is what `DEVICE_RELEASE_TIMEOUT_MS` is guessing at, and #63 is where it gets settled. A release that failed or outran the wait prints whether or not this is set. It also prints, as it happens, what the SDK said was wrong with the shot, how many times and since when, and which line the person was shown (KV-234): the SDK's names and times, never a picture or a reading. |

`app/main/env.ts` loads `.env` into `process.env` at startup, **in development only**,
from the **repo root**, beside `.env.example` — found from the app's own path (`app/`),
not from the folder the app was started in (KV-38). A packaged app reads no `.env` at
all: a dotfile there would be a route into the process that owns the camera and the key
for whatever could write one beside it. An installed copy gets its key from the setup
screen instead (KV-19), and ignores `SMARTSPECTRA_API_KEY` even when it is set in its
environment.

A variable already set in the environment wins over the file. A missing `.env` is normal
— the app starts and asks for a key on its setup screen, and the terminal says where it
looked, so a `.env` in the wrong folder does not pass for none. A `.env` that cannot be
read is reported at startup instead.

**Quote a key containing `#`** (`SMARTSPECTRA_API_KEY="ab#cd"`). Node's `.env` parser
treats an unquoted `#` as the start of a comment and drops the rest of the value
silently, which then looks like a key the SDK rejects.

**The key is deliberately unprefixed.** A `MAIN_VITE_` name would be replaced into
`app/out/main` at build time, which writes the key into a built file in plain text.

There is no environment variable for seeding the demo history. Seeding happens when
someone presses a button on the dashboard — *Seed demo history*, or *Seed the demo again*
on the demo's own days (KV-113) — which is the only way it should be possible to invent
check-ins that did not happen (KV-8).

Tuned constants live in code, not env, because changing one changes what the app
*claims* and should go through review:

| Constant | Where | Default |
|---|---|---|
| `ELEVATED_SEVERITY_THRESHOLD` | `core/scoring` | `0.6` — summed severity at or above this is `elevated` |
| `MIN_CAPTURE_CONFIDENCE` | `core/session/usable.ts` | `0.5` — below this the capture is not scored, and it does not feed the baseline either. Re-exported from `core/scoring`, which is where most callers still import it from |
| `MIN_CAPTURE_SECONDS` | `core/session/usable.ts` | `20` — below this a capture is not scored. The gate is on the *recorded* duration, which excludes camera-open time. **More** load-bearing since captures became adaptive: `SHORTEST_USEFUL_SECONDS` used to make it unreachable by construction, and an early stop is now the one path that can record a duration under it |
| `DEFAULT_CAPTURE_SECONDS` | `core/capture/length.ts` | `90 s` — the **ceiling**, not the duration. A capture ends when every scorable metric has reported; reaching this means one never did. In `core/` so the renderer's countdown, `captureVitals` and the scorer all reference one number. Settable via `KINVUE_CAPTURE_SECONDS` |
| `SETTLE_AFTER_COMPLETE_SECONDS` | `core/capture/length.ts` | `5 s` — how long a capture runs on after the last metric arrives, so the slowest one is not reported on its first and noisiest reading |
| `CAMERA_OPEN_ALLOWANCE_SECONDS` | `core/capture/length.ts` | `10 s` — how much the camera may eat before the first frame. `SHORTEST_USEFUL_SECONDS` is `MIN_CAPTURE_SECONDS` plus this, so no setting can record a duration the scorer rejects |
| `MIN_BASELINE_SESSIONS` | `core/baseline` | `3` — below this the verdict is withheld |
| `BASELINE_WINDOW_SESSIONS` | `core/baseline` | `14` — trailing *usable* sessions in the baseline, however old: no age bound yet (KV-99; the horizon is KV-22) |
| `USUAL_SPAN_NOTE_AFTER_DAYS` | `core/scoring` | `28` days — past this, the dashboard's header says how far back a person's usual reaches, and a card whose usual's newest check-in is older than this says so (KV-154). A presentation choice: it changes whether the line appears, never what is compared or withheld |
| `USUAL_GAPS` | `core/session/gap.ts` | `14` — how many of a person's latest gaps between check-in days say what is usual for them (KV-346) |
| `MIN_USUAL_GAPS` | `core/session/gap.ts` | `6` — below this many gaps, a week of check-in days, nothing is said of how long it has been |
| `ONE_UNUSUAL_IN` | `core/session/gap.ts` | `10` — one gap in this many may be longer than what is called usual, so one long gap does not hide the next |
| `HRV_DROP_FIRES_AT` | `core/scoring/rules.ts` | `0.25` — fractional drop from baseline HRV |
| `DEMO_DAY_CEILING` | `core/seed/persona.ts` | `0.5` — a seeded demo day whose rules reach this is drawn again (KV-101) |
| `PENDING_CAPTURE_TTL_MS` | `core/session/checkin.ts` | `15 min` — past this, a reading is not kept with answers given now: the answers are stored without it, and the card says so (KV-347) |
| `GUIDANCE_PERSIST_MS` | `core/capture/guidance.ts` | `400 ms` — how long a problem must have been reported before the person is told. Another framing problem in between does not count against it, and "fine" takes back as much time as it was reported for (KV-234) |
| `GUIDANCE_OVER_MS` | `core/capture/guidance.ts` | `600 ms` — how long a problem must have gone unreported to be over. Set against a recorded capture, where half a second of another problem swapped the line and swapped it back (KV-234) |
| `SETTLING_PERSIST_MS` | `core/capture/guidance.ts` | `3 s` — how long it must have been reported for exposure advice, which a camera produces on its own while it settles or locks its exposure (KV-1). The longest such burst recorded was 2 s (KV-234). Until then it takes no line down either: framing cannot be judged in the dark |
| `GUIDANCE_REPEAT_MS` | `core/capture/guidance.ts` | `4 s` — a line already on screen is not re-sent more often than this |
| `REPORT_STANDS_MS` | `core/capture/guidance.ts` | `200 ms` — how long one report counts when no other follows, so silence is not taken for a problem that goes on. Time the app itself was held up counts for no more than this either |
| `GUIDANCE_TICK_MS` | `core/capture/guidance.ts` | `100 ms` — how often a line is looked at again when no report comes |
| `FRAME_INTERVAL_MS` | `app/main/frames.ts` | `100 ms` — how often a self-view frame is sent, against the camera's ~30/s |
| `FRAME_WIDTH` | `app/main/frames.ts` | `320 px` — frames are sampled down to this during conversion, not after |
| `DEVICE_RELEASE_TIMEOUT_MS` | `app/main/release.ts` | `2 s` — how long a capture waits for the camera to actually close before dropping its lock. Measured releases on one machine ran 416–593 ms; the bound is unmeasured elsewhere and #63 owns it. Set `KINVUE_LOG_CAPTURE` to see the real figure. |

---

## Data Model

One record per check-in, appended to a JSON file. Sessions are never edited in place. The
same file keeps the people they belong to (KV-18), and what is kept of anyone deleted.

| Type | Notes |
|---|---|
| `Vitals` | `pulseRateBpm`, `breathingRateBrpm`, `hrvRmssdMs`, `hrvSdnnMs`, plus `confidence`, `stable` and `durationSec`. Any metric may be `null`. `confidence` describes the readings actually reported: per metric, the ones the SDK called settled, falling back to all of that metric’s readings when it settled on none. It is `null` when nothing rated the readings at all, and a null withholds the verdict rather than scoring it (KV-12). Once either rate in the capture is rated, each reports its newest reading that carried a confidence of its own, or `null` — an unrated reading cannot ride on another's number (KV-79). HRV neither vouches nor is vouched for: its own rating decides nothing and counts in no average, until HRV ratings have been seen on hardware. |
| `CheckInAnswers` | `mood`, `sleep`, `skippedMeal`, `painReported` (+ optional `painNote`). All four are required: there is no way to say "not asked", so the flow collects all of them or stores nothing. The meal answer is one of two, never both and never neither (`MealAnswer`): a record from before KV-16 has `eatenToday` in place of `skippedMeal`, and is read by the question it was asked, except a seeded one, which is read as the question asked now. |
| `FiredRule` | `id`, `title`, `explanation`, `severity`. One per rule that fired. |
| `Assessment` | `flag`, `firedRules`, `summary`, `baselineSessions`, plus the optional `baselineSeededSessions`, `baselineRefusedSessions`, `baselineSpan`, `uncomparedMetrics`, `withheld` and `rulesVersion`. Written by the scorer. `rulesVersion` says which version of the rules gave the verdict (KV-30); absent on one scored before it, and read as unknown. `baselineSpan` is the `capturedAt` of the oldest and newest check-in the baseline was built from, so a card can say when its usual had gone stale (KV-154). Like `uncomparedMetrics` it is **absent for two different reasons** — with no baseline sessions (only on a verdict that compared nothing, where absence is correct) and on a verdict scored before KV-154 (unknown) — so read it as unknown only where the card compared something. `baselineRefusedSessions` counts the earlier check-ins refused as unusable — the refusals `baselineSessions` excluded, across the whole history (not everything it leaves out: it is also capped at the window) — so a card still learning can say why its count is low (KV-100); absent on a verdict scored before it, and read as unknown. `withheld` says why an `insufficient-signal` verdict was withheld — an unusable capture (which of the four), a baseline still learning, or an uncompared metric — so the card's sentence is composed from a fact rather than re-decided later (KV-138 review); absent on any other verdict and on one scored before it existed. `uncomparedMetrics` lists the metrics measured at the check-in with too few readings of their own to have a usual, each with how many readings it had and how many were needed, and, when it had any, what they averaged; a would-be `normal` with any entry is withheld (KV-87). It is written only when the check-in was compared against a baseline at all, so it is **absent for two different reasons**: on an unusable capture or a baseline still learning, where nothing was compared and absence is correct, and on a verdict scored before KV-87, where absence means unknown. Read it as unknown only on a `normal` or `elevated` verdict. |
| `Person` | `id`, `key`, `name`, `addedAt` (KV-18). `id` is what each real `SessionRecord.personId` names; a record with `seeded: true` is the demo's whatever its `personId` says (`ownerOf`), so days seeded under `demo-margaret` before KV-18 never count in that person's baseline, export or deletion. `key` is a random UUID that tells this person from anyone else on any computer — an id need not, since `demo-margaret` is the same on every install that ever ran the old demo — and a restore matches by it. It leaves the computer only inside that person's own export. `name` is `null` until they are named: a history from before KV-18, someone restored whose name was taken here or does not hold under the name rule, or a name this build could not hold when it read the file. The demo is never a `Person`. |
| `PersonTombstone` | `key`, `id`, `removedAt` (KV-18): what is kept of a person deleted here — no name, nothing of their check-ins — so an export made earlier cannot bring them back. The `id` is there because an export from before keys says only an id; tombstones written before it was added carry none. |
| `SessionRecord` | The above plus `format`, `id`, `personId`, `capturedAt` (UTC), `timeZone`, `datedBy`, `noReading`, and `seeded` for demo history. `noReading` says why there are no vitals where it was not the camera: `offline`, or `expired` for a reading too old to keep beside its answers. `datedBy: 'answers'` says `capturedAt` is when the answers were given, which came too long after the capture to be dated by it (KV-347). `format` is the record format it was written in (KV-30), so a record read somewhere else says how to read it; absent on a record from before it, which is format 1. |

`timeZone` is the IANA zone of the device at capture time, e.g. `Europe/London` — not a
UTC offset, which changes with daylight saving and cannot be applied to another date. It
is what makes "was this today?" answerable for the person who gave the check-in rather
than for whoever is reading it, and it cannot be recovered afterwards, so it is recorded
with the capture. `localDateOf` in `core/session/time.ts` turns it into a local day, and
answers `null` for a record written before this existed rather than guessing. The writing
end follows the same rule: `app/main/device.ts` records no zone at all when the device
cannot establish one, rather than the `UTC` that `Intl` falls back to.

---

## Privacy

This is part of the product, not a disclaimer. The population is elderly and the data is
physiological, so the design commits to the following and the code is arranged to make
them checkable:

- **No raw video is stored or transmitted.** Frames go from the camera into the SDK and
  are reduced to a handful of numbers. Nothing writes footage to disk. While a capture is
  running they also cross the preload bridge as small JPEGs so the person can see their
  own framing — held only long enough to draw, never saved, and never sent anywhere else.
- **No backend of ours.** Sessions are written and read locally. The one place the app
  speaks to besides Presage is the household's own relay, and only once someone sets
  sharing up; check-ins go there only for a phone the cared-for person approved, sealed so
  that only that phone can open them (below). The renderer's CSP is `default-src 'self'`, so
  the UI cannot load or call out to a remote origin even by accident. The routes past a
  CSP that were measured to reach the network from the page, WebRTC and DNS prefetch, are
  closed in the main process, and measured closed (KV-294). That is every route tried, not
  every route there is: one nobody has found yet is not covered, nor was a proxy set for
  the whole system measured (ARCHITECTURE.md, T8).
- **The SDK itself contacts Presage during a capture, and a capture cannot run without
  it.** Measured, not assumed, with the SDK's own telemetry switched off. What goes out
  is a licence meter — session times and, per metric, how many measurements were taken —
  established from the runtime's own schema and matched by the traffic volume, not by
  decrypting it (KV-65). The video is not being uploaded. The person measured is told so
  on screen, where a reading is started and while the camera runs, and whoever registers
  the key is told with the key (KV-232). This app is not offline and does not claim to
  be. Details and the remaining gap are under Architecture & Flow.
- **The API key stays in the main process.** The preload surface exposes named calls only
  — no generic `invoke(channel, ...)` — so a compromised renderer cannot read it. The
  page can hand main a new key and ask where the key stands; it is never given the key.
- **The household's key is its own, and kept encrypted** (KV-19). An installed copy asks
  for a SmartSpectra key on first run — free to register — and keeps it in
  `userData\api-key.json`, encrypted with the computer's key like the history, or
  unencrypted, and said so, where there is no key store. No key ships in the installer.
  The cost, stated in ARCHITECTURE.md: the vendor's licence meter now arrives under the
  household's own registration, so it can tie when check-ins happen to that account.
- **Session data is local**, under Electron's `userData`, and `.gitignore` covers
  `sessions/` and video files so a check-in cannot be committed by accident. On Linux and
  macOS the history, a history set aside, and the key file are readable by their own user
  only (`0o600`, KV-257); on Windows that is down to the profile folder they sit in.
- **Names are kept with the check-ins, and nowhere else** (KV-18). A name is given on
  the setup screen, or when someone is added or renamed from the dashboard, and kept in
  the same file, encrypted with it. Each person also has a random key that tells them from
  anyone else on any computer. Both leave this computer only inside that person's own
  export — which is what lets a restore put them back as themselves — and never in a
  share.
- **The history is encrypted with this computer's key, where it has one** (KV-175):
  Windows's DPAPI, the macOS Keychain, or a Linux desktop keyring, through Electron's
  `safeStorage`. A copied file, a backup or a sync client's copy opened under another
  account or on another machine, and what a deletion leaves on disk, are ciphertext. It
  does **not** protect against anyone signed in as the same account, or malware running as
  them: the operating system opens it for whoever is signed in. Where the computer offers
  no key store (Linux without a keyring), the history stays unencrypted, and the dashboard
  says so. A plain history is encrypted within seconds of the first start, once the
  operating system's key is safely on disk — never before, so a crash in between cannot
  leave a history sealed with a key that is gone; until then the dashboard says it is not
  yet encrypted. A check-in finished inside those seconds is written plain first, and its
  blocks stay on the disk like any deletion's. On Windows that key is kept, protected by
  DPAPI, in the app's own `Local State` file beside the history: a backup of
  `sessions.json` without it cannot be opened, even on the same account. A history that
  will not open says which of two things is wrong: the key store is not available just
  now (it may be locked; unlock it, then close Kinvue and open it again), or the key that
  sealed it is not this account's — then, and only then, *Start a new history* is offered,
  keeping the old file.
- **A history is kept until the person deletes it, and they can.** There is no automatic
  retention window. At the foot of the dashboard, for the person shown, someone can export
  their history, restore an export, delete one check-in, every check-in before a date, or
  all of that person's check-ins (KV-21), and delete the person themselves (KV-18). Each of
  these is one person's, never the household's: in a household, an export of one person
  is not a backup of the others, so each is exported on their own:
  - **An export can be protected with a passphrase** (KV-175): scrypt, then AES-256-GCM.
    Forget it, and that copy cannot be opened; the history on the device is unaffected.
    The suggested name ends `-protected.json`, so it can be told from a plain one.
    **Without one, an export is that person's whole history in plain JSON** — every
    check-in of theirs, pain notes included, readable wherever it is saved — and the screen
    says so. It also shows
    when the last one was made. Demo days are not exported.
  - **Restoring writes everything it accepts, or nothing, and never deletes.** Every
    check-in in the file is checked first; one this app cannot read refuses the file, and
    nothing changes. A restore only adds: deleting is always the person's own action.
  - **A restore goes back into whoever the file says it is,** matched by their key, never
    by whoever is shown (KV-18). Someone not on this computer is added with it, under
    the file's name — or with none, to be named afterwards, when that name is already used
    here or does not hold under the name rule as it is stored (too long, an invisible
    character or a joiner at either end, or not trimmed and in Unicode NFC as names are
    kept). Someone deleted here is refused.
    An export made before keys existed can only say an id, which two households may share,
    so when someone here has that id the screen asks whose it is before anything is
    written.
  - **Deleting cannot be undone, not even by restoring an export.** A deleted check-in is
    removed from the store, and a small note of which one and when is kept — no reading, no
    answer, no note — so an export made earlier cannot bring it back (nor, once sharing
    exists, a caregiver's copy). That note survives deleting everything. Verdicts on other
    cards are not rescored.
  - **Deleting a person deletes them, and they stay deleted** (KV-18). Their name, every
    check-in, and when they were last exported go in one write. What is kept is a note of
    their key, their id and when — no name, no readings — so restoring an export of them
    is refused; and, as for any deleted check-in, a note of each of theirs, which carries
    their id too. The demo, which has
    none of these, can be seeded again.
  - **"Deleted" means gone from the app, not from the disk.** The old file's blocks are
    released, not overwritten — ciphertext where the history is encrypted, plain where it
    is not — and the operating system's own backups (File History, Time Machine, a sync
    client) keep what they kept: restoring `sessions.json` from one brings deleted
    check-ins back. Encryption at rest does not change that: a backup restored under the
    same account opens as the app does.
- **On a shared computer, give the person their own account.** Nothing in this app can
  tell who is at the keyboard: anyone signed in as the same user can read, export or
  delete the history, and encryption at rest (KV-175) does not change that, since the
  operating system opens it for whoever is signed in. A separate account is the boundary.
  That holds inside a household too (KV-18): several people on one account share one
  history file, and each can see, export or delete the others' check-ins. Who is taking a
  reading is asked, not detected — a reading taken under the wrong name is deleted, not
  moved: moving it would change two baselines and every verdict already compared against
  them, without a sign on any card that it had (ARCHITECTURE.md).
- **Opt-in by design.** Capture runs only when someone presses the button. There is no
  background monitoring and no always-on camera.
- **Sharing sends each approved phone its check-ins, sealed to it, through the
  household's own relay** (KV-298, KV-304; #40, #41). Under *Sharing check-ins* on the
  dashboard, someone can point this computer at the household's own relay, enrol it there
  with a one-time token from whoever runs it, and pair a phone by a code compared on both
  screens. Until then the app never contacts a relay. Once it is set up, what goes to the
  relay is:
  - **the one-time enrolment token and this computer's public keys**, at enrolment, and
    every request after it signed with them;
  - **a pairing opened, settled or closed**: when, and this computer's half of the code.
    Back come the phone's public keys and its half of the code.
  - **the pairing asked about every 3 seconds** while it is open, until it is confirmed,
    closed or ends;
  - **asking where things stand**: whether the relay knows this computer, which viewers it
    holds, and when it gave each phone something new. However often the page asks, main
    lets ten requests go at once and then one a second, for each of a pairing, removals and
    the rest.
  - **a viewer removed** (KV-300): their public key, so the relay ends their share, with
    this computer's signature that it ended, for their phone to check (KV-317), and then, if the relay says it holds no such viewer, its list of viewers is asked to be
    sure.
  - **each check-in, for each phone it is sent to** (KV-304), once it is saved: one
    envelope per phone, signed by this computer and sealed to that phone's key, which the
    relay cannot open. What the relay sees is which phone it is for, its number in that
    phone's stream, its size and when it came. Check-ins and deletions are padded to the
    same size, so the size does not say which it is; a message sent when no check-in was
    taken may. Every few minutes while a phone has not
    collected something, the relay is asked what each phone has; an envelope a phone has
    not collected in thirteen days is sealed again and sent again, so it does not expire
    at the relay, and that shows in the phone's access history as a new delivery.

  **What is inside an envelope** is the check-in as #37's tables let it leave for that
  phone (`core/share`): when it was taken and in which time zone, the readings and how
  confident the capture was, the answers, the verdict and the rules that fired with their
  explanations, and the counts the baseline rests on. The person's id is replaced by the
  share's own; their name, HRV's SDNN and anything marked as the demo never leave; **the
  pain note only to a phone the person chose to give it**. Nothing from before the date
  the approval showed is sent, nor anything to a phone not confirmed or being removed. The
  viewer's name is kept on this computer only, sealed like the history. The relay is the
  household's own (KV-35); nobody else's sees any of this.

  **Deleting a check-in deletes it on the phones too** (KV-304, KV-325). One deleted here
  before it was ever handed to the relay is taken out of what waits, so no phone learns
  there was one. One handed over already is followed by a signed message saying it was
  deleted, and the phone removes it when it next collects. The relay cannot read that
  message, but whoever runs it may infer a deletion from when it was sent. The caregiver is told that a
  check-in was deleted, not which, when or why. **Until a phone collects, it keeps what it
  had, and one that never does keeps it for good**; what has been seen cannot be unseen.
  The confirmation says so and names the phones, and the history section says which have
  said they deleted it. Starting a new history deletes nothing on a phone.

  **What waits is kept here, sealed, until collected.** Each phone's check-ins wait in an
  outbox on this computer, sealed under the operating system's key like the history, until
  the relay says that phone has them; then they go. With the relay unreachable, nothing is
  lost and nothing waits on it: the check-in is saved as always, and sent once the relay
  answers. Under the latest check-in, the dashboard says whether each phone has it, and
  why not, when the relay will not take a phone's check-ins (its mailbox full, say).

  **When each phone fetched check-ins is shown to the person** (KV-311), under each name in
  *Who has access*: the last time, and each time in the last 30 days. It comes from the
  relay's own record, not from the phone, so a phone cannot leave itself out. It is not
  how often anyone opened the app, which nothing here can see; a time can be for check-ins
  the phone already had, or a little off; and someone who runs the relay could change what
  it says about them. When the relay does not say, the screen says it is not known.

  **And they are shown it without asking** (KV-313): every four weeks, once a check-in has
  been saved, the person sees who can see their check-ins, when each phone last fetched
  them, and a way to remove each one. It never holds up the check-in. Kinvue cannot tell
  who closes it, so the sharing section says when it was last shown and when it will be
  next. That date is kept on this computer, sealed like the history, and sent nowhere.

  Three steps are confirmed in a window the main process draws, which the page cannot
  answer (KV-296, KV-300): keeping a relay, approving a viewer, and removing one (or taking
  one off the list without the relay). Approving is the cared-for person's decision, made
  at this computer. One screen shows them, before anything is kept, what the viewer will
  see, whether the pain note is shared (off unless chosen; if so, any already written in
  the history they are given are too), and the date the viewer's history would reach back
  to. From then on the question about pain names whoever will be able to read the note,
  above the box it is written in, and says, shared or not, that anyone who looks at the
  check-ins on this computer can read it (KV-355).
  Main's window states that date again, from its own reading of the history, and the
  date is kept with the viewer (KV-302), so what is sent to them later never reaches
  further back, whatever happens to the history meanwhile. Their phone cannot add itself.

  **Removing someone** (KV-300, #45) is done from the same list, by the cared-for
  person, and needs nobody else's sign-off. From the moment it is confirmed nothing more
  is sealed to that viewer, even before the relay has answered; the relay then deletes
  what is waiting for them and tells their phone only that sharing has ended. What their
  phone already holds is deleted the next time it connects, and a phone that never
  connects again keeps it: removal cannot reach into a device that stays away. This
  computer signs that sharing ended, and the phone deletes on that signature, never on the
  relay's word (KV-317): so whoever runs the relay cannot wipe a phone by saying it, and
  one who keeps the signature back can leave a removed phone holding what it had. If the
  relay has not ended the share, the viewer is listed as *being removed*, never as gone,
  and the relay is asked again each time sharing is opened. If the relay is gone for good,
  someone being removed can be taken off the list without it, confirmed in the same kind
  of window, which says what that leaves. Removing works whatever step sharing is at,
  including where it is no longer offered.

  This computer keeps the key of each phone taken off the list, for good, with no name or
  date, and whether the relay said that it ended their share (KV-351). A relay restored from
  an older backup would have them as a viewer again, and with their key this computer has it
  end their share again. It does so the next time it asks the relay: as it starts, at a
  check-in, or when the list or the relay's address changes. If the relay does not say that it
  did, it is asked again soon. Someone the backup is too old to know is put back in the same
  way, without pairing again.

  It does the same for the recovery card, below, and for that keeps the public key of the card
  made last and of each one before it, for good, never a code (KV-352). The card on paper goes on
  working, and one that was replaced or cancelled does not start again. If the card had been
  used and the relay has forgotten that, the note under Sharing says so. One case it cannot
  stop: a backup from while a card was in use, restored after its 72 hours, ends sharing even if
  that card had been cancelled since. So a relay is only ever restored from its newest backup.

  **If this computer is lost, stolen or broken** (KV-340, #45), a recovery card kept on
  paper ends sharing without it. It is made here, by the cared-for person, and
  shown once, in a window of its own, to print or copy by hand: this computer keeps no
  copy, though a printer or its queue may. If one is used, sharing ends for everyone 72 hours
  later unless it is cancelled at this computer, whose dashboard says so at the top. Each
  caregiver's phone says when it will end, or that it was called off, once it is opened
  and reaches the relay (KV-344).

  **To use a card** (KV-342), install Kinvue on any computer. *Use a recovery card* is on its
  first screen, and under Sharing on one already set up. Type the code and the relay's
  address off the card. It says how many phones have access, and since when, and ends sharing
  only once that is confirmed. It cannot say whose they are, since the relay knows no names.
  Nothing else has to be set up there, and nothing of the card is kept. Once sharing has
  ended, the old computer, if it still works, says so, and the list of who had access can be
  cleared before it is enrolled again.

  **If this computer can no longer open its sharing keys** (KV-357), as after a password reset
  that loses the key they are sealed with, or where Kinvue's files were copied from another
  computer, nothing is sent from it and nobody can be removed at it. Sharing says so, and offers
  to *start again*: once confirmed in a window of main's own, the keys, the list of who has
  access, the relay's address and the outbox are set aside, never deleted, in a folder beside
  the history, `sharing-set-aside-<date>`, and sharing is set up from the beginning. If they
  cannot all be moved, they are all put back.
  **It ends nobody's sharing.** Phones from before keep the check-ins on them, and can collect
  what still waits at the relay, until the recovery card ends that; it can be used at this same
  computer. The relay has one check-in computer, so it gives this one no token until the card's
  72 hours are over. With no card, whoever runs the relay stops it, removes its data file and
  starts it again; the phones from before are then never told that sharing ended. A history that
  will not open is started again on its own, first. On a Mac keys lost this way look the same as
  a key store that is locked, so starting again is not offered there.

  One limit, said on the screen too: **sharing is offered only where one person takes
  readings.** Anyone else who uses the computer can still approve or remove a phone,
  until there is a lock of each person's own (T2). Removing stays possible where sharing
  is no longer offered, so a viewer can always be taken away.

These describe the app **as it is today**. Since KV-304 check-ins leave this computer for
the phones the person approved; the decisions behind what leaves, and how, are in
*Planning for remote access* in `ARCHITECTURE.md`. A phone lost and never removed goes on
being sent to: what waits for it grows here until it is removed. The dashboard names it as
not having collected the latest, and *Who has access* says when it last fetched anything.

---

## Conventions & Workflow

Branches + PRs only, never commit to `main` (the initial scaffold commit aside). Merging
is squash-only and a merged branch is deleted, both set on the repository; `main` itself
is not protected yet and Dependabot's security alerts are off, so nothing but habit stops
a push to it (KV-54).

- **Tickets** are GitHub issues, and a ticket's `KV-##` number *is* its issue number —
  KV-25 is #25. Issues and pull requests share GitHub's number sequence, so a number taken
  by a PR simply has no ticket.
- **Phases** are GitHub milestones. Labels carry the area (`vitals`, `scoring`, `ui`,
  `docs`, `ci`, `chore`, and `bug` for a `fix/` branch) and the kind of work (`remote`,
  `decision`, `privacy`, `security`). `backlog` marks a ticket whose phase has not
  started; `dormant` marks one shut on purpose — read it before reopening.
- **New tickets** take the shape of the issue forms: *Ticket* for work, *Decision* for a
  judgement call, which closes when `ARCHITECTURE.md` records the outcome rather than when
  code merges. The forms are the default, not a gate — blank issues stay enabled, and a
  ticket filed with `gh` or the API skips the forms whatever that setting says, so it
  follows the same sections by hand. A title filed as `KV-##: …` has its number filled in
  on open (`.github/workflows/issue-number.yml`).
- **Branch naming**: `category/KV-##-short-description`. Categories in use: `vitals`,
  `scoring`, `ui`, `docs`, `ci`, `chore`, `fix`, `security`, `remote`.
- **PR title**: `type(scope): KV-## description`.
- **PR body** carries a bare `Closes #<issue-number>`. `KV-##` alone is plain text to
  GitHub and closes nothing.
- **PRs** use the template (`.github/pull_request_template.md`). One ticket ≈ one PR.
- **CI** (`.github/workflows/ci.yml`) runs on every PR: lint, typecheck, test, build,
  and the caregiver's Android app compiled, its Java tested, and what it asks for and lets
  in compared with `caregiver/android/app/merged.txt` (KV-327). The app also runs on two
  emulators, Android 11 and 17, with its tests beside it (KV-329): on main always, and on a PR that
  changes `caregiver/`, Capacitor in the lockfile or the workflow (`caregiver/android/changed.sh`).
  There it is also signed with a throwaway key, opened and updated, as a family's would be
  (`caregiver/android/updates.sh`, KV-367).
- **Dependabot** (`.github/dependabot.yml`) opens dependency PRs — weekly for npm, with
  minor and patch bumps grouped into one. They are the one exception to the ticket,
  branch-naming and PR-title rules: no KV number and no `Closes` line. Major versions,
  Electron, `@smartspectra/*` and `@types/node` each arrive in their own PR — except
  `@types/node` majors, which never arrive: it is held to the Node major Electron ships and
  moved by hand, and a minor past the one Electron vendors fails `tests/pins.test.ts`
  (KV-159). Close the minor PR with `@dependabot ignore this minor version` until an
  Electron bump catches up. That ignore is permanent, so when `TYPES_NODE_MINOR` moves,
  comment `@dependabot unignore @types/node`; `@dependabot show @types/node ignore
  conditions` lists what is held back, when a bump never arrives (see the comment in
  `dependabot.yml`).
- **Known security problems are looked for each Monday** (KV-375;
  `.github/workflows/known-problems.yml`), and on a PR or a push to `main` that changes the
  lockfile. A failed run names each package and problem. Update the package within the major
  in use: `npm audit fix`, or a PR for what we name ourselves. If nothing fixes it, read the
  problem and find out what the package does here. If that makes it harmless, add its number
  to `JUDGED` in `scripts/known-problems.ts`, with the reason if the package is new there; if
  not, that is a ticket. On a Dependabot PR that takes a PR of your own, and the problem may
  be one published since, and not its doing. The rest of CI does not ask, or every open PR
  would be red for something published that day. `node scripts/known-problems.ts` runs it
  here. GitHub stops a schedule in a public repository after 60 days with no activity, and
  says so by mail.
- **No package runs a script when it is installed** (KV-147; `.npmrc`). When a new package or a
  bump brings one, runs it by another command, or changes koffi's at all,
  `tests/install-scripts.test.ts` fails: read the script, and write it into the list there with
  why the package works without it. On a Dependabot PR that takes a PR of your own. If it does not
  work without, `ARCHITECTURE.md` says how to run that one alone. A `pre…` or `post…` script in a
  `package.json` of ours would not run either.
- **A red Capacitor bump from Dependabot is a notice, not a PR to fix** (KV-327).
  `caregiver/tests/shell.test.ts` fails when the new release builds with other versions than
  `caregiver/android/variables.gradle` and `caregiver/android/build.gradle` have, and
  Dependabot edits neither. Open a ticket, and in its PR bump both packages, copy the versions
  from the new `@capacitor/android/capacitor/build.gradle`, move `androidx.test:runner` in
  `caregiver/android/app/build.gradle` if it has a newer release, which nothing else does
  (KV-329), read what else that test says has changed, and try the app on a phone. Dependabot
  closes its own PR once main has the new version. A green one is tried on a phone too, before
  it is merged.
- **A green Dependabot PR has not been run.** Dependabot PRs skip the template's *Ran the
  app* box. CI launches Electron only when a PR moves it, the SDK or koffi beneath the SDK
  in the lockfile, in the *Electron or SDK bump boots* job (KV-127). That job lists what
  moved, reports the Node and Chromium the old and new Electron vendor, from their `DEPS`,
  and says which level below applies. It fails when that Node is not the one
  `tests/pins.test.ts` records, when the binary it booted is not the pinned one, and when
  the SDK's native runtime does not load under it. It runs on Linux, with no window, no
  camera and no key. So it does not prove that the window draws, that the Windows runtime
  the app ships with loads, or that a capture works. **An Electron bump is always
  launched before merging** (KV-145), **and `node app/scripts/page-network.ts` run on it**
  (KV-294), which fails if the page reaches the network by any route it tries: what keeps
  them closed is Chromium's behaviour, which a bump can change. Launch it from a separate worktree: the key comes
  from `.env`, which is loaded from the working directory and is untracked, so a worktree
  has none, and `--user-data-dir` moves only the store — a launch from your own checkout
  would find the key, and *Take a reading* would start a real capture.

  ```bash
  git fetch origin pull/<PR number>/head:check-<PR number>
  git worktree add ../kinvue-check check-<PR number>
  cd ../kinvue-check
  npm ci
  npx electron --version
  ELECTRON_RUN_AS_NODE=1 npx electron -p "[process.versions.node, process.versions.chrome].join(' ')"
  npm run dev -- -- --user-data-dir="<a scratch folder>"
  ```

  The block is bash. In PowerShell, the version line is:

  ```powershell
  $env:ELECTRON_RUN_AS_NODE = '1'; npx electron -p "[process.versions.node, process.versions.chrome].join(' ')"; Remove-Item Env:ELECTRON_RUN_AS_NODE
  ```

  `npx electron --version` fetches the Electron binary, which this version downloads on
  first use rather than at install; without it the launch fails with "Electron
  uninstall". The next line prints the Node and Chromium that binary vendors — read from
  the artifact that ships, not from the build recipe (review of #153). Run it in your own
  checkout too, for the version being replaced. Electron's `DEPS` at the two tags
  (`https://github.com/electron/electron/blob/v<version>/DEPS`, `node_version` and
  `chromium_version`) should agree, and is a cross-check before installing anything.

  **If the Node is not `TYPES_NODE_MAJOR`.`TYPES_NODE_MINOR` in `tests/pins.test.ts`, close
  the PR** and replace it with a hand-written one carrying the bump and the new constants
  together, `TYPES_NODE_READ_FROM` included (KV-159): nothing may be pushed to a Dependabot
  PR, and merged as it is the constants go stale with nothing failing. A test fails on its
  own when Electron's declared `@types/node` floor passes the ceiling; a Node that moved
  under it is caught only here.

  How much more the launch needs depends on whether that Node and Chromium moved — not on
  whether Electron changed, which a patch always does:
  - **Both unchanged**: the launch above, **with no API key**, against an empty scratch
    store. Check that the window appears on its own and already drawn; that the SDK's
    native runtime loaded (the main bundle loads it at startup, so the window appearing
    is the proof); that *Seed demo history* renders; and that *Take a reading* reaches
    **"Before the first reading"**, which asks for the key. Put both versions, old and new,
    in the PR.
  - **Either changed, or a minor or major release**: all of that, **plus a real capture**
    with a key. A launch proves the SDK loads; only a capture calls into it and carries
    frames through to the preview the renderer draws. And `npm run dist`, which checks the
    fuses of the app it packs, with that app opened on a scratch folder (*Building the
    Windows installer*, above).

  Afterwards, `git worktree remove ../kinvue-check`, `git branch -D check-<PR number>`,
  and delete the scratch folder.

  An SDK bump always needs a real capture, checked for new network behaviour against the
  privacy claims above, whatever the version. So does a koffi bump, which the SDK takes
  as a range: it carries every call into the runtime, and only a capture makes one. Why
  each level is enough, and what would make the lighter one stop being enough, is in
  `ARCHITECTURE.md`. The job's summary gives the `DEPS` comparison; the binary is still
  what ships, so read it there too, as above.

  A Dependabot bump that raises a dependency's Node floor fails `tests/pins.test.ts`,
  which holds `engines.node` exactly equal to what the toolchain supports. It cannot be
  fixed in place: close it and open one PR carrying the bump and the new floor together
  (#119 → KV-148).

  Electron and the SDK are pinned to exact versions in `app/package.json` so that npm will
  not pick up a new one on its own: a caret would let `npm update` move one inside
  lockfile churn, with none of those checks (KV-131). A test fails if a pin is relaxed.
  Four are pinned, each because its risk is one CI cannot see: Electron and the SDK, a
  native ABI and a network surface; electron-builder, an installer CI never builds
  (KV-19); and libsodium, which holds the device's keys while it signs and seals, where
  the test vectors prove the bytes but not what else a release does with the keys
  (KV-231). Each arrives in a Dependabot PR of its own; libsodium's moves its two
  packages, `libsodium-wrappers` and the `libsodium` build under it, both pinned to one
  version. Read a libsodium bump's release notes before merging it.

  Two things about Dependabot since the workspaces (KV-229). Its PR for a pinned package
  writes the pin exactly in `app/package.json` and as a caret (`^45.2.3`) in the
  lockfile's copy of that manifest; the test takes that, since the copy pins nothing, and
  the next `npm install` on `main` writes it back to the pin — expect that one line in
  whichever PR runs it. And esbuild is held to the range Vite names
  (`dependabot.yml`'s `ignore`): past it, npm installs the relay and the caregiver's client
  a copy each (KV-387). The rule is raised or removed when Vite moves, and a test fails to
  say so.

---

## Known Limitations / Gotchas

- **The SDK is validated in exactly one setting (KV-1).** One machine, one room. Real
  captures corrected several assumptions the reduction was first written on — see
  `ARCHITECTURE.md` and the `Vitals` row under *Data Model* for what it does now — and
  everything the scorer believes about what the SDK reports still rests on that setting.
  **HRV is the thinnest part of it.** HRV entries do arrive in the stream (30 in the first
  real capture), but an HRV reading reaching the record is rare: it arrived in one capture
  of eight counted in `core/capture/length.ts`, and in none of the five KV-87 was scored
  against. Whether an HRV reading ever carries a confidence of its own has not been seen
  (KV-79).
- **Signal quality depends on lighting and framing.** This is the SDK's constraint, not
  ours, and it is the most likely way a capture fails. Test in the actual room,
  early.
- **The demo persona's history is invented** (`core/seed/persona.ts`). A baseline needs
  weeks of check-ins and a new install has none, so a seeded fortnight is how the
  dashboard can be developed and shown with a baseline behind it. Each seeded day is scored
  when it is shown, against the days before it, as a real check-in is (KV-103) — so the
  fortnight always shows the current scorer's verdicts, and seeded cards leave the
  seeded-usual sentence to real cards compared against them. No seeded day may sum to
  `DEMO_DAY_CEILING` (0.5) or more; one that does is drawn again, so a demo seeded now
  cannot show an amber card by luck of the seed (KV-101). A demo seeded earlier keeps its
  old fortnight. Every seeded record carries
  `seeded: true` and the dashboard labels it. So does anything computed against it:
  `Assessment.baselineSeededSessions` counts the invented sessions behind a comparison, and
  `seededBaselineDisclosure` turns that count into the sentence the card shows wherever a
  verdict — or a fired rule quoting "their usual" — rests on them (KV-53). This is disclosed
  on purpose — in the UI and here. It does not help a real install, which still starts with
  no baseline (KV-17). **Since KV-18 the demo is a person of its own**, shown when
  chosen at the top of the dashboard and never offered a reading, so a real reading is
  never compared with invented days again; cards compared with them before keep their
  sentence.
- **Severity weights are judgement, not evidence.** The numbers in `rules.ts` were chosen
  so that the combination the product exists to catch clears the threshold and a single
  soft signal does not. Answers can clear it on their own — six combinations do, all with
  pain — and one light answer rule, poor sleep, can tip a day the camera already has close
  to the line. Both are decisions, pinned in tests (KV-10, KV-91). On the camera side, no
  single rule flags a day by itself except an HRV drop of half or more; two camera rules
  together can. The arithmetic, and which camera-only days flag, is in `ARCHITECTURE.md`
  and pinned in `core/tests/scoring.test.ts`. None of this is calibrated against outcomes,
  and it should not be presented as if it were (KV-22).
- **A JSON file is the store.** Correct at one small record per person per day, and it
  avoids a native rebuild against Electron's ABI. `SessionStore` in
  `core/session/store.ts` is the seam to swap if that stops being true.
- **A store file that cannot be parsed stops the app, by design.** It is refused rather
  than treated as an empty history, because `append` is read-modify-write and "empty" would
  rename one record over the original. Until a new history is started, no history is shown
  and no check-in can be stored — a missing file and a zero-byte file are both still the
  ordinary first run. The dashboard offers **Start a new history**, which sets the file aside
  beside itself (`sessions.json.unreadable-<date>`) without ever deleting it or overwriting an
  earlier one, and refuses to move a file that has become readable again (KV-98). A history
  written by a newer version of Kinvue is never set aside — the newer version reads it. The
  reasoning is in `ARCHITECTURE.md`.
- **Downgrading strands the history.** The store file's `version` is read, so a build that
  writes version *n* refuses a file written by version *n+1*. Bumping it is a one-way door,
  and there is no migration (KV-30): each record now says its own format as well, and a
  history holding a record in a format this build does not know is refused the same way.
  The file says the oldest version that can hold what is in it (KV-18): 2 with a people
  list, 3 only once someone has been deleted, so a household that never deleted anyone
  can still go back a build. Exports have their own number, and the rule that matters is
  that **a passphrase-protected export's number stays above every plain one**
  (`core/session/protect.ts`): a build that knows no protection then refuses it as newer,
  rather than as no export. Plain exports are at 2 since they carry their person, and
  protected ones moved to 3 to stay above them. The numbers do overlap — protected
  exports said 2 before that, and are still opened — so what tells the two kinds apart is
  the `sealed` field, never the number. Raising the plain export to 3 is not free: the
  protected number has to move above it first.
  An encrypted history (KV-175) cannot be read at all by a build from before it, which
  says so in the same words. And an encrypted history is bound to the account: a new
  profile or another computer cannot open it — an export is the way across.
- **A protected export's file name does not say whose it is** (KV-209). A plain export
  is named for its person — `kinvue-history-Ann-<day>.json`, the name made safe for a file
  name and cut at 60 bytes, or the day alone for someone not yet named. A protected one
  keeps `kinvue-history-<day>-protected.json`: the passphrase covers the name inside the
  file but not the file's own name, so it is left out. Two protected exports on one day
  are therefore offered the same name in the same folder. The save dialog asks before
  replacing a file on every system, and a yes there loses the first export: rename each
  as it is saved. Which person a file holds is inside it (`person.name`).
- **`@smartspectra/node-sdk` depends on all four platform runtimes**, not just the host's
  — install pulls Windows, macOS and both Linux binaries regardless of platform.
- **Windows, macOS (Apple Silicon) and Linux only.** There is no `darwin-x64` runtime, so
  an Intel Mac cannot run the capture.

---

## Where to Look First

- **Understand the app** → this file, then `core/scoring/index.ts` (`scoreSession` is the
  spine) and `core/scoring/rules.ts`.
- **Change what gets flagged** → `core/scoring/rules.ts`. Read *Key Concepts* first.
- **Change what "usual" means** → `core/baseline/index.ts`.
- **Change the capture** → `app/main/vitals.ts` (+ the
  [SDK docs](https://smartspectra.presagetech.com/docs/nodejs.md)).
- **Change the dashboard** → `app/renderer/`.
- **Add an IPC call** → `app/main/index.ts` *and* `app/preload/index.ts` — both, by name.
- **Change what may leave the device** → `core/share/index.ts`, the one function sync will
  send from. Read *Planning for remote access* in `ARCHITECTURE.md` first.
- **Change the relay or its protocol** → `core/sync/protocol.ts` for what both ends agree
  on, `relay/server.ts` for the routes.
- **Change how a check-in or the trend looks** → `ui/`, and it changes on the dashboard and
  the caregiver's phone alike.
- **Change the caregiver's phone screens** → `caregiver/screens/`; `npm run dev -w caregiver`
  serves them to a browser here, beside a running relay.
- **Change what the caregiver's phone app may do** → `caregiver/android/` and
  `caregiver/shell/`. `caregiver/tests/shell.test.ts` lists what it may ask Android for, load
  and depend on, and fails on anything else.
- **Release the caregiver's phone app** → `caregiver/RELEASING.md`, before anything else: the key
  and the first phone each come once.
- **Change what a caregiver's phone does with a check-in** → `caregiver/receive.ts`. Read
  threat T13 in `ARCHITECTURE.md` first.
