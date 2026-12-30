import { readdir, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { localDay, moveAside, OWN_USER_ONLY } from '@kinvue/core/session/replace'

/**
 * Sharing's files moved out of the way, so that sharing can start again where the device's
 * keys will not open (KV-357, #36's T14). Never deleted: each is kept beside where it was,
 * under a name of its own, as a history that will not open is (KV-98). The app does not read
 * them again. They stay sealed, so what is in them stays as unreadable as it was.
 */

const NAMED = '.set-aside-'

/**
 * The file at `path` moved to `<path>.set-aside-<day>`, never over one already there.
 * Nothing at `path` is nothing to move. Throws when it could not be, and `path` is then as
 * it was.
 */
export async function setAsideFile(path: string, now: Date): Promise<void> {
  let kept: string | null
  try {
    kept = await moveAside(path, `${path}${NAMED}${localDay(now)}`)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
    throw err
  }
  if (kept === null) throw new Error(`There are too many files set aside today beside ${path}.`)
  await explain(dirname(path))
}

/** Whether a file has ever been set aside from `path`. False when the folder cannot be read. */
export async function wasSetAside(path: string): Promise<boolean> {
  const prefix = `${basename(path)}${NAMED}`
  try {
    return (await readdir(dirname(path))).some((name) => name.startsWith(prefix))
  } catch {
    return false
  }
}

/** A note beside them, written once, for whoever finds them. Not writing it undoes nothing. */
async function explain(folder: string): Promise<void> {
  try {
    await writeFile(
      join(folder, 'sharing-set-aside-README.txt'),
      [
        `Files with "${NAMED}<date>" in their names are what Kinvue shared check-ins with, from`,
        'before sharing was started again on this computer because its keys would not open.',
        'They were set aside here instead of being deleted. Kinvue does not read them again.',
        '',
      ].join('\n'),
      { encoding: 'utf8', flag: 'wx', mode: OWN_USER_ONLY },
    )
  } catch {
    /* already written, or not writable: the files set aside are what matters */
  }
}
