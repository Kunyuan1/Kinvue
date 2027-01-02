import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ts from 'typescript'
import type { SessionRecord } from '@kinvue/core/session/types'
import { shareSet, shareSetStart, toShared } from '@kinvue/core/share'
import { checkInMessage, deletionMessage } from '@kinvue/core/sync/message'
import { session } from '../../core/tests/helpers'
import type { TrustCipher } from '../main/cipher'
import { type ApprovedViewer, createViewerStore, sharingWith, type ViewerStore } from '../main/device-viewers'
import { createOutboxFiller, fillOnce, type FillSteps, tellingOnChange } from '../main/outbox-fill'
import { createOutboxStore, type OutboxStore } from '../main/outbox'

/**
 * Filling the outbox (KV-302): who is given what, and that nothing waits on it. The list of
 * who has access is a stand-in; the outbox is the real store over a stand-in cipher.
 */

const ours: TrustCipher = {
  holdsKey: true,
  encrypts: true,
  available: async () => true,
  lockedLooksLikeForeign: false,
  seal: async (text) => Buffer.from(`ours:${text}`).toString('base64'),
  open: async (sealed) => Buffer.from(sealed, 'base64').toString().slice('ours:'.length),
  keyed: () => true,
}

const dirs: string[] = []
async function outbox(cipher: TrustCipher = ours): Promise<OutboxStore> {
  const dir = await mkdtemp(join(tmpdir(), 'kinvue-outbox-fill-'))
  dirs.push(dir)
  return createOutboxStore(join(dir, 'outbox.json'), cipher)
}
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })))
})

const keyOf = (n: number): string => Buffer.alloc(32, n).toString('base64url')
const DAY = 86_400_000
const at = (day: number): string => new Date(Date.UTC(2026, 7, 1, 9) + day * DAY).toISOString()
/** One of this person's check-ins, `day` days after 09:00 on 1 August. */
const on = (day: number, over: Parameters<typeof session>[0] = {}): SessionRecord =>
  session({ id: `d-${day}`, capturedAt: at(day), ...over })

const viewer = (n: number, changes: Partial<ApprovedViewer> = {}): ApprovedViewer => ({
  shareId: `share-${n}`,
  personId: 'test-person',
  viewer: { key: keyOf(2 * n), receiveKey: keyOf(2 * n + 1) },
  name: `Viewer ${n}`,
  painNote: false,
  approvedAt: at(19.5),
  // As the approval of `twenty()` showed it: `shareSetStart` then, the sixth check-in.
  from: at(5),
  confirmed: true,
  ending: null,
  ...changes,
})

function steps(
  box: OutboxStore,
  list: ApprovedViewer[] | null,
  history: Record<string, SessionRecord[]>,
  /** The ids deleted here, by the person whose they were. */
  gone: Record<string, string[]> = {},
): FillSteps & { failures: unknown[]; list: ApprovedViewer[] | null } {
  const s = {
    list,
    failures: [] as unknown[],
    viewers: {
      load: () => Promise.resolve('ready' as const),
      list: () => s.list,
    },
    outbox: box,
    sessions: (personId: string) => {
      const records = history[personId]
      return records === undefined
        ? Promise.reject(new Error(`no history for ${personId}`))
        : Promise.resolve([...records])
    },
    deleted: (personId: string) => Promise.resolve([...(gone[personId] ?? [])]),
    failed: (err: unknown) => {
      s.failures.push(err)
    },
  }
  return s
}

const twenty = (): SessionRecord[] => Array.from({ length: 20 }, (_, i) => on(i))

