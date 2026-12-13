import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ts from 'typescript'
import type { SessionRecord } from '@kinvue/core/session/types'
import { shareSet, shareSetStart, toShared } from '@kinvue/core/share'
import { checkInMessage } from '@kinvue/core/sync/message'
import { session } from '../../core/tests/helpers'
import type { TrustCipher } from '../main/cipher'
import { type ApprovedViewer, sharingWith, type ViewerStore } from '../main/device-viewers'
import { createOutboxFiller, fillOnce, type FillSteps, tellingOnChange } from '../main/outbox-fill'
import { createOutboxStore, type OutboxStore } from '../main/outbox'

/**
 * Filling the outbox (KV-302): who is given what, and that nothing waits on it. The list of
 * who has access is a stand-in; the outbox is the real store over a stand-in cipher.
 */

const ours: TrustCipher = {
  holdsKey: true,
  encrypts: true,
  available: () => true,
  lockedLooksLikeForeign: false,
  seal: (text) => Buffer.from(`ours:${text}`).toString('base64'),
  open: (sealed) => Buffer.from(sealed, 'base64').toString().slice('ours:'.length),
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
  confirmed: true,
  ending: null,
  ...changes,
})

function steps(
  box: OutboxStore,
  list: ApprovedViewer[] | null,
  history: Record<string, SessionRecord[]>,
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
    expect(await fillOnce(steps(box, [ana], history))).toEqual({ given: 15 })
    const [stream] = box.streams()!
    const chosen = shareSet(history['test-person'], 'test-person', sharingWith(ana))
    expect(stream!.from).toBe(shareSetStart(history['test-person'], 'test-person')!.capturedAt)
    expect(stream!.given).toEqual(chosen.map((r) => r.id))
    expect(stream!.entries.map((e) => e.record)).toEqual(chosen.map(checkInMessage))
    expect(stream!.viewer).toBe(ana.viewer.key)
  })

  it('gives a later check-in on its own, from the day the share began, however the usual has moved', async () => {
    const box = await outbox()
    const history = { 'test-person': twenty() }
    const s = steps(box, [viewer(1)], history)
    await fillOnce(s)
    const began = box.streams()![0]!.from
    history['test-person'].push(...Array.from({ length: 10 }, (_, i) => on(20 + i)))
    // Today's usual begins ten days later; the stream still began where it did.
    expect(shareSetStart(history['test-person'], 'test-person')!.capturedAt > began).toBe(true)
    expect(await fillOnce(s)).toEqual({ given: 10 })
    expect(await fillOnce(s)).toEqual({ given: 0 })
    const [stream] = box.streams()!
    expect(stream!.from).toBe(began)
    expect(stream!.given.slice(-10)).toEqual(Array.from({ length: 10 }, (_, i) => `d-${20 + i}`))
  })

  it('works out a stream that opens late from the check-ins taken by the approval', async () => {
    // The outbox would not open at approval; by the time it does, ten more check-ins are in.
    const box = await outbox()
    const history = { 'test-person': [...twenty(), ...Array.from({ length: 10 }, (_, i) => on(20 + i))] }
    await fillOnce(steps(box, [viewer(1)], history))
    expect(box.streams()![0]!.from).toBe(at(5))
    expect(box.streams()![0]!.given).toHaveLength(25)
  })

  it('never reaches further back than the stream began, whatever a restore brings', async () => {
    // Approved with ten check-ins: the share began at the first. A restore then brings ten
    // older ones, and worked out again the share would begin five days earlier; the stream
    // keeps the day it began, so none of those is given (KV-32: agreeing today shares only
    // what the person was shown).
    const box = await outbox()
    const history = { 'test-person': Array.from({ length: 10 }, (_, i) => on(10 + i)) }
    const s = steps(box, [viewer(1)], history)
    await fillOnce(s)
    expect(box.streams()![0]!.from).toBe(at(10))
    history['test-person'].unshift(...Array.from({ length: 10 }, (_, i) => on(i)))
    expect(await fillOnce(s)).toEqual({ given: 0 })
    expect(box.streams()![0]!.given).toEqual(Array.from({ length: 10 }, (_, i) => `d-${10 + i}`))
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
    expect(await fillOnce(s)).toEqual({ given: 1 })
    expect(box.streams()!.map((x) => x.shareId)).toEqual(['share-2'])
    s.list = [viewer(2)]
    expect(await fillOnce(s)).toEqual({ given: 0 })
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

  it('fills every other viewer when one cannot be, and says which failed', async () => {
    const box = await outbox()
    const s = steps(box, [viewer(1, { personId: 'gone' }), viewer(2)], { 'test-person': twenty() })
    expect(await fillOnce(s)).toEqual({ given: 15 })
    expect(s.failures).toEqual([new Error('no history for gone')])
    expect(box.streams()!.map((x) => x.shareId)).toEqual(['share-2'])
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
    list: vi.fn(),
    pending: vi.fn(),
    add: vi.fn(() => Promise.resolve({ ok: false, declined: true } as const)),
    confirm: vi.fn(() => Promise.resolve(viewer(1))),
    drop: vi.fn(() => Promise.resolve()),
    end: vi.fn(() => Promise.resolve(viewer(1))),
    forget: vi.fn(() => Promise.reject(new Error('not being removed'))),
  })

  it('after a confirmation or a removal, once made, and not for a change refused', async () => {
    const changed = vi.fn()
    const told = tellingOnChange(store(), changed)
    expect(await told.confirm('share-1')).toEqual(viewer(1))
    expect(changed).toHaveBeenCalledTimes(1)
    await told.end('share-1')
    expect(changed).toHaveBeenCalledTimes(2)
    await expect(told.forget('share-1')).rejects.toThrow('not being removed')
    expect(changed).toHaveBeenCalledTimes(2)
  })

  it('not for one that changes nobody sent to', async () => {
    const changed = vi.fn()
    const told = tellingOnChange(store(), changed)
    await told.add({ personId: 'p', viewer: viewer(1).viewer, name: 'A', painNote: false }, () => Promise.resolve(true))
    await told.drop('share-1')
    expect(changed).not.toHaveBeenCalled()
  })
})

