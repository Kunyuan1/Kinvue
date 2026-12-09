import type { NameProblem } from '@kinvue/core/session/people'

/**
 * What the sharing screen is told (KV-290): where sharing stands, who has access, and how a
 * pairing is going. Words and states only. The device's keys, its signer and the viewers'
 * keys stay in the main process (KV-282), so nothing here carries one.
 */

/** Where sharing stands at this computer, in the order it is set up. */
export type SharingStatus =
  /** Not offered here: no key store, its key not on disk yet, or more than one person (T2). */
  | { step: 'not-offered'; why: 'no-key-store' | 'not-yet' | 'more-than-one'; words: string }
  /** The device's keys, the list of who has access, or the relay's address will not open. */
  | { step: 'will-not-open'; words: string }
  /** No relay's address kept yet: the first step of setting up. */
  | { step: 'no-relay' }
  /** An address kept, and the relay did not answer when asked. */
  | { step: 'unreachable'; address: string; words: string }
  /** An address kept, and the relay does not know this computer: the token is next. */
  | { step: 'not-enrolled'; address: string }
  /** Enrolled: a pairing can be opened. */
  | { step: 'ready'; address: string }

/** A viewer as the list of who has access shows them: who, for whom, what, since when. */
export interface ViewerShown {
  shareId: string
  personId: string
  name: string
  painNote: boolean
  approvedAt: string
}

/**
 * Who has access: the viewers, or that this computer cannot tell. Never an empty list when
 * it cannot, which would say nobody has access when nobody can say who does (KV-286).
 */
export type AccessNow = { known: true; viewers: ViewerShown[] } | { known: false; words: string }

/** A pairing, as the screen shows it. */
export type PairingShown =
  | { step: 'none' }
  | { step: 'waiting'; pairing: string; expiresAt: number }
  | { step: 'joined'; pairing: string; expiresAt: number }
  | { step: 'code'; pairing: string; expiresAt: number; code: string }
  /** The relay took the viewer. They are on the list once it has been written. */
  | { step: 'confirmed' }
  | { step: 'closed'; words: string }

/** How the person can close a pairing (`device-pairing.ts`'s `PersonCloses`). */
export const PAIRING_CLOSES = ['cancelled', 'codes-differ', 'other-code'] as const
export type PairingCloses = (typeof PAIRING_CLOSES)[number]

/** What the person decided for the viewer whose code they compared. */
export interface ApprovalAsked {
  personId: string
  name: string
  painNote: boolean
}

/** Why a viewer was not kept, for the person to put right. */
export type ApprovalRefused = NameProblem | 'keys-held'

/**
 * A pairing call's answer: the pairing as it now stands, or why the call was refused, in
 * words for the person. Every sharing call refuses this way (review of #291); only a call
 * the screen would never make, one malformed, throws.
 */
export type PairingResult = { ok: true; pairing: PairingShown } | { ok: false; words: string }

/** As a pairing call, and `problem` says when the name or the keys are what to put right. */
export type ApproveResult =
  | { ok: true; pairing: PairingShown }
  | { ok: false; problem: ApprovalRefused | null; words: string }

/** A step of setting up that may be refused in words. */
export type SetUpResult = { ok: true; status: SharingStatus } | { ok: false; words: string }