describe('fillOnce: who is given what (KV-302)', () => {
  it('gives a new viewer the history the approval chose, each check-in as it leaves for them', async () => {
    const box = await outbox()
    const ana = viewer(1)
    const history = { 'test-person': twenty() }
    expect(ana.from).toBe(shareSetStart(history['test-person'], 'test-person')!.capturedAt)
    expect(await fillOnce(steps(box, [ana], history))).toEqual({ given: 15, withdrawn: 0, deleted: 0 })
    const [stream] = box.streams()!
    const chosen = shareSet(history['test-person'], 'test-person', sharingWith(ana))
    expect(stream!.given).toEqual(chosen.map((r) => r.id))
    expect(stream!.entries.map((e) => e.record)).toEqual(chosen.map(checkInMessage))
    expect(stream!.viewer).toBe(ana.viewer.key)
  })

  it('gives a later check-in on its own, however the usual has moved', async () => {
    const box = await outbox()
    const history = { 'test-person': twenty() }
    const s = steps(box, [viewer(1)], history)
    await fillOnce(s)
    history['test-person'].push(...Array.from({ length: 10 }, (_, i) => on(20 + i)))
    // Today's usual begins ten days later; the stream still holds what came before it.
    expect(shareSetStart(history['test-person'], 'test-person')!.capturedAt > at(5)).toBe(true)
    expect(await fillOnce(s)).toEqual({ given: 10, withdrawn: 0, deleted: 0 })
    expect(await fillOnce(s)).toEqual({ given: 0, withdrawn: 0, deleted: 0 })
    const [stream] = box.streams()!
    expect(stream!.given[0]).toBe('d-5')
    expect(stream!.given.slice(-10)).toEqual(Array.from({ length: 10 }, (_, i) => `d-${20 + i}`))
  })

  it('begins at the start kept with the viewer, never one worked out from the history now (review of #303)', async () => {
    // A check-in taken out of the usual before the outbox first opens moves today's start a
    // day earlier; the stream begins where the person was shown it would.
    const box = await outbox()
    const history = { 'test-person': twenty().filter((r) => r.id !== 'd-10') }
    expect(shareSetStart(history['test-person'], 'test-person')!.capturedAt).toBe(at(4))
    await fillOnce(steps(box, [viewer(1)], history))
    expect(box.streams()![0]!.given[0]).toBe('d-5')
    expect(box.streams()![0]!.given).toHaveLength(14)
  })

  it('begins at the approval itself for a viewer approved with nothing to send, or kept before the start was', async () => {
    const box = await outbox()
    const history = { 'test-person': twenty() }
    await fillOnce(steps(box, [viewer(1, { from: null, approvedAt: at(17.5) })], history))
    expect(box.streams()![0]!.given).toEqual(['d-18', 'd-19'])
  })

  it('never reaches further back than the start kept, whatever a restore brings', async () => {
    // Approved with ten check-ins: the start shown was the first. A restore then brings ten
    // older ones, and worked out again the start would be five days earlier; none of those
    // is given (KV-32: agreeing today shares only what the person was shown).
    const box = await outbox()
    const history = { 'test-person': Array.from({ length: 10 }, (_, i) => on(10 + i)) }
    const s = steps(box, [viewer(1, { from: at(10) })], history)
    await fillOnce(s)
    history['test-person'].unshift(...Array.from({ length: 10 }, (_, i) => on(i)))
    expect(shareSetStart(history['test-person'], 'test-person')!.capturedAt < at(10)).toBe(true)
    expect(await fillOnce(s)).toEqual({ given: 0, withdrawn: 0, deleted: 0 })
    expect(box.streams()![0]!.given).toEqual(Array.from({ length: 10 }, (_, i) => `d-${10 + i}`))
  })

  it('gives a check-in restored after newer ones last: stream order is not capture order (review of #303)', async () => {
    // Day 7 was missing when the stream was filled; a restore brings it back after day 19.
    const box = await outbox()
    const history = { 'test-person': twenty().filter((r) => r.id !== 'd-7') }
    const s = steps(box, [viewer(1)], history)
    await fillOnce(s)
    history['test-person'].push(on(7))
    expect(await fillOnce(s)).toEqual({ given: 1, withdrawn: 0, deleted: 0 })
    const [stream] = box.streams()!
    expect(stream!.given.slice(-2)).toEqual(['d-19', 'd-7'])
    const last = JSON.parse(stream!.entries.at(-1)!.record!) as { record: { capturedAt: string } }
    expect(last.record.capturedAt).toBe(at(7))
    expect(stream!.entries.at(-1)!.stream).toBe(15)
  })

  it('takes out a check-in deleted before it was offered, once, and numbers the rest again (KV-304)', async () => {
    const box = await outbox()
    const history = { 'test-person': twenty() }
    const s = steps(box, [viewer(1)], history)
    await fillOnce(s)
    history['test-person'] = history['test-person'].filter((r) => r.id !== 'd-9')
    expect(await fillOnce(s)).toEqual({ given: 0, withdrawn: 1, deleted: 0 })
    expect(await fillOnce(s)).toEqual({ given: 0, withdrawn: 0, deleted: 0 })
    const [stream] = box.streams()!
    expect(stream!.given).not.toContain('d-9')
    expect(stream!.entries.map((e) => e.stream)).toEqual(Array.from({ length: 14 }, (_, i) => i + 1))
    expect(stream!.next).toBe(15)
  })

  it('cannot take out what was offered to the relay or acknowledged, nor says any was deleted that is only missing (review of #305)', async () => {
    const box = await outbox()
    const history = { 'test-person': twenty() }
    const s = steps(box, [viewer(1)], history)
    await fillOnce(s)
    await box.acknowledged('share-1', 5)
    const offered = box.streams()![0]!.entries.filter((e) => e.stream <= 8)
    await box.keepSealed('share-1', offered.map((e) => ({ stream: e.stream, previous: e.previous, record: e.record!, sealed: 'AAAA' })))
    await box.offering('share-1', offered.map((e) => e.stream), 1000)
    history['test-person'] = []
    // 9 to 15, never offered, go; 6 to 8 stay as they were.
    expect(await fillOnce(s)).toEqual({ given: 0, withdrawn: 7, deleted: 0 })
    const [stream] = box.streams()!
    expect(stream!.entries.map((e) => [e.stream, e.sealed])).toEqual([
      [6, 'AAAA'],
      [7, 'AAAA'],
      [8, 'AAAA'],
    ])
    expect(stream!.next).toBe(9)
  })

  it('follows one offered or acknowledged with its deletion, before anything new, once (KV-325)', async () => {
    const box = await outbox()
    const history = { 'test-person': twenty() }
    const gone: Record<string, string[]> = { 'test-person': [], 'someone-else': ['d-10'] }
    const s = steps(box, [viewer(1)], history, gone)
    await fillOnce(s)
    await box.acknowledged('share-1', 2)
    const offered = box.streams()![0]!.entries.filter((e) => e.stream <= 5)
    await box.keepSealed('share-1', offered.map((e) => ({ stream: e.stream, previous: e.previous, record: e.record!, sealed: 'AAAA' })))
    await box.offering('share-1', offered.map((e) => e.stream), 1000)
    // d-5 acknowledged, d-8 offered, d-19 neither, d-1 from before this viewer's start.
    const deleted = ['d-5', 'd-8', 'd-19', 'd-1']
    gone['test-person'] = deleted
    history['test-person'] = [...history['test-person'].filter((r) => !deleted.includes(r.id)), on(20)]
    expect(await fillOnce(s)).toEqual({ given: 1, withdrawn: 1, deleted: 2 })
    const [stream] = box.streams()!
    expect(stream!.given.slice(-3)).toEqual(['d-5', 'd-8', 'd-20'])
    expect(stream!.entries.slice(-3, -1).map((e) => e.record)).toEqual(['d-5', 'd-8'].map(deletionMessage))
    expect(stream!.given).not.toContain('d-19')
    expect(stream!.given).not.toContain('d-1')
    expect(await fillOnce(s)).toEqual({ given: 0, withdrawn: 0, deleted: 0 })
  })

  it('says nothing was deleted that the history still holds, until a pass finds it gone', async () => {
    const box = await outbox()
    const history = { 'test-person': twenty() }
    const s = steps(box, [viewer(1)], history, { 'test-person': ['d-8'] })
    await fillOnce(s)
    expect(await fillOnce(s)).toEqual({ given: 0, withdrawn: 0, deleted: 0 })
    history['test-person'] = history['test-person'].filter((r) => r.id !== 'd-8')
    // Never offered, so it is taken out, and nobody is told there was one.
    expect(await fillOnce(s)).toEqual({ given: 0, withdrawn: 1, deleted: 0 })
  })

  it('takes out nothing from a history that cannot be read, and says so', async () => {
    const box = await outbox()
    const history: Record<string, SessionRecord[]> = { 'test-person': twenty() }
    const s = steps(box, [viewer(1)], history)
    await fillOnce(s)
    const was = box.streams()
    delete history['test-person']
    expect(await fillOnce(s)).toEqual({ given: 0, withdrawn: 0, deleted: 0 })
    expect(s.failures).toHaveLength(1)
    expect(box.streams()).toEqual(was)
  })

  it('sends the pain note only to a viewer given it', async () => {
    const box = await outbox()
    const history = { 'test-person': [on(20, { answers: { painReported: true, painNote: 'knee' } })] }
    const ana = viewer(1, { approvedAt: at(1) })
    const ben = viewer(2, { approvedAt: at(1), painNote: true })
    await fillOnce(steps(box, [ana, ben], history))
    const [forAna, forBen] = box.streams()!
    expect(forAna!.entries[0]!.record).toBe(checkInMessage(toShared(history['test-person'][0]!, sharingWith(ana))!))
    expect(forAna!.entries[0]!.record).not.toContain('knee')
    expect(forBen!.entries[0]!.record).toContain('"painNote":"knee"')
  })

  it('gives nothing to a viewer pending or being removed, and drops the stream of one removed', async () => {
    const box = await outbox()
    const history = { 'test-person': twenty() }
    const s = steps(box, [viewer(1), viewer(2)], history)
    await fillOnce(s)
    expect(box.streams()!.map((x) => x.shareId)).toEqual(['share-1', 'share-2'])
    s.list = [viewer(1, { ending: at(21) }), viewer(2), viewer(3, { confirmed: false })]
    history['test-person'].push(on(22))
    expect(await fillOnce(s)).toEqual({ given: 1, withdrawn: 0, deleted: 0 })
    expect(box.streams()!.map((x) => x.shareId)).toEqual(['share-2'])
    s.list = [viewer(2)]
    expect(await fillOnce(s)).toEqual({ given: 0, withdrawn: 0, deleted: 0 })
    expect(s.failures).toEqual([])
  })

  it('gives and drops nothing while the list cannot be told', async () => {
    const box = await outbox()
    const history = { 'test-person': twenty() }
    const s = steps(box, [viewer(1)], history)
    await fillOnce(s)
    s.list = null
    history['test-person'].push(on(22))
    expect(await fillOnce(s)).toEqual({ skipped: 'list' })
    expect(box.streams()!.map((x) => x.given.length)).toEqual([15])
  })

  it('gives nothing while the outbox is not kept, and says why', async () => {
    const early = await outbox({ ...ours, encrypts: false })
    expect(await fillOnce(steps(early, [viewer(1)], { 'test-person': twenty() }))).toEqual({ skipped: 'not-yet' })
    expect(early.streams()).toEqual([])
  })

  it('says when a check-in was left out as too long to send, and gives the rest (review of #303)', async () => {
    const box = await outbox()
    const s = steps(box, [viewer(1)], { 'test-person': twenty() })
    s.outbox = {
      ...box,
      give: async (who, items) => {
        const made = await box.give(who, items.filter((x) => x.id !== 'd-7'))
        return { ...made, skipped: ['d-7'] }
      },
    }
    expect(await fillOnce(s)).toEqual({ given: 14, withdrawn: 0, deleted: 0 })
    expect(s.failures).toHaveLength(1)
    expect(String(s.failures[0])).toMatch(/1 check-in\(s\) were too long to seal and send.*: d-7$/)
  })

  it('fills every other viewer when one cannot be, and says which failed', async () => {
    const box = await outbox()
    const s = steps(box, [viewer(1, { personId: 'gone' }), viewer(2)], { 'test-person': twenty() })
    expect(await fillOnce(s)).toEqual({ given: 15, withdrawn: 0, deleted: 0 })
    expect(s.failures).toEqual([new Error('no history for gone')])
    expect(box.streams()!.map((x) => x.shareId)).toEqual(['share-2'])
  })
})

