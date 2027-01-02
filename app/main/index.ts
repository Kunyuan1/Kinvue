import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  nativeImage,
  net,
  protocol,
  safeStorage,
  session,
  type IpcMainInvokeEvent,
} from "electron";
import { scoreSession } from "@kinvue/core/scoring";
import { createJsonSessionStore, type SessionStore } from "@kinvue/core/session/store";
import { createCheckIn } from "@kinvue/core/session/checkin";
import type { SessionRecord } from "@kinvue/core/session/types";
import { DEMO_PERSON_ID } from "@kinvue/core/session/people";
import { parseCheckInAnswers, parsePersonId } from "@kinvue/core/session/validate";
import {
  chosenFor,
  parseRemoval,
  type Removal,
  type RestoreResult,
  type RestoreStep,
} from "@kinvue/core/session/lifecycle";
import {
  isProtected,
  MIN_PASSPHRASE_LENGTH,
  passphraseLength,
  protect,
} from "@kinvue/core/session/protect";
import { seedDemoHistory } from "@kinvue/core/seed/persona";
import { deviceTimeZone } from "./device";
import { createAdviceFeed } from "./advice-feed";
import { createFrameThrottle, toPreview } from "./frames";
import { createInFlightCapture } from "./in-flight";
import { askedForCaptureLog } from "./release";
import { createValidationLog } from "./validation-log";
import {
  captureLengthLogLine,
  captureSeconds,
  resolveCaptureSeconds,
} from "./capture-length";
import { loadDotEnv } from "./env";
import { exportFileName, readExport } from "./history-file";
import { APP_SCHEME, serveApp } from "./app-protocol";
import { cameraAccess, readWindowsSwitch, type CameraAccess } from "./camera-access";
import { openLink } from "./links";
import { checkKey, createApiKeyStore, keySource, type ApiKeyStore } from "./api-key";
import { createDeviceKeyStore } from "./device-keys";
import { createViewerStore } from "./device-viewers";
import { createOutboxStore } from "./outbox";
import { createOutboxFiller, tellingOnChange } from "./outbox-fill";
import { createOutboxSender, deletedThere, deliveryOf, onPhones } from "./outbox-send";
import { createRelayAddressStore } from "./relay-address";
import { createStartAgain } from "./set-aside";
import { createAccessShownStore } from "./access-shown";
import { createRelayHealth } from "./relay-health";
import { type AskLimit, createAskLimit, OUTBOX_ASKS, PAGE_ASKS } from "./ask-limit";
import { createRelayClient, createRelayTransport } from "./relay-client";
import {
  answerFor,
  confirmationDialog,
  keyEnding,
  waitFor,
  type Answer,
  type Confirm,
} from "./confirmation";
import { openCard } from "./card-window";
import { openUseCard } from "./use-card-window";
import { type Asker, createSharing, type Sharing, type OpenCard } from "./sharing";
import { settleOnce } from "./seal-loop";
import type { KeyStatus, SetKeyResult } from "../shared/api-key";
import { protectedRestores, unconfirmedRestores, type PageEvents } from "./protected-restore";
import { localStateHoldsKey, osCipher, protectionOf } from "./cipher";
import { captureVitals } from "./vitals";
import { ERR_ABORTED, loadFailureMessage, showWhenReady } from "./window-show";
import { resolvedPage } from "./app-page";
import { isTrustedSender, keepToPage } from "./security";
import { bringForward } from "./single-instance";
import { toCaptureReply, type CaptureReply } from "../shared/capture-reply";
import type { Protection } from "../shared/protection";
import { namedResult, shown, type NamedResult, type PeopleNow } from "../shared/people";
import type {
  AccessNow,
  NoteReaders,
  FetchedNow,
  ApproveResult,
  CardNow,
  CardResult,
  CheckInDelivery,
  DeletedThere,
  OnPhones,
  RemoveResult,
  ForgetResult,
  PairingResult,
  PairingShown,
  SetUpResult,
  SharingStatus,
} from "../shared/sharing";
import type { RelayHealthNow } from "../shared/relay-health";

/**
 * In development, `.env` holds the SmartSpectra key, and this loads it into
 * `process.env` before anything reads it: `keySource`, when IPC is registered,
 * which hands the key to `captureVitals` as an argument (KV-19). The key reaches
 * the SDK from the main process, never from the renderer.
 *
 * Development only. A packaged app is started from wherever the shortcut points,
 * so honouring `.env` there would mean the process that owns the camera, the key
 * and the session file loads whatever happens to sit in that directory. A
 * packaged install gets the household's own key from its setup screen instead,
 * and ignores the variable altogether (KV-19).
 */
let envError: unknown = null;
if (!app.isPackaged) {
  try {
    // At the repo root, beside `.env.example`, rather than the working directory:
    // since the split into workspaces (KV-38) `npm run dev` starts the app in
    // `app/`, the app's own path, so `process.cwd()` is no longer the root. That
    // assumes the app's path is `app/` itself; `ELECTRON_ENTRY` pointed at a file
    // would move it, and the line below is what says so.
    const envPath = resolve(app.getAppPath(), "..", ".env");
    // No file is normal and stays quiet on screen: the setup screen asks for the
    // key. Saying where it looked, in the terminal only, keeps a wrong path from
    // passing for no file at all (review of #214).
    if (!loadDotEnv(envPath)) console.info(`No .env at ${envPath}.`);
  } catch (err) {
    // Reported after the app is ready, below: throwing here would exit with no
    // window and no message anywhere but a terminal.
    envError = err;
  }
}

/**
 * Main process: owns the camera, the API key and the session file. The renderer
 * owns none of those and reaches all three over the narrow IPC surface below.
 * The API key in particular never crosses into the renderer.
 */

/**
 * The Electron security baseline (KV-29). Each item is in ARCHITECTURE.md with
 * what it covers and why the rest of Electron's checklist is done or does not
 * apply.
 *
 * Kinvue's own page, the one place the window may be and the only frame IPC
 * answers: the dev server in development, the built `index.html` otherwise,
 * worked out once in `app-page.ts`, where `boot.ts` read it too (review of
 * #295). `createWindow` loads `page.url` itself, so what is loaded and what is
 * checked are one string. A dev address that is not one is reported once the
 * app is ready, like a `.env` that cannot be read, rather than throwing here
 * with no window to say why (review of #169).
 */
