/**
 * Where the household's SmartSpectra key stands (KV-19), as main reports it and
 * the screens say it. Never the key itself: the page is not given it.
 */
export type KeyStatus =
  /** No key yet: the first-run screen asks for one. */
  | 'none'
  /** Typed, held in memory until the operating system's key is on disk, then sealed. */
  | 'held'
  /** Kept, encrypted with the operating system's key. */
  | 'saved'
  /** Kept unencrypted: this computer has no key store. */
  | 'saved-plain'
  /** A key is kept, and the key store cannot be reached just now: asked again next start. */
  | 'locked'
  /** A key file this account's key would not open: asked for again. */
  | 'lost'
  /** A development build, using `SMARTSPECTRA_API_KEY` from its environment or `.env`. */
  | 'environment'
  /**
   * Where the key stands could not be asked (review of #195). Claims nothing —
   * not a development key, not a missing one — and asks for nothing: a capture
   * says what is wrong if there is no key after all.
   */
  | 'unknown'

/**
 * What entering a key came to: kept, with where it stands now, or refused —
 * not a key at all, or the key store out of reach with a saved key it will not
 * replace unseen. Or not confirmed in the dialog main draws for a new key
 * (KV-296), and nothing kept: `declined`, the person said no; `unanswered`,
 * nobody answered in time; `not-shown`, there was no window to ask over.
 */
export type SetKeyResult =
  | { ok: true; status: KeyStatus }
  | { ok: false; why: 'not-a-key' | 'locked' | 'declined' | 'unanswered' | 'not-shown'; status: KeyStatus }

/** Whether a reading can run with the key as it stands. */
export const keyReady = (status: KeyStatus | undefined): boolean =>
  status === 'held' || status === 'saved' || status === 'saved-plain' || status === 'environment'

/** Whether the setup screen asks about the key: none yet, one that will not open, or locked. */
export const keyMissing = (status: KeyStatus | undefined): boolean =>
  status === 'none' || status === 'lost' || status === 'locked'
