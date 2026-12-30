import { contextBridge, ipcRenderer } from 'electron'
import type { CaptureResult, CheckInAnswers, SessionRecord } from '@kinvue/core/session/types'
import type { Removal, RestoreResult, RestoreStep } from '@kinvue/core/session/lifecycle'
import type { Protection } from '../shared/protection'
import type { CameraAccess } from '../shared/camera-access'
import type { KeyStatus, SetKeyResult } from '../shared/api-key'
import { fromCaptureReply } from '../shared/capture-reply'
import type { NamedResult, PeopleNow } from '../shared/people'
import type {
  AccessNow,
  NoteReaders,
  ApprovalAsked,
  ApproveResult,
  CardNow,
  CardResult,
  CheckInDelivery,
  DeletedThere,
  OnPhones,
  FetchedNow,
  RemoveResult,
  ForgetResult,
  PairingCloses,
  PairingResult,
  PairingShown,
  SetUpResult,
  SharingStatus,
} from '../shared/sharing'
import type { RelayHealthNow } from '../shared/relay-health'

/**
 * The entire surface the renderer gets. Everything is a named call — no generic
 * `invoke(channel, ...)` passthrough, which would hand the renderer the whole
 * main process if any renderer code were ever compromised.
 */
const api = {
  listSessions: (personId: string): Promise<SessionRecord[]> =>
    ipcRenderer.invoke('sessions:list', personId),
  /** When a check-in of this person's was last deleted here, or null (KV-346). */
  lastDeletedAt: (personId: string): Promise<string | null> =>
    ipcRenderer.invoke('sessions:lastDeletedAt', personId),

  /**
   * How long a capture runs. Asked for rather than assumed, so the countdown
   * and the sentence under the button cannot drift from what main will do
   * (#63).
   */
  captureSeconds: (): Promise<number> => ipcRenderer.invoke('capture:seconds'),

  /**
   * The reading is held in main for this person; `submit` must name the same one.
   *
   * A stop arrives as a reply, not a rejection, so main does not log it as a
   * fault; it is turned back into the tagged rejection here (KV-89).
   */
  capture: (personId: string): Promise<CaptureResult> =>
    ipcRenderer.invoke('checkin:capture', personId).then(fromCaptureReply),

  /**
   * Abandons a running capture and releases the camera. The person in front of
   * it decides when being filmed stops (KV-3).
   */
  cancelCapture: (): Promise<void> => ipcRenderer.invoke('checkin:cancel'),

  /** Takes the id from `capture`, never the vitals — see core/session/checkin.ts. */
  submit: (personId: string, captureId: string, answers: CheckInAnswers): Promise<SessionRecord> =>
    ipcRenderer.invoke('checkin:submit', personId, captureId, answers),

  seedDemo: (): Promise<number> => ipcRenderer.invoke('demo:seed'),
  reseedDemo: (): Promise<number> => ipcRenderer.invoke('demo:reseed'),

  /** Who takes readings here, and whether the demo has days to show (KV-18). Never a key. */
  listPeople: (): Promise<PeopleNow> => ipcRenderer.invoke('people:list'),

  /** Adds someone under `name`; main holds it to the name rule against everyone else. */
  addPerson: (name: string): Promise<NamedResult> => ipcRenderer.invoke('people:add', name),

  /** Names or renames someone. Changes no check-in. */
  renamePerson: (personId: string, name: string): Promise<NamedResult> =>
    ipcRenderer.invoke('people:rename', personId, name),

  /**
   * Deletes someone and every check-in of theirs, keeping only their key, so no
   * export brings them back. Resolves to how many check-ins went.
   */
  removePerson: (personId: string): Promise<number> =>
    ipcRenderer.invoke('people:remove', personId),

  /**
   * Sets an unreadable history aside and starts an empty one (KV-98). Resolves
   * to where the old file now is, or null when there was nothing to set aside.
   */
  startNewHistory: (): Promise<string | null> => ipcRenderer.invoke('sessions:startNewHistory'),

  /**
   * Where the history's protection stands (KV-175): encrypted with this
   * computer's key, waiting for that key to reach the disk, or no key store.
   */
  historyProtection: (): Promise<Protection> => ipcRenderer.invoke('store:protection'),

  /** Where the household's SmartSpectra key stands (KV-19). Never the key. */
  apiKeyStatus: (): Promise<KeyStatus> => ipcRenderer.invoke('setup:apiKey'),

  /** Keeps a typed key, sealed with the operating system's key where it can be. */
  setApiKey: (key: string): Promise<SetKeyResult> => ipcRenderer.invoke('setup:setApiKey', key),

  /** Deletes the saved key, on the person's press, so it can be entered again. */
  forgetApiKey: (): Promise<KeyStatus> => ipcRenderer.invoke('setup:forgetApiKey'),

  /** Opens SmartSpectra's free registration page, in the browser. */
  openKeyRegistration: (): Promise<void> => ipcRenderer.invoke('setup:openKeyRegistration'),

  /** Whether Windows lets Kinvue use the camera at all (KV-19): the setup screen's question. */
  cameraAccess: (): Promise<CameraAccess> => ipcRenderer.invoke('setup:camera'),

  /** Opens Windows's camera privacy settings, where the switch is turned on. */
  openCameraSettings: (): Promise<void> => ipcRenderer.invoke('setup:openCameraSettings'),

  /** When this person's history was last exported, or null for never (KV-21). */
  lastExported: (personId: string): Promise<string | null> =>
    ipcRenderer.invoke('history:lastExported', personId),

  /**
   * Asks where to save, then writes a restorable export there (KV-21) —
   * protected with `passphrase` when one is given (KV-175). Resolves to how
   * many check-ins it holds, or null when the person cancelled.
   */
  exportHistory: (
    personId: string,
    passphrase?: string,
  ): Promise<{ count: number; protected: boolean } | null> =>
    ipcRenderer.invoke('history:export', personId, passphrase),

  /**
   * Asks which file, then restores it: everything it accepts, or nothing
   * (KV-21). For a protected export, asks for its passphrase instead (KV-175).
   * Null when the person cancelled.
   */
  restoreHistory: (): Promise<RestoreStep | null> => ipcRenderer.invoke('history:restore'),

  /** Opens the protected export waiting in main with `passphrase`, and restores it. */
  restoreProtected: (passphrase: string): Promise<RestoreResult> =>
    ipcRenderer.invoke('history:restoreProtected', passphrase),

  /**
   * Restores the export from before keys that main is holding, now the screen
   * has asked whose it is and been told (KV-18).
   */
  restoreConfirmed: (): Promise<RestoreResult> => ipcRenderer.invoke('history:restoreConfirmed'),

  /** Lets go of a protected export waiting for its passphrase. */
  cancelRestore: (): Promise<void> => ipcRenderer.invoke('history:cancelRestore'),

  /** Deletes the check-ins `which` names, keeping tombstones. Resolves to how many. */
  removeCheckIns: (personId: string, which: Removal): Promise<number> =>
    ipcRenderer.invoke('history:remove', personId, which),

  /**
   * Where sharing stands at this computer (KV-290): not offered, a file that will not
   * open, no relay, not enrolled, or ready. Asks the relay once one is set up.
   */
  sharingStatus: (): Promise<SharingStatus> => ipcRenderer.invoke('sharing:status'),

  /** Keeps the relay's address, the first step of setting up; the device's keys are made then. */
  setRelay: (address: string): Promise<SetUpResult> => ipcRenderer.invoke('sharing:setRelay', address),

  /** Enrols this computer with the relay's one-time token. */
  enrolDevice: (token: string): Promise<SetUpResult> => ipcRenderer.invoke('sharing:enrol', token),

  /** Who has access, or that this computer cannot tell. Never a key. */
  sharingAccess: (): Promise<AccessNow> => ipcRenderer.invoke('sharing:access'),

  /** The names of those this person's pain note goes to, or that this computer cannot tell (KV-355). */
  noteReaders: (personId: string): Promise<NoteReaders> =>
    ipcRenderer.invoke('sharing:noteReaders', personId),

  /**
   * That this person was shown who can see their check-ins, after a check-in (KV-313): it
   * is not shown again for four weeks. Rejects if that could not be kept.
   */
  accessShown: (personId: string): Promise<void> => ipcRenderer.invoke('sharing:accessShown', personId),

  /**
   * When each viewer's phone fetched check-ins, asked of the relay now (KV-311), or that it
   * is not known. The relay's record, never what a phone reports.
   */
  sharingFetched: (): Promise<FetchedNow> => ipcRenderer.invoke('sharing:fetched'),

  /** The pairing as it stands, asking nothing. */
  pairing: (): Promise<PairingShown> => ipcRenderer.invoke('sharing:pairing'),

  /** Opens a pairing for a phone to join. */
  openPairing: (): Promise<PairingResult> => ipcRenderer.invoke('sharing:openPairing'),

  /** Moves the pairing on: every few seconds while one is open. */
  pollPairing: (): Promise<PairingResult> => ipcRenderer.invoke('sharing:pollPairing'),

  /** The person's yes once both codes match: who is shared, under what name, with what. */
  approvePairing: (asked: ApprovalAsked): Promise<ApproveResult> =>
    ipcRenderer.invoke('sharing:approve', asked),

  /** Closes the pairing as the person says: cancelled, the codes differ, or only the phone has one. */
  closePairing: (reason: PairingCloses): Promise<PairingResult> =>
    ipcRenderer.invoke('sharing:closePairing', reason),

  /**
   * Ends a viewer's share, by their share id (KV-300): main asks the person first, in a
   * window of its own, then the relay.
   */
  removeViewer: (shareId: string): Promise<RemoveResult> => ipcRenderer.invoke('sharing:remove', shareId),

  /**
   * Takes someone being removed off the list without the relay (review of #301): main asks
   * the person first, in a window of its own.
   */
  forgetViewer: (shareId: string): Promise<ForgetResult> => ipcRenderer.invoke('sharing:forget', shareId),

  /** Where the recovery card stands, asked of the relay (KV-340). Never its code. */
  recoveryCard: (): Promise<CardNow> => ipcRenderer.invoke('sharing:card'),
  /**
   * Makes a recovery card, or finishes one the relay did not answer for: main asks the person
   * first, and shows the card in a window of its own.
   */
  makeRecoveryCard: (): Promise<CardResult> => ipcRenderer.invoke('sharing:makeCard'),
  /** Cancels a recovery card that was used, once the person says so to main. */
  cancelRecoveryCard: (): Promise<CardResult> => ipcRenderer.invoke('sharing:cancelCard'),
  /**
   * Opens the window a recovery card is typed into and used from (KV-342), which is main's own:
   * nothing typed there comes back here.
   */
  useRecoveryCard: (): Promise<void> => ipcRenderer.invoke('sharing:useCard'),
  /**
   * Clears the list of who had access, once a recovery card has ended every share (KV-342): main
   * asks the relay, then the person, in a window of its own.
   */
  clearEnded: (): Promise<ForgetResult> => ipcRenderer.invoke('sharing:clearEnded'),

  /**
   * Starts sharing again from the beginning, where this computer's sharing keys will never open
   * (KV-357): main asks the person first, in a window of its own, and sets the files aside.
   */
  startSharingAgain: (): Promise<SetUpResult> => ipcRenderer.invoke('sharing:startAgain'),

  /** Closes the note that the relay disagreed with this computer (KV-351). */
  closeDisagreed: (): Promise<void> => ipcRenderer.invoke('sharing:closeDisagreed'),

  /**
   * Whether a check-in reached each viewer it is sent to (KV-304): their names and states,
   * from what this computer keeps, never waiting on the relay.
   */
  checkInDelivery: (personId: string, checkInId: string): Promise<CheckInDelivery> =>
    ipcRenderer.invoke('sharing:delivery', personId, checkInId),
  /** Whose phones may have the check-ins `which` names (KV-325), before they are deleted. */
  onPhones: (personId: string, which: Removal): Promise<OnPhones> =>
    ipcRenderer.invoke('sharing:onPhones', personId, which),
  /**
   * Whose phones have deleted this person's check-ins deleted here (KV-325), from what this
   * computer keeps.
   */
  deletedThere: (personId: string): Promise<DeletedThere> =>
    ipcRenderer.invoke('sharing:deleted', personId),

  /** Returns an unsubscribe function. */
  onCaptureProgress: (fn: (elapsedSec: number) => void): (() => void) => {
    const listener = (_e: unknown, elapsedSec: number): void => fn(elapsedSec)
    ipcRenderer.on('checkin:progress', listener)
    return () => ipcRenderer.off('checkin:progress', listener)
  },

  /**
   * Fired once when every metric has arrived and the capture is finishing up,
   * so the countdown stops promising seconds it will not use (#63). Returns an
   * unsubscribe function.
   */
  onCaptureSettling: (fn: () => void): (() => void) => {
    const listener = (): void => fn()
    ipcRenderer.on('checkin:settling', listener)
    return () => ipcRenderer.off('checkin:settling', listener)
  },

  /**
   * Fired when the relay was told again what it had wrong, or had not heard (KV-352), so an
   * open dashboard asks `sharingAccess` for the note. It carries nothing. Returns an unsubscribe
   * function.
   */
  onRelayNoted: (fn: () => void): (() => void) => {
    const listener = (): void => fn()
    ipcRenderer.on('sharing:noted', listener)
    return () => ipcRenderer.off('sharing:noted', listener)
  },

  /** Whether the relay answers, and what it last said was wrong there (KV-361). Asks it nothing. */
  relayHealth: (): Promise<RelayHealthNow> => ipcRenderer.invoke('sharing:relayHealth'),
  /** Fired when `relayHealth` may give something else (KV-361). Returns an unsubscribe function. */
  onRelayHealth: (fn: () => void): (() => void) => {
    const listener = (): void => fn()
    ipcRenderer.on('sharing:health', listener)
    return () => ipcRenderer.off('sharing:health', listener)
  },

  /**
   * What the person should do differently, in their words — "sit back a
   * little", "too dark" — or null when the shot is fine again and whatever is
   * on screen should go. Main decides when advice is worth showing and when it
   * stops being true; this carries it. Returns an unsubscribe function.
   */
  onCaptureGuidance: (fn: (message: string | null) => void): (() => void) => {
    const listener = (_e: unknown, message: string | null): void => fn(message)
    ipcRenderer.on('checkin:guidance', listener)
    return () => ipcRenderer.off('checkin:guidance', listener)
  },

  /**
   * JPEG frames of what the camera sees, for the person's own self-view, about
   * ten a second while a capture runs. Display only — nothing stores them, and
   * the renderer cannot ask for them, only listen. Returns an unsubscribe.
   */
  onCaptureFrame: (fn: (jpeg: Uint8Array | null) => void): (() => void) => {
    // null means this camera's frames cannot be shown, so the screen can say so
    // rather than wait for a picture that is never coming.
    const listener = (_e: unknown, jpeg: Uint8Array | null): void => fn(jpeg)
    ipcRenderer.on('checkin:frame', listener)
    return () => ipcRenderer.off('checkin:frame', listener)
  },
}

export type KinvueApi = typeof api

contextBridge.exposeInMainWorld('kinvue', api)