describe('main fills the outbox wherever what is sent may have changed (KV-302)', () => {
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
  /** Whether `within` calls `fillOutbox()` after its one call to `callee`. */
  const fillsAfter = (within: ts.Node, callee: string): boolean => {
    const [made, ...more] = calls(within, callee)
    expect(more).toEqual([])
    return calls(within, 'fillOutbox').some((f) => made !== undefined && f.pos > made.end)
  }

  it('after a check-in is saved, and after every restore', () => {
    expect(fillsAfter(listener('checkin:submit'), 'checkIn.submit')).toBe(true)
    expect(fillsAfter(declared('restoring'), 'store.restore')).toBe(true)
    expect(fillsAfter(listener('history:restoreConfirmed'), 'store.restore')).toBe(true)
  })

  it('never waits on it', () => {
    const awaited = nodes.filter(
      (n) => ts.isAwaitExpression(n) && /fillOutbox|filler\.fill/.test(text(n.expression)),
    )
    expect(awaited.map(text)).toEqual([])
  })

  it('on each change to who is sent to, and fills from the list itself', () => {
    // Sharing is handed the list that tells; the filler reads the one that does not, so a
    // fill cannot start another.
    const viewers = declared('viewers').initializer
    expect(viewers !== undefined && text(viewers)).toBe('tellingOnChange(listed, fillOutbox)')
    const [sharing] = calls(source, 'createSharing')
    expect(sharing !== undefined && /\bviewers,/.test(text(sharing))).toBe(true)
    const [filler] = calls(source, 'createOutboxFiller')
    expect(filler !== undefined && /viewers: listed\b/.test(text(filler))).toBe(true)
  })

  it('when the app starts, once its window is up', () => {
    // A `fillOutbox();` in the block that starts the app, after its `createWindow();`.
    const blocks = nodes.filter((n): n is ts.Block => ts.isBlock(n))
    const starting = blocks.filter((b) => {
      const said = b.statements.map(text)
      const window = said.indexOf('createWindow();')
      return window !== -1 && said.indexOf('fillOutbox();', window) > window
    })
    expect(starting).toHaveLength(1)
  })
})
