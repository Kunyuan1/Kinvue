import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DELIVERY_RETENTION_MS } from '@kinvue/core/sync/protocol'
import { createAccessShownStore, offersIn } from '../main/access-shown'
import type { TrustCipher } from '../main/cipher'
import type { ApprovedViewer } from '../main/device-viewers'
import { ACCESS_SHOWN_EVERY_MS, offerLine } from '../shared/sharing'

/**
 * When each person was last shown who can see their check-ins (KV-313): when it is next
 * due, and the sealed file that keeps the date, which fails towards showing it.
 */

const DAY = 24 * 60 * 60 * 1000
const NOW = Date.UTC(2026, 11, 27, 15, 0)
const PAT = '4f1c2a7e-9b3d-4e5f-8a6b-1c2d3e4f5a6b'
const SAM = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d'
const ago = (days: number): string => new Date(NOW - days * DAY).toISOString()

const viewer = (personId: string, approvedAt: string): ApprovedViewer => ({
  shareId: `share-${personId}-${approvedAt}`,
  personId,
  viewer: { key: 'k', receiveKey: 'r' },
  name: 'Ana',
  painNote: false,
  approvedAt,
  from: null,
  confirmed: true,
  ending: null,
})
const offers = (list: ApprovedViewer[], shown: Record<string, string> = {}) =>
  offersIn(list, (id) => shown[id] ?? null, NOW)

describe('when the list is due', () => {
  it('is four weeks, inside the time the relay keeps a fetch by at least a day’s check-in', () => {
    expect(ACCESS_SHOWN_EVERY_MS).toBe(28 * DAY)
    expect(ACCESS_SHOWN_EVERY_MS + DAY).toBeLessThan(DELIVERY_RETENTION_MS)
  })

  it('is four weeks after it was last shown, and not a moment before', () => {
    const list = [viewer(PAT, ago(200))]
    expect(offers(list, { [PAT]: ago(28) })).toEqual([
      { personId: PAT, last: ago(28), next: ago(0), due: true },
    ])
    const early = new Date(NOW - 28 * DAY + 1).toISOString()
    expect(offers(list, { [PAT]: early })[0]).toMatchObject({ last: early, due: false })
  })

  it('is four weeks after the first person was let in, when it has never been shown', () => {
    expect(offers([viewer(PAT, ago(28)), viewer(PAT, ago(1))])[0]).toMatchObject({ last: null, due: true })
    expect(offers([viewer(PAT, ago(27)), viewer(PAT, ago(1))])[0]).toMatchObject({
      last: null,
      next: new Date(NOW + DAY).toISOString(),
      due: false,
    })
  })

  it('does not count a showing from before everyone on the list now', () => {
    expect(offers([viewer(PAT, ago(3))], { [PAT]: ago(100) })[0]).toMatchObject({ due: false })
  })

  it('goes by the approval when the date kept is still to come, which cannot put it off', () => {
    const kept = { [PAT]: new Date(NOW + 400 * DAY).toISOString() }
    expect(offers([viewer(PAT, ago(40))], kept)).toEqual([
      { personId: PAT, last: null, next: ago(12), due: true },
    ])
  })

  it('is due now when even the approval is still to come', () => {
    expect(offers([viewer(PAT, ago(-5))])[0]).toMatchObject({ next: ago(0), due: true })
  })

  it('is each person’s own', () => {
    const list = [viewer(PAT, ago(100)), viewer(SAM, ago(100)), viewer(PAT, ago(50))]
    expect(offers(list, { [PAT]: ago(1) }).map((o) => [o.personId, o.due])).toEqual([
      [PAT, false],
      [SAM, true],
    ])
    expect(offers([])).toEqual([])
  })
})