describe('while the relay says sharing has ended (review of #343)', () => {
  it('gives no check-in, and still takes out the deleted and tells phones of them', async () => {
    const box = await outbox()
    const history = { 'test-person': twenty() }
    const gone: Record<string, string[]> = {}
    const s = steps(box, [viewer(1)], history, gone)
    await fillOnce(s)
    const first = box.streams()![0]!.entries[0]!
    await box.keepSealed('share-1', [{ stream: 1, previous: first.previous, record: first.record!, sealed: 'AAAA' }])
    await box.offering('share-1', [1], 1000)
    const [offered, unsent] = [box.streams()![0]!.given[0]!, box.streams()![0]!.given[1]!]
    history['test-person'] = [...history['test-person'], on(20)].filter((r) => r.id !== offered && r.id !== unsent)
    gone['test-person'] = [offered, unsent]
    expect(await fillOnce(s, true)).toEqual({ given: 0, withdrawn: 1, deleted: 1 })
    expect(box.streams()![0]!.given).not.toContain('d-20')
    expect(await fillOnce(s)).toMatchObject({ given: 1 })
  })

  it('gives if any fill that shares the pass would', async () => {
    const box = await outbox()
    const filler = createOutboxFiller(steps(box, [viewer(1)], { 'test-person': twenty() }))
    await filler.fill(true)
    expect(box.streams()).toEqual([])
    await Promise.all([filler.fill(true), filler.fill(), filler.fill(true)])
    expect(box.streams()![0]!.given).toHaveLength(15)
  })
})

