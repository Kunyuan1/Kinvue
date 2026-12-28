/**
 * Where the phone keeps things (KV-315), as two places the shell fills (#179): `secrets`
 * with the Keychain or Keystore through its plugin, `files` with the app's own storage.
 * Nothing here knows which plugin that is, so everything above it runs in plain Node in
 * the tests, and a change of plugin is a change of one file.
 */

/** Text kept by name. */
export interface Keeping {
  /** What is kept under `name`, or null when nothing is. Rejects when it cannot tell. */
  read(name: string): Promise<string | null>
  /**
   * Keeps `text` under `name`, whole or not at all, and resolves only once it would
   * survive the app being killed: check-ins are acknowledged on the strength of it, and the
   * relay drops what was acknowledged.
   */
  write(name: string, text: string): Promise<void>
  /** Removes `name`; nothing there is not an error. */
  remove(name: string): Promise<void>
}

export interface Phone {
  secrets: Keeping
  files: Keeping
}

/** Something kept here is from a newer version of the app: left as it is, and said. */
export class NewerKeptError extends Error {
  constructor(what: string, version: unknown) {
    super(`${what} was kept by a newer version of this app (${JSON.stringify(version)}).`)
  }
}

/** Something kept here does not read as what this app writes: left as it is, and said. */
export class UnreadableKeptError extends Error {
  constructor(what: string, why: string) {
    super(`${what} could not be read: ${why}.`)
  }
}

/**
 * What is kept under `name`, as the object `version` of it holds, or null when nothing is.
 * Never read as a version it is not (KV-13's rule for the history), and never repaired:
 * whoever asked leaves what is kept alone.
 */
export async function readKept(
  keeping: Keeping,
  name: string,
  version: number,
  what: string,
): Promise<Record<string, unknown> | null> {
  const text = await keeping.read(name)
  if (text === null) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new UnreadableKeptError(what, 'it is not JSON')
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new UnreadableKeptError(what, 'it is not an object')
  }
  const kept = parsed as Record<string, unknown>
  if (typeof kept.version === 'number' && kept.version > version) {
    throw new NewerKeptError(what, kept.version)
  }
  if (kept.version !== version) throw new UnreadableKeptError(what, 'it has no version this app knows')
  return kept
}

/**
 * A queue of one: each piece of work starts once every piece before it has finished,
 * whether or not those succeeded. The desktop's `one-at-a-time.ts`, which this cannot
 * import: the two apps share `core/` and nothing else.
 */
export function oneAtATime(): <T>(work: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve()
  return <T>(work: () => Promise<T>): Promise<T> => {
    const run = tail.then(work, work)
    tail = run.catch(() => undefined)
    return run
  }
}