describe('saying when, in the sharing section', () => {
  const day = (iso: string): string =>
    new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' })
  const offer = { personId: PAT, last: ago(3), next: ago(-25), due: false }

  it('says after whose check-in, never that anyone in particular saw it', () => {
    expect(offerLine("Pat's", offer)).toBe(
      `This list was last shown, and closed, after a check-in of Pat's on ${day(ago(3))}. ` +
        `It is shown again after Pat's first check-in from ${day(ago(-25))}.`,
    )
    expect(offerLine("Pat's", { ...offer, last: null })).toBe(
      `This list is shown, without anyone asking, after Pat's first check-in from ${day(ago(-25))}.`,
    )
    expect(offerLine("Pat's", { ...offer, due: true })).toMatch(/shown again after Pat's next check-in\.$/)
  })
})

describe('the date kept', () => {
  let dir: string
  let path: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kinvue-shown-'))
    path = join(dir, 'access-shown.json')
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    await rm(dir, { recursive: true, force: true })
  })

  const state = { holds: true, landed: true, reachable: true, mark: 'v11' }
  const cipher = (s: Partial<typeof state> = {}): TrustCipher => {
    const now = { ...state, ...s }
    return {
      holdsKey: now.holds,
      encrypts: now.holds && now.landed,
      lockedLooksLikeForeign: false,
      available: () => now.reachable,
      seal: (text) => Buffer.from(`${now.mark}:${text}`).toString('base64'),
      open: (sealed) => Buffer.from(sealed, 'base64').toString().replace(/^v1[01]:/, ''),
      keyed: (sealed) => Buffer.from(sealed, 'base64').toString().startsWith('v11:'),
    }
  }

  it('is read back by another run, for the person it was kept for alone', async () => {
    await createAccessShownStore(path, cipher()).mark(PAT, new Date(NOW), [PAT, SAM])
    const shown = await createAccessShownStore(path, cipher()).read()
    expect(shown(PAT)).toBe(ago(0))
    expect(shown(SAM)).toBeNull()
  })

  it('is sealed: neither the date nor whose it is can be read in the file', async () => {
    await createAccessShownStore(path, cipher()).mark(PAT, new Date(NOW), [PAT])
    const text = await readFile(path, 'utf8')
    expect(text).not.toContain(PAT)
    expect(text).not.toContain(ago(0))
  })

  it('keeps the others who still share, and nobody who does not', async () => {
    const store = createAccessShownStore(path, cipher())
    await store.mark(SAM, new Date(NOW - DAY), [PAT, SAM])
    await store.mark(PAT, new Date(NOW), [PAT, SAM])
    expect((await store.read())(SAM)).toBe(ago(1))
    await store.mark(PAT, new Date(NOW), [PAT])
    expect((await store.read())(SAM)).toBeNull()
  })

  it('loses neither of two kept at once', async () => {
    const store = createAccessShownStore(path, cipher())
    await Promise.all([PAT, SAM].map((id) => store.mark(id, new Date(NOW), [PAT, SAM])))
    const shown = await store.read()
    expect([shown(PAT), shown(SAM)]).toEqual([ago(0), ago(0)])
  })

  const seal = (inside: unknown, mark = 'v11'): string =>
    JSON.stringify({
      version: 1,
      sealed: Buffer.from(`${mark}:${JSON.stringify(inside)}`).toString('base64'),
    })
  it.each([
    ['is not JSON', 'nonsense'],
    ['is written by hand, unsealed', JSON.stringify({ version: 1, shown: { [PAT]: ago(0) } })],
    ['is sealed under a key any install holds', seal({ shown: { [PAT]: ago(0) } }, 'v10')],
    ['is of another version', seal({ shown: { [PAT]: ago(0) } }).replace('"version":1', '"version":2')],
    ['holds no dates', seal({})],
    ['holds something that is not a date', seal({ shown: { [PAT]: 'yesterday' } })],
  ])('is not known when the file %s, and is written over the next time it is shown', async (_, text) => {
    await writeFile(path, text)
    const store = createAccessShownStore(path, cipher())
    expect((await store.read())(PAT)).toBeNull()
    await store.mark(PAT, new Date(NOW), [PAT])
    expect((await store.read())(PAT)).toBe(ago(0))
  })

  it('is not known while the key store is out of reach', async () => {
    await createAccessShownStore(path, cipher()).mark(PAT, new Date(NOW), [PAT])
    expect((await createAccessShownStore(path, cipher({ reachable: false })).read())(PAT)).toBeNull()
  })

  it.each([
    ['holds no key', { holds: false }],
    ['has no key saved yet', { landed: false }],
    ['is out of reach', { reachable: false }],
    ['seals under a key any install holds', { mark: 'v10' }],
  ])('is not kept where the key store %s, and what was kept stays', async (_, s) => {
    await createAccessShownStore(path, cipher()).mark(PAT, new Date(NOW - DAY), [PAT])
    const before = await readFile(path, 'utf8')
    await expect(createAccessShownStore(path, cipher(s)).mark(PAT, new Date(NOW), [PAT])).rejects.toThrow()
    expect(await readFile(path, 'utf8')).toBe(before)
  })
})
