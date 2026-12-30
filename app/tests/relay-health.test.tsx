// @vitest-environment jsdom
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRelayHealth, SILENT_GAP_MS, SILENT_SAID_AFTER_MS } from '../main/relay-health'
import RelayHealth from '../renderer/components/RelayHealth'
import { HEALTH_HEADING, healthLines, type RelayHealthNow } from '../shared/relay-health'

/** That the relay or its backups stopped (KV-361): what is kept, what is said, and when. */

const HOUR = 60 * 60 * 1000
const BACKUP = { kind: 'backup', last: null } as const

describe('what this computer keeps of whether the relay answers', () => {
  let dir: string
  let path: string
  let clock: number
  let changes: number
  let failures: unknown[]
  const open = () =>
    createRelayHealth(path, { now: () => clock, changed: () => (changes += 1), failed: (err) => failures.push(err) })

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kinvue-relay-health-'))
    path = join(dir, 'app', 'relay-silent.json')
    clock = Date.UTC(2027, 0, 4, 9)
    changes = 0
    failures = []
  })
  afterEach(() => rm(dir, { recursive: true, force: true }))

  it('says a silence once it is long enough, counted across restarts from the first ask that failed', async () => {
    const since = clock
    expect(await open().silent()).toBe(since)
    clock += SILENT_SAID_AFTER_MS - 1
    const health = open()
    expect(await health.silent()).toBe(since)
    expect((await health.now()).silentSince).toBeNull()
    clock += 1
    expect((await health.now()).silentSince).toBe(since)
  })

  it('is said the next day though the check-in was earlier than the day before', async () => {
    await open().silent()
    clock += 21 * HOUR
    const health = open()
    await health.silent()
    expect((await health.now()).silentSince).not.toBeNull()
  })

  // Review of #362: a lid closed as Wi-Fi dropped, and opened a week later.
  it('does not say one before this run has asked, nor join asks too far apart', async () => {
    const since = clock
    await open().silent()
    clock += SILENT_GAP_MS
    const back = open()
    expect((await back.now()).silentSince).toBeNull()
    await back.silent()
    expect((await back.now()).silentSince).toBe(since)
    // Kept open and asleep, it is not said on waking either, until it is asked again.
    clock += SILENT_GAP_MS + 1
    expect((await back.now()).silentSince).toBeNull()
    expect(await back.silent()).toBe(clock)
    expect((await back.now()).silentSince).toBeNull()
  })

  it('ends with an answer, or with nobody left to send to, and is counted afresh after', async () => {
    for (const end of ['heard', 'unused'] as const) {
      const health = open()
      await health.silent()
      clock += SILENT_SAID_AFTER_MS
      expect((await health.now()).silentSince).not.toBeNull()
      await (end === 'heard' ? health.heard([]) : health.unused())
      expect((await health.now()).silentSince).toBeNull()
      await expect(readFile(path)).rejects.toThrow(/ENOENT/)
      await health.silent()
      expect((await health.now()).silentSince).toBeNull()
      await health.heard([])
    }
    expect(failures).toEqual([])
  })

  // Review of #362: a full disk, said, was not once the relay fell over it.
  it('gives what the relay last said is wrong, and still once it stops answering', async () => {
    const health = open()
    await health.heard([BACKUP])
    expect(await health.now()).toEqual({ silentSince: null, clock: false, troubles: [BACKUP] })
    await health.silent()
    expect((await health.now()).troubles).toEqual([BACKUP])
    await health.heard([])
    expect((await health.now()).troubles).toEqual([])
    await health.heard([BACKUP])
    await health.unused()
    expect((await health.now()).troubles).toEqual([])
  })

  it('gives at once that the clocks disagree, which is no silence, until it is otherwise', async () => {
    for (const end of ['heard', 'unused', 'silent'] as const) {
      const health = open()
      await health.silent()
      await health.clock()
      expect(await health.now()).toEqual({ silentSince: null, clock: true, troubles: [] })
      await expect(readFile(path)).rejects.toThrow(/ENOENT/)
      await (end === 'heard' ? health.heard([]) : health[end]())
      expect((await health.now()).clock).toBe(false)
      await health.unused()
    }
  })

  it('tells the page when what it gives is other than it was, the hours passing too, and not otherwise', async () => {
    const health = open()
    await health.heard([])
    changes = 0
    await health.heard([])
    await health.silent()
    await health.silent()
    expect(changes).toBe(0)
    clock += SILENT_SAID_AFTER_MS
    await health.silent()
    expect(changes).toBe(1)
    await health.silent()
    expect(changes).toBe(1)
    await health.heard([BACKUP])
    expect(changes).toBe(2)
  })

  it('counts from now where the time kept is still to come, or is not one', async () => {
    await open().silent()
    clock -= 48 * HOUR
    const back = open()
    await back.silent()
    clock += SILENT_SAID_AFTER_MS
    expect((await back.now()).silentSince).not.toBeNull()

    for (const text of ['', '{"silentSince":"x"}', '[]', `{"silentSince":-1e20,"askedAt":${String(clock)}}`, `{"silentSince":${String(clock - 1)}}`]) {
      await writeFile(path, text)
      const health = open()
      expect(await health.silent()).toBe(clock)
      expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({ silentSince: clock, askedAt: clock })
    }
  })

  it('still knows until the app closes, and says so in the log, where it cannot be written', async () => {
    await mkdir(`${path}.tmp/there`, { recursive: true })
    const health = open()
    await health.silent()
    expect(failures).toHaveLength(1)
    clock += SILENT_SAID_AFTER_MS
    expect((await health.now()).silentSince).not.toBeNull()
  })
})

