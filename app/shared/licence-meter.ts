/**
 * What may be said of the SDK's licence meter, which reports to Presage, its maker, for every
 * reading and without which none can be taken (KV-65, KV-232). Said in three places to two people:
 * the note for the person measured, the line with the key, and main's question before a key is
 * kept. The facts are here once, so the three cannot come to disagree (review of #373).
 *
 * KV-65 read the runtime's own schema and measured how little is sent. It decrypted nothing. So the
 * video "is not being uploaded", and nothing here says that nothing else goes, that the readings
 * themselves are not sent, or when a report is. Nor whether a reading stopped partway is reported:
 * that was not tried.
 */

/** What is reported of a reading, after "Presage is told" or "tells Presage". */
export const METER_REPORTS = 'when it started and ended and how many measurements it took'

/** The whole of what may be said about what does not go. */
export const VIDEO_NOT_UPLOADED = 'The video is not being uploaded.'