describe('createOutboxFiller: never waited on, and never one pass too few', () => {
  it('runs a pass after one already running, for a check-in saved while it ran', async () => {
    const box = await outbox()
    const history = { 'test-person': twenty() }
    const s = steps(box, [viewer(1)], history)
    // The first pass holds on its history read until the check-in below is saved.
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    const read = s.sessions
    let reads = 0
    s.sessions = async (id) => {
      const records = await read(id)
      if ((reads += 1) === 1) await held
      return records
    }
    const filler = createOutboxFiller(s)
    const first = filler.fill()
    await vi.waitFor(() => expect(reads).toBe(1))
    history['test-person'].push(on(20))
    const second = filler.fill()
    const third = filler.fill()
    expect(third).toBe(second)
    release()
    await Promise.all([first, second])
    expect(reads).toBe(2)
    expect(box.streams()![0]!.given.at(-1)).toBe('d-20')
  })

  it('never rejects, and says what failed', async () => {
    const box = await outbox()
    const s = steps(box, [viewer(1)], { 'test-person': twenty() })
    s.outbox = { ...box, load: () => Promise.resolve('ready'), keepOnly: () => Promise.reject(new Error('disk full')) }
    await expect(createOutboxFiller(s).fill()).resolves.toBeUndefined()
    expect(s.failures).toEqual([new Error('disk full')])
  })
})

