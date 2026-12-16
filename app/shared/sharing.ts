import type { NameProblem } from '@kinvue/core/session/people'
import { knownZone } from '@kinvue/core/session/time'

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
  /**
   * Being removed (KV-300): the person removed them, nothing is sent to them any more, and
   * the relay has not yet answered that their share ended. Listed until it has.
   */
  ending: boolean
}

/**
 * Who has access: the viewers, or that this computer cannot tell. Never an empty list when
 * it cannot, which would say nobody has access when nobody can say who does (KV-286).
 */
export type AccessNow = { known: true; viewers: ViewerShown[] } | { known: false; words: string }

/**
 * The viewer kept for a pairing, as main keeps them: the name once it has passed
 * `checkName`, and the pain note. Kept once the person says yes, before the relay has
 * confirmed them, and never changed by a confirmation asked again (review of #299).
 */
export interface KeptViewer {
  name: string
  painNote: boolean
}

/** A pairing, as the screen shows it. */
export type PairingShown =
  | { step: 'none' }
  | { step: 'waiting'; pairing: string; expiresAt: number }
  | { step: 'joined'; pairing: string; expiresAt: number }
  /**
   * `kept`: the viewer already kept for this pairing, whose confirmation the relay has not
   * answered yet; null until the person says yes. Once kept, what is confirmed is them,
   * whatever the screen sends again, so the screen shows them, not its own fields.
   */
  | { step: 'code'; pairing: string; expiresAt: number; code: string; kept: KeptViewer | null }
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

/**
 * As a pairing call, and `problem` says when the name or the keys are what to put right.
 * `kept`, once yes: the viewer as main kept them, for the screen to name.
 */
export type ApproveResult =
  | { ok: true; pairing: PairingShown; kept: KeptViewer }
  | { ok: false; problem: ApprovalRefused | null; words: string }

/**
 * A check-in's day, named in the zone it was taken in (KV-28): the day a new viewer's history
 * would begin. Here, so the page's approval screen and main's dialog name it alike.
 */
export function dayOf(at: { capturedAt: string; timeZone?: string }): string {
  const zone = knownZone(at.timeZone)
  return new Date(at.capturedAt).toLocaleDateString(undefined, {
    ...(zone === undefined ? {} : { timeZone: zone }),
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  })
}

/**
 * A removal's answer (KV-300): the share ended at the relay (`ended`), or kept as being
 * removed until the relay answers (`ended: false`); or why nobody was removed, in words.
 */
export type RemoveResult = { ok: true; ended: boolean } | { ok: false; words: string }

/**
 * Taking someone being removed off the list without the relay (review of #301): done, or
 * why not, in words.
 */
export type ForgetResult = { ok: true } | { ok: false; words: string }

/** A step of setting up that may be refused in words. */
export type SetUpResult = { ok: true; status: SharingStatus } | { ok: false; words: string }

/**
 * Where one check-in stands with a viewer it is sent to (KV-304, #41):
 * - `collected`: their phone has it (the relay says they acknowledged it);
 * - `sent`: the relay holds it for them, and their phone has not collected it yet;
 * - `waiting`: not with the relay yet — not tried, or the relay not reached;
 * - `not-sendable`: too long to seal and send, so left out of what they are sent.
 */
export type DeliveryState = 'collected' | 'sent' | 'waiting' | 'not-sendable'

/**
 * Whether a check-in reached each viewer it is sent to, as the dashboard shows it under the
 * check-in: their names and states, never their keys. No viewers when it is sent to nobody.
 */
export interface CheckInDelivery {
  viewers: { name: string; state: DeliveryState }[]
  /** Since when the relay has gone unanswered, of the tries since it last answered; null while it answers. */
  unreachableSince: number | null
}

/** What the dashboard says of `delivery`, one line for each viewer, for the caregiver. */
export function deliveryLines(delivery: CheckInDelivery): string[] {
  const since =
    delivery.unreachableSince === null
      ? ''
      : ` The relay has not been reached since ${new Date(delivery.unreachableSince).toLocaleTimeString(undefined, {
          hour: 'numeric',
          minute: '2-digit',
        })}; it is tried again on its own.`
  return delivery.viewers.map(({ name, state }) => {
    switch (state) {
      case 'collected':
        return `${name}'s phone has this check-in.`
      case 'sent':
        return `Sent for ${name}. Their phone has not collected it yet.`
      case 'waiting':
        return `Not sent to ${name} yet.${since}`
      case 'not-sendable':
        return `This check-in is too long to send, so ${name} is not sent it.`
    }
  })
}
