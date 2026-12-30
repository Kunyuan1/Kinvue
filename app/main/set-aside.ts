import { access, mkdir, readdir, readFile, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises'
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

/**
 * In a folder from before the first file goes until after the last has: with it, what is there
 * is put back (second review of #358). Said by a file, not by which files are there, so that a
 * folder somebody has tidied since is never taken for one that stopped.
 */
const UNFINISHED = 'unfinished'

const NOTE = 'README.txt'

/** The folder is its own user's, as each file in it is (KV-257). */
const OWN_FOLDER = 0o700

/**
 * A new folder in `dir` for starting again on `now`'s day, said to be unfinished:
 * `sharing-set-aside-<day>`, or `-2`, `-3` after an earlier one the same day.
 */
async function asideFolder(dir: string, now: Date): Promise<string> {
  const base = join(dir, `${NAMED}${localDay(now)}`)
  for (let n = 1; n <= MAX_ASIDE_NAMES; n++) {
    const folder = n === 1 ? base : `${base}-${String(n)}`
    try {
      await mkdir(folder, { mode: OWN_FOLDER })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
      continue
    }
    await writeFile(join(folder, UNFINISHED), '', { mode: OWN_USER_ONLY })
    await explain(folder)
    return folder
  }
  throw new Error(`There are too many folders of files set aside today in ${dir}.`)
}

/**
 * The folders in `dir` of start-agains that stopped part way. Throws when it cannot be read, so
 * that nothing is begun over files that may be waiting to be put back.
 */
async function unfinishedIn(dir: string): Promise<string[]> {
  const names = await readdir(dir)
  const found: string[] = []
  for (const name of names) {
    if (name.startsWith(NAMED) && (await isThere(join(dir, name, UNFINISHED)))) found.push(join(dir, name))
  }
  return found
}

const isThere = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  )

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
    // Asked of the file itself (second review of #358): a move fails the same way where it is the
    // folder that has gone, and the file would be taken for moved with it still here.
    try {
      await access(aside.path)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
      throw err
    }
    if ((await moveAside(aside.path, join(folder, basename(aside.path)))) === null) {
      throw new Error(`There are too many copies of ${basename(aside.path)} in ${folder}.`)
    }
  } finally {
    // Moved or not, what is on disk now decides.
    aside.reset()
    await aside.load()
  }
}

/**
 * Puts the file `setAsideBy` moved into `folder` back at `path`: nothing, if none went. In place
 * of anything made there since, which can only be an outbox begun again from the list while its
 * own was away: with the keys lost nothing in it can have been sent. Not read here, but when it
 * is next asked for: as the app starts there is no window yet for a key store's prompt to be
 * in front of. Called from within the store's own queue, and safe to do again.
 */
export async function putBackBy({ path, reset }: Pick<Aside, 'path' | 'reset'>, folder: string): Promise<void> {
  const kept = join(folder, basename(path))
  try {
    const went = await bytesOf(kept)
    if (went === null) return
    // Copied, and the original not removed: a file another program holds cannot be written over.
    if ((await bytesOf(path))?.equals(went) === true) await unlink(kept)
    else await rename(kept, path)
  } finally {
    reset()
  }
}

/** What the file at `path` holds, or null when there is none. */
async function bytesOf(path: string): Promise<Buffer | null> {
  try {
    return await readFile(path)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

/** What starting sharing again keeps in the profile, beside sharing's own files. */
export interface StartAgain {
  /** A new folder for the files to go into, for a start-again at `now` (`asideFolder`). */
  folder(now: Date): Promise<string>
  /** Every file is in `folder`: it stays. Throws when that could not be written. */
  finished(folder: string): Promise<void>
  /** The folders of start-agains that stopped part way, whose files are to be put back. */
  unfinished(): Promise<string[]>
  /** Every file of `folder`'s has been put back: it goes, unless something else is in it. */
  undone(folder: string): Promise<void>
  /**
   * Whether sharing was started again here and the relay has not taken this computer since: while
   * so, the screen says what the phones from before keep, and why there may be no token.
   */
  underWay(): Promise<boolean>
  /** Notes that it is. Never throws: without it, only those words are missing. */
  begin(): Promise<void>
  /** The relay has this computer enrolled: over, if it was under way. Never throws. */
  enrolled(): Promise<void>
}

/**
 * Said by a file of its own, not by the folders still being there (review of #358): those stay
 * for good, and a relay that forgot this computer a year on would be put down to them. Nor by
 * a file inside one (second review of #358): what the words say of the phones from before is as
 * true once somebody has deleted the folder.
 */
const UNDER_WAY = 'sharing-started-again'

export function createStartAgain(dir: string): StartAgain {
  const path = join(dir, UNDER_WAY)
  /** As last known, so that asking where sharing stands does not read the disk each time. */
  let known: boolean | null = null
  const underWay = async (): Promise<boolean> => (known ??= await isThere(path))
  return {
    folder: (now) => asideFolder(dir, now),
    finished: (folder) => rm(join(folder, UNFINISHED), { force: true }),
    unfinished: () => unfinishedIn(dir),
    undone: async (folder) => {
      await rm(join(folder, NOTE), { force: true })
      // Last, so that one stopped here is found again.
      await rm(join(folder, UNFINISHED), { force: true })
      await rmdir(folder).catch(() => undefined)
    },
    underWay,
    begin: async () => {
      known = true
      await writeFile(path, '', { mode: OWN_USER_ONLY }).catch((err: unknown) => {
        console.error('That sharing was started again could not be noted.', err)
      })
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
      join(folder, NOTE),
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