const { page, problem: pageProblem } = resolvedPage;

// Everything that must happen before `ready` — the sandbox for every renderer,
// and the `app://` scheme's privileges — is `boot.ts`'s, which runs before this
// file is loaded (review of #193).

// Whatever web contents exist, created now or later: the window stays on
// Kinvue's own page (`keepToPage`), opens nothing new, and embeds nothing.
//
// NOTHING HERE, OR ON ANY WINDOW'S CONTENTS, MAY LOG OR KEEP A NAVIGATION'S URL
// (review of #343). A recovery card typed in reaches main as one, code and all
// (`use-card-window.ts`), so a line that logged it would write the code down.
// `security.test.ts` lists every navigation listener and checks what is logged.
app.on("web-contents-created", (_event, contents) => {
  keepToPage(contents, page);
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-attach-webview", (event) => event.preventDefault());
  // KV-294. WebRTC sends UDP only through a proxy, and there is none, so it sends
  // none: measured from the built page (`scripts/page-network.ts`), a STUN server
  // and a peer at a remote ICE candidate each received UDP from it, past its CSP,
  // which does not govern WebRTC. Its TCP is closed by the resolver rules
  // `boot.ts` sets.
  contents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
});

/**
 * Started again while running (KV-222): `boot.ts` holds the single-instance
 * lock, so the second copy has already left, and this one comes forward.
 *
 * Listened for from the moment this file loads, not once the window is up
 * (review of #246). The lock is held from `boot.ts` on, and a start that
 * stopped partway used to be answered by starting Kinvue again; with the lock
 * that second start leaves, so whatever holds the lock has to be listening. A
 * start that fails outright does not stay to hold it: see the end of this file.
 *
 * `started` is what lets it open a window: true once start-up has made the
 * first one. Until then one is on its way, and making another here would be
 * two windows on one start; after, none left means macOS, where the app
 * outlives its last window, and a new one is what clicking its icon gives.
 */
let started = false;
app.on("second-instance", () => {
  bringForward(BrowserWindow.getAllWindows(), () => {
    if (started) createWindow();
  });
});

/**
 * `ipcMain.handle`, answered only for Kinvue's own page. Every handler goes
 * through this; `app/tests/security.test.ts` fails if one is registered directly.
 * The renderer holds no key and no history, and reaches the camera, the key's
 * use and the store only through these calls, so a frame that is not ours —
 * a subframe, or a window that navigated away — is refused before any of it.
 */
function handle(
  channel: string,
  listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown,
): void {
  // The one registration the IPC guard allows: this is the check (KV-29).
  // eslint-disable-next-line no-restricted-syntax
  ipcMain.handle(channel, (event, ...args: unknown[]) => {
    // The main frame by identity, as Electron advises, not inferred from
    // having no parent — which is true of any web contents' main frame.
    const frame = event.senderFrame;
    const sender =
      frame === null
        ? null
        : { url: frame.url, isMainFrame: frame === event.sender.mainFrame };
    if (!isTrustedSender(sender, page)) {
      throw new Error(`${channel} refused: the call did not come from Kinvue's own page.`);
    }
    return listener(event, ...args);
  });
}

// Under Electron's userData, so real check-ins live outside the repo. The
// repo's .gitignore also covers sessions/ for anyone who points this at ./.
const storePath = (): string =>
  join(app.getPath("userData"), "sessions", "sessions.json");

/** KV-296. Why a key was not kept, from the answer to the question confirming it. */
const KEY_NOT_KEPT: Record<Exclude<Answer, "yes">, "declined" | "unanswered" | "not-shown"> = {
  no: "declined",
  "codes-differ": "declined",
  "timed-out": "unanswered",
  "not-shown": "not-shown",
};

/**
 * KV-296. Asks the person in a dialog this process draws, over the window whose page asked:
 * the page cannot press its buttons, and what it shows is main's own copy of what will be
 * kept (`confirmation.ts`). Refusing is the default. With no window to draw it over, nobody
 * was asked, and it says so (review of #297).
 *
 * It closes itself once `waitFor`'s time is up, as a refusal: sharing's calls queue behind
 * an open question, and one nobody answers (a person who walked away, a box behind another
 * window) must not hold them for ever (review of #297).
 */
const confirmIn =
  (event: IpcMainInvokeEvent): Confirm =>
  async (asked) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (window === null) return "not-shown";
    const wait = waitFor(asked, Date.now());
    if (wait <= 0) return "timed-out";
    const signal = AbortSignal.timeout(wait);
    const shown = confirmationDialog(asked);
    const { response } = await dialog.showMessageBox(window, { ...shown.box, signal });
    return answerFor(shown, response, signal.aborted);
  };

/** KV-340. Opens somewhere to show a recovery card, over the window that asked for one. */
const openCardIn =
  (event: IpcMainInvokeEvent): OpenCard =>
  async () => {
    const window = BrowserWindow.fromWebContents(event.sender);
    return window === null ? null : openCard(window);
  };

function createWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 1100,
    height: 760,
    minWidth: 880,
    show: false,
    backgroundColor: "#0f1115",
    webPreferences: {
      preload: join(__dirname, "../preload/index.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  // Shown on `ready-to-show`, or shortly after the page loads, or after a
  // bounded wait — never left hidden on one event that can be lost (KV-139).
  showWhenReady({
    isDestroyed: () => window.isDestroyed(),
    isVisible: () => window.isVisible(),
    show: () => window.show(),
    onReadyToShow: (listener) => window.once("ready-to-show", listener),
    onFinishLoad: (listener) =>
      window.webContents.once("did-finish-load", listener),
    // Main frame only, and not a navigation that was merely replaced: a
    // subframe or a superseded load is not the page failing.
    onFailLoad: (listener) =>
      window.webContents.on(
        "did-fail-load",
        (_event, errorCode, _description, _url, isMainFrame) => {
          if (isMainFrame && errorCode !== ERR_ABORTED) listener();
        },
      ),
  });

  // A page that cannot load says so, rather than leaving an empty window with
  // no message (KV-139 review) — the way a `.env` that cannot be read does.
  // The resolved page's own URL, not `loadFile`: the checks compare against
  // exactly this string, so the two cannot be built differently (review of #169).
  const loading = window.loadURL(page.url);
  loading.catch((err: unknown) => {
    const message = loadFailureMessage(err);
    if (message !== null && !window.isDestroyed()) {
      dialog.showErrorBox("Kinvue could not load", message);
    }
  });

  return window;
}

function registerIpc(
  store: SessionStore,
  protection: () => Promise<Protection>,
  keys: ApiKeyStore,
  sharing: Sharing,
  // KV-304: the outbox. `changed` fills each viewer's stream and then sends it, started and
  // never waited on, so nothing the person is doing waits for a caregiver's phone.
  outbox: {
    changed: () => void;
    delivery: (personId: string, checkInId: string) => Promise<CheckInDelivery>;
    onPhones: (personId: string, which: Removal) => Promise<OnPhones>;
    deleted: (personId: string) => Promise<DeletedThere>;
    health: () => Promise<RelayHealthNow>;
  },
): void {
  // Which key a capture uses: the stored key in a packaged build, `.env`'s in
  // development when it is a key at all (KV-19). See `keySource`.
  const apiKey = keySource({
    keys,
    packaged: app.isPackaged,
    env: process.env,
    warn: (message) => console.error(message),
  });
  // Holds each capture until its answers arrive; the rules live in core so they
  // are tested. Everything the renderer sends is validated here first.
  const checkIn = createCheckIn({
    store,
    score: scoreSession,
    now: () => new Date(),
    newId: randomUUID,
    // Where the check-in device is, read fresh each capture: a laptop travels.
    // Undefined when the device cannot establish its zone — see device.ts.
    timeZone: deviceTimeZone,
  });

  handle(
    "sessions:list",
    async (_e, personId: unknown): Promise<SessionRecord[]> => {
      const id = parsePersonId(personId);
      if (id === null) throw new Error("sessions:list needs a person id.");
      return await store.list(id);
    },
  );

  // KV-346. So the dashboard says nothing of a long gap that a deleted check-in may have been in.
  handle(
    "sessions:lastDeletedAt",
    async (_e, personId: unknown): Promise<string | null> => {
      const id = parsePersonId(personId);
      if (id === null) throw new Error("sessions:lastDeletedAt needs a person id.");
      return await store.lastDeletedAt(id);
    },
  );

  // The capture currently running, so it can be abandoned. One at a time is
  // already enforced in core/session/checkin.ts, and the slot is claimed only
  // once that lock is taken — see `in-flight.ts` for why the order matters.
  const inFlight = createInFlightCapture();

  handle("checkin:cancel", (): void => {
    inFlight.abort();
  });

  // The renderer counts down and promises a length in its own words, and both
  // have to be the length main will actually run (#63). One number, asked for
  // rather than duplicated.
  handle("capture:seconds", (): number => captureSeconds(process.env));

  // Said once, at startup, rather than per capture: a setting that was not
  // honoured is a fact about this run, and the only other evidence of it is a
  // mismatch between `.env` and a countdown.
  const lengthNotice = captureLengthLogLine(resolveCaptureSeconds(process.env));
  if (lengthNotice !== null) console.warn(lengthNotice);

  handle(
    "checkin:capture",
    async (event, personId: unknown): Promise<CaptureReply> => {
      const id = parsePersonId(personId);
      if (id === null) throw new Error("checkin:capture needs a person id.");
      // Only for someone on this computer's list (KV-18): never the demo, whose
      // days are invented, and never an id the screens made up.
      if (!(await store.people()).some((p) => p.id === id)) {
        throw new Error("checkin:capture is only for someone on this computer's list.");
      }
      const sendFrame = createFrameThrottle();
      const log = askedForCaptureLog(process.env)
        ? createValidationLog(performance.now(), (line) => console.warn(line))
        : null;
      const advice = createAdviceFeed({
        send: (line) => event.sender.send("checkin:guidance", line),
        open: () => !event.sender.isDestroyed(),
        now: () => performance.now(),
        log,
      });
      // Sent once, the first time a frame cannot be converted, so the screen can
      // say the picture is unavailable rather than sit on "starting the camera"
      // for the whole capture.
      let toldNoPreview = false;

      const controller = new AbortController();

      try {
        const capture = checkIn.capture(id, () => {
          // Claimed here, not before the call: `checkIn.capture` refuses a
          // second capture while one is running, and claiming first took the
          // slot from the capture doing the refusing — leaving the running one
          // with nothing able to abort it and the camera on for its full run
          // (KV-76). This callback only runs once the lock is held.
          inFlight.claim(controller);
          return captureVitals({
            apiKey: apiKey.current(),
            durationSec: captureSeconds(process.env),
            signal: controller.signal,
            onProgress: (elapsedSec) => {
              // Progress is best-effort: a closed window must not fail the capture.
              if (!event.sender.isDestroyed()) {
                event.sender.send("checkin:progress", elapsedSec);
              }
            },
            // The mitigation for the likeliest capture failure: bad framing the
            // person cannot see. Best-effort for the same reason as progress.
            onSettling: () => {
              if (!event.sender.isDestroyed()) {
                event.sender.send("checkin:settling");
              }
            },
            onGuidance: advice.offer,
            onValidation: (name) => log?.reported(name, performance.now()),
            // The self-view. Encoded here rather than in the renderer because
            // Electron's own nativeImage does it with no dependency, and because a
            // JPEG a tenth the size of raw pixels is what makes this affordable on
            // a bridge that also carries the check-in itself.
            onFrame: (frame) => {
              if (event.sender.isDestroyed()) return;
              if (!sendFrame(performance.now())) return;

              const preview = toPreview(frame);
              // A format this cannot convert costs the preview and nothing else —
              // but the screen is told, or it waits for a picture that never comes.
              if (preview === null) {
                if (!toldNoPreview) {
                  toldNoPreview = true;
                  event.sender.send("checkin:frame", null);
                }
                return;
              }

              const jpeg = nativeImage
                // A view of the bytes rather than a copy of them: this runs ten
                // times a second beside everything else the loop is doing.
                .createFromBitmap(
                  Buffer.from(
                    preview.data.buffer,
                    preview.data.byteOffset,
                    preview.data.byteLength,
                  ),
                  { width: preview.width, height: preview.height },
                )
                .toJPEG(55);
              // An encoder that produced nothing would render as a broken picture.
              if (jpeg.length === 0) return;
              event.sender.send("checkin:frame", jpeg);
            },
          });
        });
        // A stop resolves as a reply rather than rejecting: Electron logs every
        // handler rejection as a fault, and pressing Stop is not one (KV-89).
        // The preload turns it back into the rejection the screen reads.
        return await toCaptureReply(capture);
      } finally {
        advice.stop();
        // Only when it is still ours: a refused capture must not release the
        // slot belonging to the capture that refused it.
        inFlight.release(controller);
        // Last: nothing that only helps a developer may stand before the release.
        log?.end(performance.now());
      }
    },
  );

  handle(
    "checkin:submit",
    async (
      _e,
      personId: unknown,
      captureId: unknown,
      answers: unknown,
    ): Promise<SessionRecord> => {
      const id = parsePersonId(personId);
      if (id === null) throw new Error("checkin:submit needs a person id.");
      if (typeof captureId !== "string")
        throw new Error("checkin:submit needs a capture id.");
      const parsed = parseCheckInAnswers(answers);
      if (parsed === null)
        throw new Error("checkin:submit received malformed answers.");
      const saved = await checkIn.submit(id, captureId, parsed);
      outbox.changed();
      return saved;
    },
  );

  // KV-98. Only ever on a press, and the store re-checks before it moves
  // anything: a history it can read is left where it is and null comes back.
  handle(
    "sessions:startNewHistory",
    async (): Promise<string | null> => {
      const moved = await store.startNewHistory();
      // The check-ins set aside are not here to send: taken out of what waits, where none
      // was handed to the relay yet (KV-304).
      outbox.changed();
      return moved;
    },
  );

  // KV-21. What a person may do with their own history at their own device:
  // export it, restore it, delete from it. Each is one store write, or none,
  // and every argument is checked here — a path never comes from the renderer,
  // only from a dialog the person answered.
  const historyFilter = { name: "Kinvue check-in history", extensions: ["json"] };
  const personFor = (channel: string, personId: unknown): string => {
    const id = parsePersonId(personId);
    if (id === null) throw new Error(`${channel} needs a person id.`);
    return id;
  };
  // A passphrase is checked here as well as on screen: it is the whole defence
  // of a protected export (KV-175), so main does not take the renderer's word.
  const passphraseFor = (channel: string, passphrase: unknown): string => {
    if (typeof passphrase !== "string" || passphraseLength(passphrase) < MIN_PASSPHRASE_LENGTH) {
      throw new Error(
        `${channel} needs a passphrase of at least ${MIN_PASSPHRASE_LENGTH} characters.`,
      );
    }
    return passphrase;
  };
  // A protected export waiting for its passphrase (KV-175), and the tries at
  // it, one at a time: see `protectedRestores`.
  const waiting = protectedRestores();

  // KV-175. Where the history's protection stands, for the line that says so:
  // what the file on disk is, not what the key is (review of #187). A query, so
  // it changes nothing: the seal is main's own timer's to make.
  handle("store:protection", (): Promise<Protection> => protection());

  // KV-19. Whether Windows lets Kinvue use the camera at all, for the setup
  // screen: said before anyone sits down to a capture that cannot run, not
  // after it fails. Read each time it is asked, so turning a switch on and
  // pressing "Check again" is enough.
  // KV-19. Where the household's key stands, for the setup screen and the
  // dashboard: never the key itself, which the page is not given.
  handle("setup:apiKey", (): KeyStatus => apiKey.status());

  // The key, typed on the setup screen or the dashboard. Checked here as well as
  // there: a line with a label or a break in it is refused before it is kept.
  handle("setup:setApiKey", async (event, typed: unknown): Promise<SetKeyResult> => {
    const key = typeof typed === "string" ? checkKey(typed) : null;
    if (key === null) return { ok: false, why: "not-a-key", status: apiKey.status() };
    if (keys.status() === "locked") return { ok: false, why: "locked", status: "locked" };
    // KV-296. The key decides whose vendor account is told when each reading runs (T10),
    // so a new one is confirmed where the page cannot answer, by the ending of the key
    // checked here and of the one it replaces, not of anything the page shows. The key in
    // use, typed again, changes nobody's account and asks nothing, as the relay kept does
    // (review of #297): a question that only repeats the person teaches a reflexive yes.
    const inUse = apiKey.current();
    if (inUse !== key) {
      const replacing = inUse === null ? null : keyEnding(inUse);
      const answer = await confirmIn(event)({ kind: "key", ending: keyEnding(key), replacing });
      if (answer !== "yes") {
        return { ok: false, why: KEY_NOT_KEPT[answer], status: apiKey.status() };
      }
    }
    await keys.set(key);
    return { ok: true, status: apiKey.status() };
  });

  // The way out of a key store that stays locked (review of #195): the saved
  // key deleted, on the person's press, and asked for again.
  handle("setup:forgetApiKey", async (): Promise<KeyStatus> => {
    await keys.forget();
    return apiKey.status();
  });

  handle(
    "setup:camera",
    (): Promise<CameraAccess> =>
      process.platform === "win32"
        ? cameraAccess(readWindowsSwitch, process.execPath)
        : Promise.resolve("unknown"),
  );
  // Opens Windows's own camera privacy page, from links.ts's fixed list: the
  // page names nothing, and sends no address.
  handle("setup:openCameraSettings", async (): Promise<void> => {
    if (process.platform === "win32") await openLink("cameraSettings");
  });
  // SmartSpectra's registration page, from the same list: a fixed address.
  handle("setup:openKeyRegistration", (): Promise<void> => openLink("keyRegistration"));

  handle(
    "history:lastExported",
    async (_e, personId: unknown): Promise<string | null> =>
      await store.lastExported(personFor("history:lastExported", personId)),
  );

  handle(
    "history:export",
    async (
      event,
      personId: unknown,
      passphrase: unknown,
    ): Promise<{ count: number; protected: boolean } | null> => {
      const id = personFor("history:export", personId);
      // Before any dialog (review of #207): the demo has no key, so it is never
      // exported, and main does not take the screen's word that it is not asked.
      if (id === DEMO_PERSON_ID) {
        throw new Error(
          "history:export: the demo is not a person on the list, and is never exported.",
        );
      }
      // None given: a plain export, as the person chose. One given: protected.
      const secret =
        passphrase === undefined || passphrase === null
          ? null
          : passphraseFor("history:export", passphrase);
      // Whose it is, in the name it suggests (KV-209): two people exported on one
      // day must not be offered one name in one folder.
      const name = (await store.people()).find((p) => p.id === id)?.name ?? null;
      const options = {
        title: "Export check-in history",
        // A suggestion, from when the dialog opened; the person can change it.
        defaultPath: exportFileName(new Date(), name, secret !== null),
        filters: [historyFilter],
        // Windows and macOS ask before replacing a file; Linux only when told to.
        properties: ["showOverwriteConfirmation" as const],
      };
      const window = BrowserWindow.fromWebContents(event.sender);
      const chosen =
        window === null
          ? await dialog.showSaveDialog(options)
          : await dialog.showSaveDialog(window, options);
      if (chosen.canceled || chosen.filePath === undefined) return null;
      // The clock after the dialog, not before (review of #185): opened at 23:58
      // and saved at 00:03, the export is from the day it was saved, and so is
      // the line beside the control. Read then too, so it holds what is there now.
      const now = new Date();
      const file = await store.exportFor(id, now);
      const written = secret === null ? file : await protect(file, secret);
      await writeFile(chosen.filePath, JSON.stringify(written, null, 2), "utf8");
      // Only once the file is written: the line beside the control must not
      // claim an export that did not happen.
      await store.markExported(id, now);
      return { count: file.records.length, protected: secret !== null };
    },
  );

  // An export from before keys, read, waiting for the screen to say whose it is
  // (KV-18). Nothing is written until it does. Held as a protected export is —
  // bound to its page, let go when that page goes (`unconfirmedRestores`,
  // review of #207) — so the renderer never holds the file.
  const unconfirmed = unconfirmedRestores();
  // Every restore, plain or protected, for the page that asked: whose it is is
  // the file's to say, never the screen's (KV-18), so no person is passed.
  const restoring =
    (page: PageEvents) =>
    async (contents: unknown): Promise<RestoreResult> => {
      const result = await store.restore(contents);
      if (!result.ok && result.refusal.kind === "before-keys") unconfirmed.hold(page, contents);
      // A restore can bring check-ins a viewer's share reaches (KV-302, KV-304).
      outbox.changed();
      return result;
    };

  handle(
    "history:restore",
    async (event): Promise<RestoreStep | null> => {
      // A new restore lets go of any file still held, before anything else:
      // a dialog cancelled, or a file that is no export, left one behind
      // (review of #207). The screen offers no second restore while one waits.
      waiting.letGo();
      unconfirmed.letGo();
      const options = {
        title: "Restore check-in history",
        properties: ["openFile" as const],
        filters: [historyFilter],
      };
      const window = BrowserWindow.fromWebContents(event.sender);
      const chosen =
        window === null
          ? await dialog.showOpenDialog(options)
          : await dialog.showOpenDialog(window, options);
      const path = chosen.filePaths[0];
      if (chosen.canceled || path === undefined) return null;
      const file = await readExport(path);
      if (file.kind === "not-an-export") return { ok: false, refusal: { kind: "not-an-export" } };
      if (file.kind === "unopenable") {
        return { ok: false, refusal: { kind: "unopenable", code: file.code } };
      }
      if (isProtected(file.contents)) {
        waiting.hold(event.sender, file.contents);
        return { needsPassphrase: true };
      }
      // The outcome and whose it was, not the merged history: the screen reads
      // the history the way it always does.
      return await restoring(event.sender)(file.contents);
    },
  );

  handle(
    "history:restoreProtected",
    (event, passphrase: unknown): Promise<RestoreResult> => {
      if (typeof passphrase !== "string") {
        throw new Error("history:restoreProtected needs a passphrase.");
      }
      return waiting.unlock(passphrase, restoring(event.sender));
    },
  );

  // The screen's yes to an export from before keys (KV-18): the file read a
  // moment ago, written now.
  handle(
    "history:restoreConfirmed",
    (event): Promise<RestoreResult> =>
      unconfirmed.confirm(event.sender, async (contents) => {
        const result = await store.restore(contents, { confirmed: true });
        outbox.changed();
        return result;
      }),
  );

  handle("history:cancelRestore", (): void => {
    waiting.letGo();
    unconfirmed.letGo();
  });

  handle(
    "history:remove",
    async (_e, personId: unknown, which: unknown): Promise<number> => {
      const id = personFor("history:remove", personId);
      const removal = parseRemoval(which);
      if (removal === null) throw new Error("history:remove received a malformed request.");
      const removed = await store.remove(id, removal, new Date());
      // KV-304, KV-325. A check-in deleted before it was ever handed to the relay is taken
      // out of what waits; one handed over already is followed to the phone by its deletion.
      outbox.changed();
      return removed;
    },
  );

  // KV-18. The people who take readings here, and whether the demo has days to
  // show. Never a key: it tells a person from another across computers, and
  // the screens have no use for it.
  handle("people:list", async (): Promise<PeopleNow> => {
    const { people, demo, checkedIn } = await store.roster();
    return { people: people.map(shown), demo, checkedIn };
  });
  // A name is checked in the store (`checkName`), which is the one place that
  // knows everyone else's; here only that it is text at all.
  const nameFor = (channel: string, typed: unknown): string => {
    if (typeof typed !== "string") throw new Error(`${channel} needs a name.`);
    return typed;
  };
  handle("people:add", async (_e, typed: unknown): Promise<NamedResult> => {
    // As many as the household is (KV-18): who takes each reading is asked at
    // the button, and the dashboard shows whoever is chosen at the top.
    return namedResult(await store.addPerson(nameFor("people:add", typed)));
  });
  handle(
    "people:rename",
    async (_e, personId: unknown, typed: unknown): Promise<NamedResult> =>
      namedResult(
        await store.rename(personFor("people:rename", personId), nameFor("people:rename", typed)),
      ),
  );

  // KV-18. Deleting a person and every check-in of theirs, in one store write
  // that keeps their key so no export brings them back. Never the demo, which
  // is not on the list: its days go as any history's do.
  handle(
    "people:remove",
    async (_e, personId: unknown): Promise<number> => {
      const id = personFor("people:remove", personId);
      // Said for what it is (review of #206).
      if (id === DEMO_PERSON_ID) {
        throw new Error(
          "people:remove: the demo is not a person on the list; its days are deleted as a history.",
        );
      }
      // KV-290. Not while anyone can see their check-ins, or while that cannot be told:
      // removing them here would leave shares nobody's screen can end. Ending a share
      // is #45's, at the relay as well as here, and comes first. Asked and removed in one
      // turn of sharing's queue (review of #291), so no approval lands between the two.
      const removing = await sharing.whileNoViewers(id, () => store.removePerson(id, new Date()));
      if (removing.done) return removing.value;
      if (removing.holds === true) {
        throw new Error(
          "people:remove: someone can see this person's check-ins from this computer. " +
            "Their access has to end first, and nothing has been removed.",
        );
      }
      throw new Error(
        "people:remove: this computer cannot tell who can see this person's check-ins, " +
          "so nothing has been removed.",
      );
    },
  );

  // KV-8. Opt-in, and every record it writes is marked `seeded: true`.
  // One write, whole or not at all, and only while the demo has no day here: the
  // store decides that in the same turn as the write (KV-228). Resolves to how many
  // went in, 0 when the demo was here already.
  handle(
    "demo:seed",
    (): Promise<number> => store.appendAll(seedDemoHistory(), { onlyIfNoneFor: DEMO_PERSON_ID }),
  );

  // KV-113. The demo's days replaced by a fortnight drawn now, in one write. The store
  // refuses unless every day going and every day coming is seeded, so no measured
  // check-in can be deleted this way.
  handle("demo:reseed", (): Promise<number> => store.reseedDemo(seedDemoHistory()));

  // KV-290. Sharing, for #40's screen: where it stands, setting it up, who has
  // access and one pairing at a time. Words and states only: the device's keys,
  // its signer and the viewers' keys stay here (KV-282). Every input is checked
  // in `sharing.ts`, not taken on the screen's word.
  handle("sharing:status", (): Promise<SharingStatus> => sharing.status());
  // KV-296. Keeping a new relay and approving a viewer are confirmed in a dialog this
  // process draws, over this window (`confirmIn`), before anything is kept.
  handle(
    "sharing:setRelay",
    async (event, typed: unknown): Promise<SetUpResult> => {
      const set = await sharing.setRelay(typed, confirmIn(event));
      // Often the same relay, moved: someone taken off the list without it is still a viewer
      // there, and is ended now rather than at the next check-in (KV-351; review of #353).
      if (set.ok && set.status.step === "ready") outbox.changed();
      return set;
    },
  );
  handle("sharing:enrol", async (_e, token: unknown): Promise<SetUpResult> => {
    const enrolled = await sharing.enrol(token);
    // A relay that lost its file knows nobody: whoever is still listed is put back (KV-351).
    if (enrolled.ok) outbox.changed();
    return enrolled;
  });
  handle("sharing:access", (): Promise<AccessNow> => sharing.access());
  // KV-355. Names only, for the question the pain note is written under.
  handle("sharing:noteReaders", (_e, personId: unknown): Promise<NoteReaders> =>
    sharing.noteReaders(personFor("sharing:noteReaders", personId)),
  );
  // KV-313. The page says the list was closed, and main dates it, and only when it was due
  // to be shown after a check-in: said at any other time, or again, it puts nothing off
  // (review of #314).
  handle("sharing:accessShown", (_e, personId: unknown): Promise<void> =>
    sharing.accessShown(personFor("sharing:accessShown", personId)),
  );
  handle("sharing:fetched", (): Promise<FetchedNow> => sharing.fetched());
  handle("sharing:pairing", (): PairingShown => sharing.pairing());
  handle("sharing:openPairing", (): Promise<PairingResult> => sharing.open());
  handle("sharing:pollPairing", (): Promise<PairingResult> => sharing.poll());
  handle(
    "sharing:approve",
    (event, asked: unknown): Promise<ApproveResult> => sharing.approve(asked, confirmIn(event)),
  );
  handle(
    "sharing:closePairing",
    (_e, reason: unknown): Promise<PairingResult> => sharing.close(reason),
  );
  // KV-300. Ending a viewer's share is confirmed in the same dialog: a page that could end
  // one alone could cut off the one viewer who might notice.
  handle(
    "sharing:remove",
    (event, shareId: unknown): Promise<RemoveResult> => sharing.remove(shareId, confirmIn(event)),
  );
  // Review of #301: taking someone being removed off the list without the relay, the way
  // out when it is gone for good, confirmed in the same dialog.
  handle(
    "sharing:forget",
    (event, shareId: unknown): Promise<ForgetResult> => sharing.forget(shareId, confirmIn(event)),
  );

  // KV-340. The recovery card: the page asks and is told how it went, and main shows the
  // card itself in a window the page cannot read. Making and cancelling are confirmed too.
  handle("sharing:card", (): Promise<CardNow> => sharing.card());
  handle(
    "sharing:makeCard",
    async (event): Promise<CardResult> => {
      const result = await sharing.makeCard(confirmIn(event), openCardIn(event));
      // One not known here to have been made is settled while the relay still has it (KV-352).
      outbox.changed();
      return result;
    },
  );
  handle(
    "sharing:cancelCard",
    async (event): Promise<CardResult> => {
      const result = await sharing.cancelCard(confirmIn(event));
      // One the relay did not answer for is asked for again there (KV-352).
      outbox.changed();
      return result;
    },
  );
  // KV-342. Using one, from any computer: typed into a window of main's own, over this one, so
  // the page never has the code. It asks nothing of sharing here, which may not be set up.
  handle("sharing:useCard", async (event): Promise<void> => {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (window === null) throw new Error("There is no window to open it over.");
    await openUseCard(window);
  });
  // And once one ended every share, clearing the list of who had access is confirmed too.
  handle(
    "sharing:clearEnded",
    (event): Promise<ForgetResult> => sharing.clearEnded(confirmIn(event)),
  );
  // KV-357. Where this computer's sharing keys will never open: confirmed too.
  handle(
    "sharing:startAgain",
    // The list going tells the outbox itself (`tellingOnChange`), once its own file has gone.
    (event): Promise<SetUpResult> => sharing.startAgain(confirmIn(event)),
  );
  handle("sharing:closeDisagreed", (): Promise<void> => sharing.closeDisagreed());
  // KV-361. From what the outbox's passes found: asks the relay nothing.
  handle("sharing:relayHealth", (): Promise<RelayHealthNow> => outbox.health());

  // KV-304. Whether a check-in reached each viewer it is sent to, for the line under it on
  // the dashboard: names and states, from the list and the outbox, asking the relay nothing.
  handle(
    "sharing:delivery",
    (_e, personId: unknown, checkInId: unknown): Promise<CheckInDelivery> => {
      const id = parsePersonId(personId);
      if (id === null || typeof checkInId !== "string") {
        throw new Error("sharing:delivery needs a person id and a check-in id.");
      }
      return outbox.delivery(id, checkInId);
    },
  );
  // KV-325. Whose phones may have what is about to be deleted here, and whose have deleted
  // what was: names and counts, as above.
  handle("sharing:onPhones", (_e, personId: unknown, which: unknown): Promise<OnPhones> => {
    const id = personFor("sharing:onPhones", personId);
    const removal = parseRemoval(which);
    if (removal === null) throw new Error("sharing:onPhones received a malformed request.");
    return outbox.onPhones(id, removal);
  });
  handle("sharing:deleted", (_e, personId: unknown): Promise<DeletedThere> =>
    outbox.deleted(personFor("sharing:deleted", personId)),
  );
}

app.whenReady().then(async () => {
  if (envError !== null) {
    // The app still runs — the dashboard reads stored history without a key —
    // but capture will fail, and this says why while the .env is still the
    // obvious suspect.
    dialog.showErrorBox(
      "Could not read .env",
      `${String(envError)}\n\nKinvue will start, but a capture cannot run until the ` +
        "SmartSpectra API key can be read.",
    );
  }

  if (pageProblem !== null) {
    dialog.showErrorBox("Kinvue could not use its dev server address", pageProblem);
  }

  // No permission is ever granted: the camera runs here, in main, through the
  // SDK, and the self-view reaches the page as pictures over IPC, so the page
  // needs no camera, microphone, location or anything else (KV-29). The
  // default session only: a partitioned session made later starts with no
  // handlers at all, and must be given these too.
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) =>
    callback(false),
  );
  session.defaultSession.setPermissionCheckHandler(() => false);

  // KV-19. `app://kinvue/` serves the built renderer's files and nothing else:
  // not the rest of the app, not the disk. Before the window, which loads it.
  const rendererRoot = join(__dirname, "../renderer");
  protocol.handle(APP_SCHEME, (request) =>
    serveApp(request.url, rendererRoot, (fileUrl) => net.fetch(fileUrl)),
  );

  // KV-175. The history encrypted with the operating system's key, where it
  // holds one — after `ready`, when `safeStorage` can answer. A
  // plain history is sealed as soon as it can be, not on the next check-in, so
  // an install only read from does not stay plain. The store queues its writes,
  // so a seal landing later cannot race a check-in's.
  //
  // Never with a key that is not on disk yet: on Windows the key lives in this
  // app's own `Local State`, which Chromium writes seconds after the key is made,
  // and a history sealed in that gap is lost to a crash. So the seal waits until the
  // key is written down; until then writes stay plain. See `osCipher`, whose first
  // question to the key store makes the key where there is none.
  const keyOnDisk =
    process.platform === "win32"
      ? localStateHoldsKey(join(app.getPath("userData"), "Local State"))
      : async (): Promise<boolean> => true;
  const cipher = osCipher(safeStorage, process.platform, keyOnDisk);
  const store = createJsonSessionStore(storePath(), undefined, cipher);
  const protection = async (): Promise<Protection> =>
    protectionOf(cipher.holdsKey, cipher.encrypts, await store.atRest());
  // KV-19. The household's own SmartSpectra key, beside the history and sealed
  // the same way; read once here, before any window can ask for it.
  const keys = createApiKeyStore(join(app.getPath("userData"), "api-key.json"), cipher);
  await keys.load();

  // Whether there is nothing left to seal: the key on disk, the household's
  // key sealed, and the history sealed or holding nothing yet. The key and the
  // history fail apart — an unreadable history must not keep a key typed on the
  // first-run screen in memory only (review of #195) — and each failure, a
  // rename refused while another program holds a file, say, is logged once and
  // tried again next time. See `seal-loop.ts`.
  const failedBefore = new Set<string>();
  const settled = (): Promise<boolean> =>
    settleOnce({
      keyLanded: () => cipher.keyLanded(),
      sealKey: () => keys.settle(),
      sealHistory: () => store.encryptAtRest(),
      historyPlain: async () => (await store.atRest()) === "plain",
      failed: (what, err) => {
        if (failedBefore.has(what)) return;
        failedBefore.add(what);
        console.error(
          what === "key"
            ? "The SmartSpectra key could not be encrypted yet."
            : "The history could not be encrypted yet.",
          err,
        );
      },
    });
  const sealUntilItHolds = async (): Promise<void> => {
    // Tried until it holds, never given up on (review of #187): every two
    // seconds for two minutes — Chromium writes the key within a quarter of
    // that — then every thirty. Meanwhile the dashboard says the history is not
    // yet encrypted, because it reads the file; and any write once the key is
    // down is sealed anyway, timer or not. A key store that holds no key for this
    // app is not waited for: it is asked once a run, and keeps to its answer.
    const over = async (): Promise<boolean> => (await settled()) || !cipher.holdsKey;
    const atOnce = await over();
    // Said of a key store that refused, not of a computer that has none, which the
    // dashboard tells and is no fault (review of #384).
    if (!cipher.holdsKey && !(await cipher.available())) {
      console.error(
        "The key store gave no key, so until Kinvue is opened again nothing more is encrypted, " +
          "and nothing already encrypted opens.",
      );
    }
    if (atOnce) return;
    let tries = 0;
    const again = (): void => {
      tries += 1;
      setTimeout(
        () =>
          void over().then((done) => {
            if (!done) again();
          }),
        tries <= 60 ? 2000 : 30_000,
      );
    };
    again();
  };

  // KV-290. The check-in device's sharing: its keys, the list of who has
  // access and the relay's address, beside the history and sealed with the
  // operating system's own key. Read here, never made: the keys are made when
  // sharing is first set up, and a household that never shares has none.
  const userData = app.getPath("userData");
  const deviceKeys = createDeviceKeyStore(join(userData, "device-keys.json"), cipher);
  const listed = createViewerStore(join(userData, "viewers.json"), cipher, {
    isPerson: async (id) => (await store.people()).some((p) => p.id === id),
    // Found with no screen asking (KV-352): a dashboard already open reads the note.
    noted: () => {
      for (const window of BrowserWindow.getAllWindows()) window.webContents.send("sharing:noted");
    },
  });
  // KV-302, KV-304. Each viewer's stream, beside the list and sealed the same way; filled
  // from the history and sent whenever who is sent to, or what, may have changed. The list
  // tells it of each confirmation and removal, wherever sharing makes one. Sending posts
  // through sharing's relay client and seals through the key store, so neither the signer
  // nor the secrets are held anywhere else.
  const outbox = createOutboxStore(join(userData, "outbox.json"), cipher);
  const filler = createOutboxFiller({
    viewers: listed,
    outbox,
    sessions: (personId) => store.list(personId),
    deleted: (personId) => store.deleted(personId),
    failed: (err) => console.error("The outbox could not be filled.", err),
  });
  // One queue for both (review of #305): a fill, which takes out deleted check-ins, never
  // runs while a pass is sealing or posting.
  // KV-361. Whether the relay answers, and what it says is wrong there, for the dashboard.
  const health = createRelayHealth(join(userData, "relay-silent.json"), {
    now: () => Date.now(),
    changed: () => {
      for (const window of BrowserWindow.getAllWindows()) window.webContents.send("sharing:health");
    },
    failed: (err) => console.error("Since when the relay has not answered could not be kept.", err),
  });
  const sender = createOutboxSender({
    health,
    fill: (ended) => filler.fill(ended),
    viewers: listed,
    outbox,
    relay: () => sharing.relayToSend(),
    sealer: () => {
      const sealer = deviceKeys.sealer();
      if (sealer !== null) return sealer;
      // Kept but not readable yet, as after a slow start: tried again soon (review of #305).
      const now = deviceKeys.status();
      return now === "unread" || now === "not-yet" || now === "locked" ? "later" : null;
    },
    now: () => Date.now(),
    failed: (err) => console.error("The outbox could not be sent.", err),
  });
  const changed = (): void => {
    void sender.send();
  };
  const viewers = tellingOnChange(listed, changed);
  const delivery = async (personId: string, checkInId: string): Promise<CheckInDelivery> => {
    const record = (await store.list(personId)).find((r) => r.id === checkInId);
    await listed.load();
    await outbox.load();
    if (record === undefined) return { viewers: [], unreachableSince: null };
    return deliveryOf(record, listed.list(), outbox.streams(), sender.now());
  };
  const reached = async (personId: string, which: Removal): Promise<OnPhones> => {
    const ids = chosenFor(await store.list(personId), personId, which).map((r) => r.id);
    await listed.load();
    await outbox.load();
    return onPhones(personId, ids, listed.list(), outbox.streams());
  };
  const deleted = async (personId: string): Promise<DeletedThere> => {
    const ids = await store.deleted(personId);
    await listed.load();
    await outbox.load();
    return deletedThere(personId, ids, listed.list(), outbox.streams(), sender.now());
  };
  const relayAddress = createRelayAddressStore(join(userData, "relay.json"), cipher);
  // Not read here (review of #291): each sharing call reads what it needs, so nothing
  // waits on a store, or on the operating system's key, before the window opens.
  // KV-311. How often each may ask the relay, whatever the page does (#36's T4). Made
  // once, here, so changing the relay's address does not start the allowance again. One
  // each, so a removal or a pairing never waits for the rest (review of #312).
  const limits: Record<Asker, AskLimit> = {
    page: createAskLimit(PAGE_ASKS),
    pairing: createAskLimit(PAGE_ASKS),
    removal: createAskLimit(PAGE_ASKS),
    outbox: createAskLimit(OUTBOX_ASKS),
  };
  const sharing = createSharing({
    keys: deviceKeys,
    viewers,
    relay: relayAddress,
    outbox,
    again: createStartAgain(userData),
    shown: createAccessShownStore(join(userData, "access-shown.json"), cipher),
    people: () => store.people(),
    sessions: (personId) => store.list(personId),
    connect: (address, signer, asker) =>
      createRelayClient(createRelayTransport({ address, signer, turn: () => limits[asker].turn() })),
  });

  // KV-357. Before anything reads sharing's files: one ended in the middle of starting again has
  // some of them set aside. Nearly always this reads one folder's names, and never throws.
  await sharing.undoUnfinished();
  registerIpc(store, protection, keys, sharing, {
    changed,
    delivery,
    onPhones: reached,
    deleted,
    health: () => health.now(),
  });
  createWindow();
  started = true;
  // What a check-in saved before a crash, the outbox's key landing since, or the relay
  // unanswered when the app last closed, left unfilled or unsent.
  changed();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });

  // The seal starts only once the window is up (review of #187). Sealing waits, on
  // macOS — or a locked Linux keyring — on the key store's own prompt, which must
  // have the app's window behind it. Best-effort, as above: the store queues its
  // writes, so a seal landing now cannot race a check-in's.
  void sealUntilItHolds().catch((err: unknown) => {
    console.error("The history could not be encrypted.", err);
  });
}).catch((err: unknown) => {
  // A start that fails says so and leaves (review of #246), as `boot.ts` does
  // for a file that will not load. Left as an unhandled rejection, it was a
  // process with no window that never quit — `window-all-closed` needs a window
  // to have closed — and since KV-222 one holding the single-instance lock, so
  // every later start left at once and Kinvue could not be opened again short of
  // ending it by hand. Leaving lets go of the lock.
  dialog.showErrorBox(
    "Kinvue could not start",
    err instanceof Error ? err.message : String(err),
  );
  app.exit(1);
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