describe('tellingOnChange: the outbox hears of every change to who is sent to', () => {
  const store = (): ViewerStore => ({
    load: vi.fn(),
    status: vi.fn(),
    setAside: vi.fn(() => Promise.resolve()),
    putBack: vi.fn(() => Promise.resolve()),
    list: vi.fn(),
    pending: vi.fn(),
    add: vi.fn(() => Promise.resolve({ ok: false, declined: true } as const)),
    confirm: vi.fn(() => Promise.resolve(viewer(1))),
    drop: vi.fn(() => Promise.resolve()),
    end: vi.fn(() => Promise.resolve(viewer(1))),
    forget: vi.fn(() => Promise.reject(new Error('not being removed'))),
    clear: vi.fn(() => Promise.resolve()),
    removed: vi.fn(() => []),
    endedAtRelay: vi.fn(() => Promise.resolve()),
    cards: { now: () => null, making: vi.fn(), made: vi.fn(), settled: vi.fn(), voided: vi.fn(), used: vi.fn() },
    disagreed: { now: () => null, note: vi.fn(() => Promise.resolve()), clear: vi.fn(() => Promise.resolve()) },
  })

  it('after a confirmation or a removal, once made, and not for a change refused', async () => {
    const changed = vi.fn()
    const told = tellingOnChange(store(), changed)
    expect(await told.confirm('share-1')).toEqual(viewer(1))
    expect(changed).toHaveBeenCalledTimes(1)
    await told.end('share-1')
    expect(changed).toHaveBeenCalledTimes(2)
    await told.clear()
    expect(changed).toHaveBeenCalledTimes(3)
    await expect(told.forget('share-1', true)).rejects.toThrow('not being removed')
    expect(changed).toHaveBeenCalledTimes(3)
  })

  it('wraps every method of the store that changes who is sent to, and a new method fails until it is sorted (review of #303)', async () => {
    // Every method `createViewerStore` returns, each said to change who is sent to or what
    // they get, or not. A method added later — a pain-note toggle, say — is in neither list,
    // and fails here until someone decides whether the outbox must hear of it.
    const CHANGES = ['confirm', 'end', 'forget', 'clear', 'setAside', 'putBack']
    const NOT = ['load', 'status', 'list', 'pending', 'add', 'drop', 'removed', 'endedAtRelay', 'disagreed', 'cards']
    const dir = await mkdtemp(join(tmpdir(), 'kinvue-outbox-fill-'))
    dirs.push(dir)
    const real = createViewerStore(join(dir, 'viewers.json'), ours, { isPerson: () => Promise.resolve(true) })
    expect(Object.keys(real).sort()).toEqual([...CHANGES, ...NOT].sort())
    const told = tellingOnChange(real, () => undefined)
    const wrapped = (Object.keys(real) as (keyof ViewerStore)[]).filter((k) => told[k] !== real[k])
    expect(wrapped.sort()).toEqual([...CHANGES].sort())
  })

  it('not for one that changes nobody sent to', async () => {
    const changed = vi.fn()
    const told = tellingOnChange(store(), changed)
    await told.add({ personId: 'p', viewer: viewer(1).viewer, name: 'A', painNote: false }, () =>
      Promise.resolve({ from: null }),
    )
    await told.drop('share-1')
    expect(changed).not.toHaveBeenCalled()
  })
})

