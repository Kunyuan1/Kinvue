import { access, mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { localDay, MAX_ASIDE_NAMES, moveAside, OWN_USER_ONLY } from '@kinvue/core/session/replace'

/**
 * Sharing's files moved out of the way, so that sharing can start again where the device's
 * keys will not open (KV-357, #36's T14). Never deleted, as a history that will not open is
 * not (KV-98): each goes, under its own name, into one folder for that start-again, so what
 * belonged together is found together (review of #358). The app does not read them again. They
 * stay sealed, so what is in them stays as unreadable as it was.
 */

const NAMED = 'sharing-set-aside-'

/** The file moved last: a folder without it is of a start-again that stopped part way. */
const LAST = 'device-keys.json'

/** The folder is its own user's, as each file in it is (KV-257). */
const OWN_FOLDER = 0o700

/**
 * The folder in `dir` for starting again on `now`'s day, made if need be:
 * `sharing-set-aside-<day>`, or `-2`, `-3` after an earlier one the same day. One that stopped
 * part way that day is gone on with, so that what is left joins what went.
 */
async function asideFolder(dir: string, now: Date): Promise<string> {
  const base = join(dir, `${NAMED}${localDay(now)}`)
  for (let n = 1; n <= MAX_ASIDE_NAMES; n++) {
    const folder = n === 1 ? base : `${base}-${String(n)}`
    try {
      await mkdir(folder, { mode: OWN_FOLDER })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
      if (await finished(folder)) continue
    }
    await explain(folder)
    return folder
  }
  throw new Error(`There are too many folders of files set aside today in ${dir}.`)
}

/** Whether `folder` holds a start-again that ended, or is nothing that could be gone on with. */
async function finished(folder: string): Promise<boolean> {
  try {
    return (await readdir(folder)).includes(LAST)
  } catch {
    return true
  }
}

/** How a store of sharing's lets go of its file: what `setAsideBy` needs of it. */
export interface Aside {
  path: string
  /** Reads the file unless it is held already, and says where it stands. */
  load(): Promise<string>
  /** Forgets what was read, so that `load` reads what is on disk now. */
  reset(): unknown
  /** What is said of a file out of reach now, which may open later. */
  locked: string
}

/**
 * Moves the file at `path` into `folder`, never over one already there. Nothing at `path` is
 * nothing to move. Throws while it is `locked`, or when it could not be moved, and `path` is
 * then as it was. Called from within the store's own queue.
 */
export async function setAsideBy(aside: Aside, folder: string): Promise<void> {
  if ((await aside.load()) === 'locked') throw new Error(aside.locked)
  try {
    if ((await moveAside(aside.path, join(folder, basename(aside.path)))) === null) {
      throw new Error(`There are too many copies of ${basename(aside.path)} in ${folder}.`)
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  } finally {
    // Moved or not, what is on disk now decides.
    aside.reset()
    await aside.load()
  }
}

/** What starting sharing again keeps in the profile, beside sharing's own files. */
export interface StartAgain {
  /** The folder the files go into, for a start-again at `now` (`asideFolder`). */
  folder(now: Date): Promise<string>
  /**
   * Whether sharing was started again here and the relay has not taken this computer since: while
   * so, the screen says what the phones from before keep, and why there may be no token.
   */
  underWay(): Promise<boolean>
  /** Notes that it is. Throws when that could not be written. */
  begin(): Promise<void>
  /** The relay has this computer enrolled: over, if it was under way. Never throws. */
  enrolled(): Promise<void>
}

/**
 * Said by a file of its own, not by the folders still being there (review of #358): those stay
 * for good, and a relay that forgot this computer a year on would be put down to them.
 */
const UNDER_WAY = 'sharing-started-again'

export function createStartAgain(dir: string): StartAgain {
  const path = join(dir, UNDER_WAY)
  /** As last known, so that asking where sharing stands does not read the disk each time. */
  let known: boolean | null = null
  const underWay = async (): Promise<boolean> =>
    (known ??= await access(path).then(
      () => true,
      () => false,
    ))
  return {
    folder: (now) => asideFolder(dir, now),
    underWay,
    begin: async () => {
      await writeFile(path, '', { mode: OWN_USER_ONLY })
      known = true
    },
    enrolled: async () => {
      if (!(await underWay())) return
      known = false
      // Left behind, it is tried again after the next start, once the relay has answered.
      await rm(path, { force: true }).catch((err: unknown) => {
        console.error('The note that sharing was started again could not be removed.', err)
      })
    },
  }
}

/** A note beside them, written once, for whoever finds them. Not writing it undoes nothing. */
async function explain(folder: string): Promise<void> {
  try {
    await writeFile(
      join(folder, 'README.txt'),
      [
        'The files in this folder are what Kinvue shared check-ins with, from before sharing was',
        'started again on this computer because its keys would not open. They were set aside here',
        'instead of being deleted. Kinvue does not read them again.',
        '',
      ].join('\n'),
      { encoding: 'utf8', flag: 'wx', mode: OWN_USER_ONLY },
    )
  } catch {
    /* already written, or not writable: the files set aside are what matters */
  }
}