describe('healthLines', () => {
  const at = new Date(2027, 0, 4, 12).getTime()
  const day = new Date(at).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' })
  const said = (now: Partial<RelayHealthNow>) => healthLines({ silentSince: null, clock: false, troubles: [], ...now }).join('\n')

  it('says nothing while nothing is wrong', () => {
    expect(said({})).toBe('')
  })

  it('says since when, what becomes of check-ins, and who is to look', () => {
    expect(said({ silentSince: at })).toContain(`has not answered as it should since ${day}. New check-ins are kept here`)
    expect(said({ silentSince: at })).toMatch(/this computer is online.*whoever runs the relay/)
    const all = said({ troubles: [{ kind: 'saving', since: at }, { kind: 'retention', since: at }, { kind: 'backup', last: at }] })
    expect(all).toContain(`not been able to save anything since ${day}`)
    expect(all).toContain(`Since ${day} it has not been able to delete`)
    expect(all).toContain(`last backed up on ${day}`)
    expect(all).toMatch(/Whoever runs the relay needs to look/)
    expect(said({ troubles: [BACKUP] })).toContain('It knows of no backup of itself where it runs now.')
    // Silent, with what it last said, which may be why; and a clock before either.
    const both = said({ silentSince: at, troubles: [{ kind: 'saving', since: at }] })
    expect(both).toMatch(/has not answered.*this computer is online.*When it last answered.*save anything/s)
    expect(said({ silentSince: at })).not.toContain('When it last answered')
    const clocks = said({ clock: true, troubles: [BACKUP] })
    expect(clocks).toMatch(/because their clocks disagree.*Check the date and time on this computer/s)
    expect(clocks).not.toMatch(/online|backup/)
  })
})

describe('the note on the dashboard', () => {
  let answer: RelayHealthNow
  let tell: () => void
  const stopped = vi.fn()
  beforeEach(() => {
    answer = { silentSince: null, clock: false, troubles: [] }
    stopped.mockClear()
    Object.defineProperty(window, 'kinvue', {
      configurable: true,
      value: {
        relayHealth: () => Promise.resolve(answer),
        onRelayHealth: (fn: () => void) => ((tell = fn), stopped),
      },
    })
  })
  afterEach(cleanup)

  it('comes and goes as main says, in a region that is always there, amber', async () => {
    const { container, unmount } = render(<RelayHealth />)
    await act(() => Promise.resolve())
    const region = container.querySelector('[aria-live="polite"]')
    expect(region?.textContent).toBe('')
    expect(region?.className).toBe('sr-only')
    answer = { silentSince: null, clock: false, troubles: [BACKUP] }
    await act(() => Promise.resolve(tell()))
    expect(screen.getByRole('heading', { name: HEALTH_HEADING }).className).toContain('--color-elevated')
    expect(region?.textContent).toMatch(/knows of no backup/)
    answer = { silentSince: null, clock: false, troubles: [] }
    await act(() => Promise.resolve(tell()))
    expect(region?.textContent).toBe('')
    unmount()
    expect(stopped).toHaveBeenCalledTimes(1)
  })

  it('goes by the last it asked, whichever answers first', async () => {
    const answers: ((now: RelayHealthNow) => void)[] = []
    window.kinvue.relayHealth = () => new Promise((resolve) => answers.push(resolve))
    const { container } = render(<RelayHealth />)
    tell()
    await act(() => Promise.resolve(answers[1]!({ silentSince: null, clock: false, troubles: [] })))
    await act(() => Promise.resolve(answers[0]!({ silentSince: null, clock: false, troubles: [BACKUP] })))
    expect(container.textContent).toBe('')
  })
})