describe('main puts back what a start-again left part way, as it starts (second review of #358)', () => {
  it('before the page can ask anything, and before the outbox is first filled', () => {
    const text = readFileSync(join(__dirname, '../main/index.ts'), 'utf8')
    const at = text.indexOf('  await sharing.undoUnfinished();\n')
    expect(at).toBeGreaterThan(text.indexOf('const sharing = createSharing('))
    expect(text.indexOf('  registerIpc(store,')).toBeGreaterThan(at)
    expect(text.indexOf('  changed();\n')).toBeGreaterThan(at)
  })
})

describe('main fills and sends the outbox wherever what is sent may have changed (KV-304)', () => {
  const source = ts.createSourceFile(
    'index.ts',
    readFileSync(join(__dirname, '../main/index.ts'), 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  )
  const nodes: ts.Node[] = []
  const walk = (node: ts.Node): void => {
    nodes.push(node)
    ts.forEachChild(node, walk)
  }
  walk(source)
  const text = (node: ts.Node): string => node.getText(source)
  const calls = (within: ts.Node, callee: string): ts.CallExpression[] =>
    nodes.filter(
      (n): n is ts.CallExpression =>
        ts.isCallExpression(n) &&
        text(n.expression) === callee &&
        n.pos >= within.pos &&
        n.end <= within.end,
    )
  /** The listener `handle(channel, …)` registers. */
  const listener = (channel: string): ts.Node => {
    const call = nodes.find(
      (n): n is ts.CallExpression =>
        ts.isCallExpression(n) &&
        text(n.expression) === 'handle' &&
        n.arguments[0] !== undefined &&
        ts.isStringLiteral(n.arguments[0]) &&
        n.arguments[0].text === channel,
    )
    if (call?.arguments[1] === undefined) throw new Error(`no listener for ${channel}`)
    return call.arguments[1]
  }
  const declared = (name: string): ts.VariableDeclaration => {
    const found = nodes.find(
      (n): n is ts.VariableDeclaration => ts.isVariableDeclaration(n) && text(n.name) === name,
    )
    if (found === undefined) throw new Error(`no ${name}`)
    return found
  }
  /** Whether `within` calls `outbox.changed()` after its one call to `callee`. */
  const changedAfter = (within: ts.Node, callee: string): boolean => {
    const [made, ...more] = calls(within, callee)
    expect(more).toEqual([])
    return calls(within, 'outbox.changed').some((f) => made !== undefined && f.pos > made.end)
  }

  it('after a check-in is saved, after every restore, after a deletion and after starting a new history', () => {
    expect(changedAfter(listener('checkin:submit'), 'checkIn.submit')).toBe(true)
    expect(changedAfter(declared('restoring'), 'store.restore')).toBe(true)
    expect(changedAfter(listener('history:restoreConfirmed'), 'store.restore')).toBe(true)
    expect(changedAfter(listener('history:remove'), 'store.remove')).toBe(true)
    expect(changedAfter(listener('sessions:startNewHistory'), 'store.startNewHistory')).toBe(true)
  })

  it('after a relay is set, and after enrolling, so whoever it forgot or never ended is put right (KV-351)', () => {
    expect(changedAfter(listener('sharing:setRelay'), 'sharing.setRelay')).toBe(true)
    expect(changedAfter(listener('sharing:enrol'), 'sharing.enrol')).toBe(true)
  })

  it('after a card is made, so one not written as made is settled from the relay that has it (KV-352)', () => {
    expect(changedAfter(listener('sharing:makeCard'), 'sharing.makeCard')).toBe(true)
  })

  it('after a card is called off, which the relay may not have heard, and tells an open page (KV-352)', () => {
    expect(changedAfter(listener('sharing:cancelCard'), 'sharing.cancelCard')).toBe(true)
    const [made] = calls(source, 'createViewerStore')
    expect(made !== undefined && /noted:[^]*send\("sharing:noted"\)/.test(text(made))).toBe(true)
  })

  it('fills, then sends, in the sender\u2019s one queue, and never waits on either (review of #305)', () => {
    const changed = declared('changed').initializer
    expect(changed !== undefined && text(changed).replace(/\s+/g, ' ')).toBe('(): void => { void sender.send(); }')
    const [made] = calls(source, 'createOutboxSender')
    expect(made !== undefined && /fill: \(ended\) => filler\.fill\(ended\)/.test(text(made))).toBe(true)
    // Nothing else fills: a fill outside the queue could run while a pass posts.
    expect(calls(source, 'filler.fill')).toHaveLength(1)
    const awaited = nodes.filter(
      (n) => ts.isAwaitExpression(n) && /changed|filler\.fill|sender\.send/.test(text(n.expression)),
    )
    expect(awaited.map(text)).toEqual([])
  })

  it('tells the filler what was deleted here from the store that kept it (KV-325)', () => {
    const [filler] = calls(source, 'createOutboxFiller')
    expect(filler !== undefined && /deleted: \(personId\) => store\.deleted\(personId\)/.test(text(filler))).toBe(true)
  })

  it('on each change to who is sent to, filling and sending from the list itself', () => {
    // Sharing is handed the list that tells; the filler and the sender read the one that
    // does not, so neither can start another pass.
    const viewers = declared('viewers').initializer
    expect(viewers !== undefined && text(viewers)).toBe('tellingOnChange(listed, changed)')
    const [sharing] = calls(source, 'createSharing')
    expect(sharing !== undefined && /\bviewers,/.test(text(sharing))).toBe(true)
    for (const made of ['createOutboxFiller', 'createOutboxSender']) {
      const [call] = calls(source, made)
      expect(call !== undefined && /viewers: listed\b/.test(text(call))).toBe(true)
    }
  })

  it('sends through sharing\u2019s relay and the key store\u2019s sealer, holding neither', () => {
    const [call] = calls(source, 'createOutboxSender')
    const said = call === undefined ? '' : text(call)
    expect(said).toMatch(/relay: \(\) => sharing\.relayToSend\(\)/)
    expect(said).toMatch(/sealer: \(\) => \{\s*const sealer = deviceKeys\.sealer\(\);/)
    // Kept but not readable yet is tried again soon, not taken for none (review of #305).
    expect(said).toMatch(/now === "unread" \|\| now === "not-yet" \|\| now === "locked" \? "later" : null/)
  })

  it('when the app starts, once its window is up', () => {
    // A `changed();` in the block that starts the app, after its `createWindow();`.
    const blocks = nodes.filter((n): n is ts.Block => ts.isBlock(n))
    const starting = blocks.filter((b) => {
      const said = b.statements.map(text)
      const window = said.indexOf('createWindow();')
      return window !== -1 && said.indexOf('changed();', window) > window
    })
    expect(starting).toHaveLength(1)
  })
})
