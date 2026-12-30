import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type Aside, createStartAgain, putBackBy, setAsideBy } from '../main/set-aside'

/** Moving a file of sharing's out of the way and back (KV-357), apart from the stores. */
let dir: string
let folder: string
let aside: Aside
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kinvue-set-aside-'))
  folder = join(dir, 'folder')
  await mkdir(folder)
  aside = { path: join(dir, 'a.json'), load: vi.fn(() => Promise.resolve('ready')), reset: vi.fn(), locked: 'out of reach' }
})
afterEach(async () => {
  vi.restoreAllMocks()
  await rm(dir, { recursive: true, force: true })
})
const read = (path: string): Promise<string> => readFile(path, 'utf8')

describe('a file set aside', () => {
  it('is nothing to move when there is none', async () => {
    await setAsideBy(aside, folder)
    expect(await readdir(folder)).toEqual([])
  })

  it('is not taken for moved where it is the folder that has gone (second review of #358)', async () => {
    await writeFile(aside.path, 'kept')
    await rm(folder, { recursive: true })
    await expect(setAsideBy(aside, folder)).rejects.toThrow(/ENOENT/)
    expect(await read(aside.path)).toBe('kept')
    // And read again all the same, from what is on disk.
    expect(aside.reset).toHaveBeenCalledTimes(1)
  })
})

describe('a file set aside that cannot be looked for', () => {
  it('is said, not taken for none (second review of #358)', async () => {
    aside.path = join(dir, 'a' + String.fromCharCode(0))
    await expect(setAsideBy(aside, folder)).rejects.toThrow(/null bytes/)
  })
})

describe('a file put back', () => {
  it('is as it was, and doing it again changes nothing', async () => {
    await writeFile(aside.path, 'kept')
    await setAsideBy(aside, folder)
    for (let n = 0; n < 2; n++) {
      await putBackBy(aside, folder)
      expect(await read(aside.path)).toBe('kept')
      expect(await readdir(folder)).toEqual([])
    }
    expect(aside.reset).toHaveBeenCalledTimes(3)
  })

  it('takes the place of one begun again meanwhile', async () => {
    await writeFile(aside.path, 'kept')
    await setAsideBy(aside, folder)
    await writeFile(aside.path, 'begun again')
    await putBackBy(aside, folder)
    expect(await read(aside.path)).toBe('kept')
  })

  it('that never left is not written over: only its copy goes', async () => {
    await writeFile(aside.path, 'kept')
    await writeFile(join(folder, 'a.json'), 'kept')
    const before = (await import('node:fs')).statSync(aside.path, { bigint: true }).ino
    await putBackBy(aside, folder)
    expect((await import('node:fs')).statSync(aside.path, { bigint: true }).ino).toBe(before)
    expect(await readdir(folder)).toEqual([])
  })
})

describe('that sharing was started again', () => {
  it('is known without the note, for this run, when it could not be written', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    // Something else at its name.
    await mkdir(join(dir, 'sharing-started-again'))
    const again = createStartAgain(dir)
    await again.begin()
    expect(await again.underWay()).toBe(true)
  })

  it('keeps a folder with something else in it, once its files are put back', async () => {
    const again = createStartAgain(dir)
    const made = await again.folder(new Date(2026, 11, 30))
    expect(await again.unfinished()).toEqual([made])
    await writeFile(join(made, 'mine.txt'), 'mine')
    await again.undone(made)
    expect(await again.unfinished()).toEqual([])
    expect(await readdir(made)).toEqual(['mine.txt'])
  })
})
