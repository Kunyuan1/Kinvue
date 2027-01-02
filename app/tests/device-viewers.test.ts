import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEMO_PERSON_ID, MAX_NAME_LENGTH } from '@kinvue/core/session/people'
import { toShared } from '@kinvue/core/share'
import type { Keys } from '@kinvue/core/sync/protocol'
import { session } from '../../core/tests/helpers'
import type { TrustCipher } from '../main/cipher'
import {
  APPROVAL_PROBLEM,
  createViewerStore,
  sharingWith,
  type Approval,
  type ApprovedViewer,
  type CardCame,
  type Consent,
  type ViewerStore,
} from '../main/device-viewers'

/**
 * The check-in device's record of who has access (KV-286), with a stand-in for the
 * operating system's cipher whose readiness the test controls, as `device-keys.test.ts`
 * has.
 */

function cipher(
  name: string,
  state: {
    holds?: boolean
    landed?: boolean
    reachable?: boolean
    lockedLooksLikeForeign?: boolean
    sealRefused?: boolean
    /** Seals under a key anyone could seal with: Linux's `v10`. */
    unkeyed?: boolean
  } = {},
) {
  const s = {
    holds: true,
    landed: true,
    reachable: true,
    lockedLooksLikeForeign: false,
    sealRefused: false,
    unkeyed: false,
    ...state,
  }
  const c: TrustCipher & { s: typeof s } = {
    s,
    get holdsKey() {
      return s.holds
    },
    get encrypts() {
      return s.holds && s.landed
    },
    available: async () => s.reachable,
    get lockedLooksLikeForeign() {
      return s.lockedLooksLikeForeign
    },
    seal: async (text) => {
      if (s.sealRefused) throw new Error('Error while encrypting the text provided to encryptStringAsync.')
      return Buffer.from(`${name}:${text}`).toString('base64')
    },
    open: async (sealed) => {
      // A seal marked as Linux's `v10` opens like any other: what `keyed` is there for.
      const text = Buffer.from(sealed, 'base64').toString().replace(/^v10:/, '')
      if (!text.startsWith(`${name}:`)) throw new Error('not this key')
      return text.slice(name.length + 1)
    },
    keyed: (sealed) => !s.unkeyed && !Buffer.from(sealed, 'base64').toString().startsWith('v10:'),
  }
  return c
}

const dirs: string[] = []
async function listPath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'kinvue-device-viewers-'))
  dirs.push(dir)
  return join(dir, 'viewers.json')
}
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })))
})

const exists = (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    () => false,
  )

/** A public key's shape: 32 bytes as base64url, different for each `n`. */
const keyOf = (n: number): string => Buffer.alloc(32, n).toString('base64url')
const phone = (n: number): Keys => ({ key: keyOf(2 * n), receiveKey: keyOf(2 * n + 1) })

const PERSON = '4f1c2a7e-9b3d-4e5f-8a6b-1c2d3e4f5a6b'
const OTHER_PERSON = 'demo-margaret'
const AT = new Date('2026-12-08T10:00:00.000Z')

/** The people on this computer's list, as the history would say. */
const people = new Set([PERSON, OTHER_PERSON])
const isPerson = (id: string): Promise<boolean> => Promise.resolve(people.has(id))
/** `add`'s question, answered yes: `askFirst` is required (review of #297). */
const YES = (): Promise<Consent> => Promise.resolve({ from: null })

const approval = (changes: Partial<Approval> = {}): Approval => ({
  personId: PERSON,
  viewer: phone(1),
  name: 'Ana',
  painNote: false,
  ...changes,
})

/** What `cipher(name)` seals `text` to, without waiting for it. */
const sealedBy = (name: string, text: string): string =>
  Buffer.from(`${name}:${text}`).toString('base64')

/** A list file as `cipher('ours')` would seal `inside`. */
const sealedFile = (inside: unknown, version: unknown = 1): string =>
  JSON.stringify({ version, sealed: sealedBy('ours', JSON.stringify(inside)) })

const kept = (changes: Partial<ApprovedViewer> = {}): ApprovedViewer => ({
  shareId: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d',
  personId: PERSON,
  viewer: phone(1),
  name: 'Ana',
  painNote: false,
  approvedAt: AT.toISOString(),
  from: null,
  confirmed: true,
  ending: null,
  ...changes,
})

/** Kept and confirmed, as a pairing the relay confirmed is: on the list from then on. */
async function admit(store: ViewerStore, asked: Approval): Promise<ApprovedViewer> {
  const added = await store.add(asked, YES)
  if (!added.ok) throw new Error(`not added: ${'problem' in added ? added.problem : 'declined'}`)
  return store.confirm(added.viewer.shareId)
}

describe('keeping a viewer', () => {
  it('starts with nobody, keeps one the person approved as pending, and lists it once confirmed', async () => {
    const path = await listPath()
    const store = createViewerStore(path, cipher('ours'), { isPerson, now: () => AT })
    expect(await store.load()).toBe('ready')
    expect(store.list()).toEqual([])
    expect(store.pending()).toEqual([])
    expect(await exists(path)).toBe(false)

    const added = await store.add(approval({ name: '  Ana ', painNote: true }), YES)
    const waiting = {
      shareId: expect.stringMatching(/^[0-9a-f-]{36}$/) as unknown,
      personId: PERSON,
      viewer: phone(1),
      name: 'Ana',
      painNote: true,
      approvedAt: AT.toISOString(),
      from: null,
      confirmed: false,
      ending: null,
    }
    expect(added).toEqual({ ok: true, viewer: waiting })
    // Kept before the relay is asked (review of #287): written, and on no list it is sent from.
    expect(store.list()).toEqual([])
    expect(store.pending()).toEqual([waiting])
    expect(await exists(path)).toBe(true)

    if (!added.ok) throw new Error('not added')
    const confirmed = await store.confirm(added.viewer.shareId)
    expect(confirmed).toEqual({ ...added.viewer, confirmed: true })
    expect(store.list()).toEqual([confirmed])
    expect(store.pending()).toEqual([])
  })

  it('gives each viewer a share id of its own, never the person’s', async () => {
    const store = createViewerStore(await listPath(), cipher('ours'), { isPerson })
    await admit(store, approval())
    await admit(store, approval({ viewer: phone(2), name: 'Ben' }))
    const [one, two] = store.list() ?? []
    expect(one?.shareId).not.toBe(two?.shareId)
    expect([one?.shareId, two?.shareId]).not.toContain(PERSON)
  })

  it('writes the list sealed, and never as itself', async () => {
    const path = await listPath()
    const store = createViewerStore(path, cipher('ours'), { isPerson, now: () => AT })
    await admit(store, approval())
    const text = await readFile(path, 'utf8')
    expect(text).not.toContain('Ana')
    expect(text).not.toContain(phone(1).key)
    expect(text).not.toContain(PERSON)
    const file = JSON.parse(text) as { version: unknown; sealed: string }
    expect(Object.keys(file).sort()).toEqual(['sealed', 'version'])
    expect(file.version).toBe(5)
    expect(JSON.parse(await cipher('ours').open(file.sealed))).toEqual({
      viewers: store.list(),
      removed: [],
      disagreed: null,
      cards: { current: null, making: null, void: [] },
    })
  })

  it('reads the same list back after a restart, oldest first', async () => {
    const path = await listPath()
    const store = createViewerStore(path, cipher('ours'), { isPerson })
    await admit(store, approval())
    await admit(store, approval({ viewer: phone(2), name: 'Ben' }))
    await store.add(approval({ viewer: phone(3), name: 'Cal' }), YES)
    const again = createViewerStore(path, cipher('ours'), { isPerson })
    expect(again.list()).toBeNull()
    expect(again.pending()).toBeNull()
    expect(await again.load()).toBe('ready')
    expect(again.list()).toEqual(store.list())
    expect(again.list()?.map((v) => v.name)).toEqual(['Ana', 'Ben'])
    expect(again.pending()?.map((v) => v.name)).toEqual(['Cal'])
  })

  it('hands out copies: a caller’s changes never reach the list', async () => {
    const store = createViewerStore(await listPath(), cipher('ours'), { isPerson })
    const added = await store.add(approval(), YES)
    if (!added.ok) throw new Error('not added')
    added.viewer.painNote = true
    added.viewer.viewer.key = keyOf(99)
    const waiting = store.pending()
    if (waiting?.[0] === undefined) throw new Error('none pending')
    waiting[0].viewer.receiveKey = keyOf(98)
    const confirmed = await store.confirm(added.viewer.shareId)
    confirmed.viewer.key = keyOf(97)
    const listed = store.list()
    if (listed?.[0] === undefined) throw new Error('none listed')
    listed[0].name = 'Someone else'
    expect(store.list()).toEqual([kept({ shareId: added.viewer.shareId, approvedAt: added.viewer.approvedAt })])
  })

  it('adds two at once one after the other, and refuses the same phone twice', async () => {
    const path = await listPath()
    const store = createViewerStore(path, cipher('ours'), { isPerson })
    const [one, two, three] = await Promise.all([
      store.add(approval(), YES),
      store.add(approval({ viewer: phone(2), name: 'Ben' }), YES),
      store.add(approval({ name: 'Ana again' }), YES),
    ])
    expect(one.ok && two.ok).toBe(true)
    expect(three).toEqual({ ok: false, problem: 'keys-held' })
    const again = createViewerStore(path, cipher('ours'), { isPerson })
    await again.load()
    expect(again.pending()?.map((v) => v.name)).toEqual(['Ana', 'Ben'])
  })
})

describe('confirming at the relay, and settling what it did not (review of #287)', () => {
  it('confirms only a viewer waiting here, and writes nothing otherwise', async () => {
    const path = await listPath()
    const store = createViewerStore(path, cipher('ours'), { isPerson })
    const ana = await admit(store, approval())
    const text = await readFile(path, 'utf8')
    await expect(store.confirm(ana.shareId)).rejects.toThrow('not waiting')
    await expect(store.confirm('no-such-share')).rejects.toThrow('not waiting')
    expect(await readFile(path, 'utf8')).toBe(text)
  })

  it('keeps the confirmation across a restart', async () => {
    const path = await listPath()
    const ana = await admit(createViewerStore(path, cipher('ours'), { isPerson }), approval())
    const again = createViewerStore(path, cipher('ours'), { isPerson })
    await again.load()
    expect(again.list()).toEqual([ana])
    expect(again.pending()).toEqual([])
  })

  it('drops a pending viewer the relay did not take, and frees their name', async () => {
    const path = await listPath()
    const store = createViewerStore(path, cipher('ours'), { isPerson })
    await admit(store, approval({ viewer: phone(2), name: 'Ben' }))
    const added = await store.add(approval(), YES)
    if (!added.ok) throw new Error('not added')
    await store.drop(added.viewer.shareId)
    expect(store.pending()).toEqual([])
    expect(store.list()?.map((v) => v.name)).toEqual(['Ben'])
    const again = createViewerStore(path, cipher('ours'), { isPerson })
    await again.load()
    expect(again.pending()).toEqual([])
    // Not their keys (review of #353): the phone makes new ones for each pairing.
    expect(await again.add(approval(), YES)).toEqual({ ok: false, problem: 'keys-removed' })
    expect((await again.add(approval({ viewer: phone(3) }), YES)).ok).toBe(true)
  })

  it('drops nothing for a share it does not keep, so settling can be asked twice', async () => {
    const path = await listPath()
    const store = createViewerStore(path, cipher('ours'), { isPerson })
    await admit(store, approval())
    const text = await readFile(path, 'utf8')
    await store.drop('no-such-share')
    expect(await readFile(path, 'utf8')).toBe(text)
  })

  it('never drops a confirmed viewer: ending a share is #45’s', async () => {
    const path = await listPath()
    const store = createViewerStore(path, cipher('ours'), { isPerson })
    const ana = await admit(store, approval())
    const text = await readFile(path, 'utf8')
    await expect(store.drop(ana.shareId)).rejects.toThrow('not done here')
    expect(store.list()).toEqual([ana])
    expect(await readFile(path, 'utf8')).toBe(text)
  })

  it('confirms and drops nothing over a list that will not open', async () => {
    const path = await listPath()
    await writeFile(path, 'not json')
    const store = createViewerStore(path, cipher('ours'), { isPerson })
    await expect(store.confirm(kept().shareId)).rejects.toThrow('kept as it is')
    await expect(store.drop(kept().shareId)).rejects.toThrow('kept as it is')
    expect(await readFile(path, 'utf8')).toBe('not json')
  })

  it('confirms one at a time with what is added meanwhile', async () => {
    const path = await listPath()
    const store = createViewerStore(path, cipher('ours'), { isPerson })
    const added = await store.add(approval(), YES)
    if (!added.ok) throw new Error('not added')
    await Promise.all([
      store.confirm(added.viewer.shareId),
      store.add(approval({ viewer: phone(2), name: 'Ben' }), YES),
    ])
    const again = createViewerStore(path, cipher('ours'), { isPerson })
    await again.load()
    expect(again.list()?.map((v) => v.name)).toEqual(['Ana'])
    expect(again.pending()?.map((v) => v.name)).toEqual(['Ben'])
  })
})

describe('removing a viewer: kept as being removed until the relay has ended it (KV-300)', () => {
  const LATER = new Date('2026-12-14T09:00:00.000Z')

  it('marks a confirmed viewer as being removed, still listed, and written before the relay is asked', async () => {
    const path = await listPath()
    let at = AT
    const store = createViewerStore(path, cipher('ours'), { isPerson, now: () => at })
    const ana = await admit(store, approval())
    at = LATER
    const ending = await store.end(ana.shareId)
    expect(ending).toEqual({ ...ana, ending: LATER.toISOString() })
    expect(store.list()).toEqual([ending])
    // Across a restart: the removal is the person's, not to be forgotten by a crash.
    const again = createViewerStore(path, cipher('ours'), { isPerson })
    await again.load()
    expect(again.list()).toEqual([ending])
  })

  it('sends nothing to a viewer being removed', () => {
    expect(() => sharingWith(kept({ ending: AT.toISOString() }))).toThrow('being removed')
  })

  it('gives back a viewer already being removed, writing nothing, so a removal can be asked again', async () => {
    const path = await listPath()
    const store = createViewerStore(path, cipher('ours'), { isPerson })
    const ana = await admit(store, approval())
    const ending = await store.end(ana.shareId)
    const text = await readFile(path, 'utf8')
    expect(await store.end(ana.shareId)).toEqual(ending)
    expect(await readFile(path, 'utf8')).toBe(text)
  })

  it('removes nobody who is not confirmed here, and writes nothing', async () => {
    const path = await listPath()
    const store = createViewerStore(path, cipher('ours'), { isPerson })
    const added = await store.add(approval(), YES)
    if (!added.ok) throw new Error('not added')
    const text = await readFile(path, 'utf8')
    await expect(store.end(added.viewer.shareId)).rejects.toThrow('not someone on the list')
    await expect(store.end('no-such-share')).rejects.toThrow('not someone on the list')
    expect(await readFile(path, 'utf8')).toBe(text)
  })

  it('takes a viewer off the list only once they are being removed, and frees their name', async () => {
    const path = await listPath()
    const store = createViewerStore(path, cipher('ours'), { isPerson })
    const ana = await admit(store, approval())
    await admit(store, approval({ viewer: phone(2), name: 'Ben' }))
    const text = await readFile(path, 'utf8')
    // Never without the relay asked first.
    await expect(store.forget(ana.shareId, true)).rejects.toThrow('not being removed')
    expect(await readFile(path, 'utf8')).toBe(text)
    await store.end(ana.shareId)
    await store.forget(ana.shareId, true)
    expect(store.list()?.map((v) => v.name)).toEqual(['Ben'])
    // Asked twice, as settling may: nothing more.
    await store.forget(ana.shareId, true)
    const again = createViewerStore(path, cipher('ours'), { isPerson })
    await again.load()
    expect(again.list()?.map((v) => v.name)).toEqual(['Ben'])
    // Someone removed can be approved again (KV-31), by the same name. Their phone comes with new
    // keys: its signature that sharing ended names the old one (KV-317, KV-351).
    expect(await again.add(approval(), YES)).toEqual({ ok: false, problem: 'keys-removed' })
    expect((await again.add(approval({ viewer: phone(3) }), YES)).ok).toBe(true)
  })

  it('remembers whoever was taken off it by key and nothing else, after a restart too (KV-351)', async () => {
    const path = await listPath()
    const store = createViewerStore(path, cipher('ours'), { isPerson, now: () => AT })
    expect(store.removed()).toBeNull()
    await store.load()
    expect(store.removed()).toEqual([])
    const ana = await admit(store, approval())
    const ben = await admit(store, approval({ viewer: phone(2), name: 'Ben' }))
    await admit(store, approval({ viewer: phone(3), name: 'Cleo' }))
    await store.end(ana.shareId)
    // Not while the relay has yet to end it: they are on the list, as being removed.
    expect(store.removed()).toEqual([])
    await store.forget(ana.shareId, true)
    const gone = [{ key: ana.viewer.key, ended: true }]
    expect(store.removed()).toEqual(gone)
    // One never confirmed too (review of #353): a confirmation on its way could still let them in.
    const added = await store.add(approval({ viewer: phone(4), name: 'Dee' }), YES)
    if (!added.ok) throw new Error('not added')
    await store.drop(added.viewer.shareId)
    gone.push({ key: phone(4).key, ended: false })
    expect(store.removed()).toEqual(gone)
    // Everyone, by a card: the relay said that it ended them all.
    await store.clear()
    gone.push({ key: ben.viewer.key, ended: true }, { key: phone(3).key, ended: true })
    const again = createViewerStore(path, cipher('ours'), { isPerson })
    await again.load()
    expect(again.removed()).toEqual(gone)
    const sealed = (JSON.parse(await readFile(path, 'utf8')) as { sealed: string }).sealed
    const text = Buffer.from(sealed, 'base64').toString()
    expect(text).toContain(ana.viewer.key)
    expect(text).not.toMatch(/Ana|Ben|Cleo|Dee/)
  })

  it('notes that the relay has ended someone taken off without it, and writes nothing otherwise (review of #353)', async () => {
    const path = await listPath()
    const store = createViewerStore(path, cipher('ours'), { isPerson })
    await store.load()
    const ana = await admit(store, approval())
    await store.end(ana.shareId)
    await store.forget(ana.shareId, false)
    const ben = await admit(store, approval({ viewer: phone(3), name: 'Ben' }))
    await store.end(ben.shareId)
    await store.forget(ben.shareId, false)
    const other = { key: ben.viewer.key, ended: false }
    expect(store.removed()).toEqual([{ key: ana.viewer.key, ended: false }, other])
    await store.endedAtRelay(ana.viewer.key)
    const again = createViewerStore(path, cipher('ours'), { isPerson })
    await again.load()
    expect(again.removed()).toEqual([{ key: ana.viewer.key, ended: true }, other])
    // By when the file was written: the same list written again would read the same.
    const written = async (): Promise<bigint> => (await stat(path, { bigint: true })).mtimeNs
    const before = await written()
    await store.endedAtRelay(ana.viewer.key)
    await store.endedAtRelay(phone(2).key)
    expect(await written()).toBe(before)
  })

  it('says a phone taken off before is a problem, by either key, and asks the person nothing (review of #353)', async () => {
    const store = createViewerStore(await listPath(), cipher('ours'), { isPerson })
    await store.load()
    const ana = await admit(store, approval())
    await store.end(ana.shareId)
    await store.forget(ana.shareId, true)
    const ask = vi.fn(YES)
    const { key } = ana.viewer
    for (const viewer of [ana.viewer, { key, receiveKey: phone(2).receiveKey }, { key: phone(2).key, receiveKey: key }]) {
      expect(await store.add(approval({ viewer }), ask)).toEqual({ ok: false, problem: 'keys-removed' })
    }
    expect(ask).not.toHaveBeenCalled()
    expect(APPROVAL_PROBLEM['keys-removed']).toContain('Start again on the phone')
  })

  it('keeps when the relay was last found to have forgotten something, until it is closed (KV-351)', async () => {
    const path = await listPath()
    let at = AT
    const store = createViewerStore(path, cipher('ours'), { isPerson, now: () => at })
    await store.load()
    expect(store.disagreed.now()).toBeNull()
    await store.disagreed.clear()
    await expect(readFile(path, 'utf8')).rejects.toThrow('ENOENT')
    await store.disagreed.note({ card: 'works', calledOff: true, useLost: true })
    at = new Date(AT.getTime() + 86_400_000)
    await store.disagreed.note({ card: 'unsure', calledOff: false, useLost: false })
    await admit(store, approval())
    const again = createViewerStore(path, cipher('ours'), { isPerson })
    await again.load()
    // The last (review of #353): a card made since the first may be lost with the second.
    // And of the card, but for what it did, which stays said until the note is closed (KV-352).
    expect(again.disagreed.now()).toEqual({ at: at.toISOString(), card: 'unsure', calledOff: true, useLost: true })
    await again.disagreed.clear()
    expect(again.disagreed.now()).toBeNull()
    expect(again.list()).toHaveLength(1)
  })

  describe('the recovery cards made here (KV-352)', () => {
    const [ONE, TWO, THREE] = [phone(5).key, phone(6).key, phone(7).key]
    const address = 'https://relay.example'
    const made = async (path: string, ...keys: string[]): Promise<ViewerStore> => {
      const store = createViewerStore(path, cipher('ours'), { isPerson, now: () => AT })
      await store.load()
      for (const key of keys) await store.cards.made({ key, address, replaces: null })
      return store
    }
    const again = async (path: string): Promise<ViewerStore> => {
      const store = createViewerStore(path, cipher('ours'), { isPerson })
      await store.load()
      return store
    }

    it('keeps the one made last, and those it took the place of as void, across a restart', async () => {
      const path = await listPath()
      const store = await made(path, ONE)
      // The relay had another than was known here: that one is void as well.
      await store.cards.made({ key: TWO, address, replaces: THREE })
      expect((await again(path)).cards.now()).toEqual({
        current: { key: TWO, address, usedAt: null },
        making: null,
        void: [{ key: THREE, address, told: true }, { key: ONE, address, told: true }],
      })
    })

    it('keeps one called off, whether the relay heard, and never as unheard once it had', async () => {
      const path = await listPath()
      const store = await made(path, ONE)
      await store.cards.voided(ONE, address, false)
      expect(store.cards.now()).toEqual({ current: null, making: null, void: [{ key: ONE, address, told: false }] })
      await store.cards.voided(ONE, address, true)
      await store.cards.voided(ONE, address, false)
      expect((await again(path)).cards.now()).toEqual({ current: null, making: null, void: [{ key: ONE, address, told: true }] })
    })

    it('keeps when the one made last was used, and of no other', async () => {
      const path = await listPath()
      const store = await made(path, ONE, TWO)
      await store.cards.used(ONE, 7)
      expect(store.cards.now()?.current).toMatchObject({ key: TWO, usedAt: null })
      await store.cards.used(TWO, 8)
      expect((await again(path)).cards.now()?.current).toMatchObject({ key: TWO, usedAt: 8 })
    })

    // Second review of #354: a restored relay was given the card before, and the one on paper stopped.
    it('keeps that one is being made, over a restart, until it is known what came of it', async () => {
      const path = await listPath()
      const store = await made(path, ONE)
      await store.cards.making({ key: TWO, address, replaces: ONE })
      const current = { key: ONE, address, usedAt: null }
      const making = { key: TWO, address, replaces: ONE, at: AT.getTime() }
      expect((await again(path)).cards.now()).toEqual({ current, making, void: [] })
      // Not of another, which was settled since.
      await store.cards.settled(THREE, 'not-made')
      expect(store.cards.now()?.making).toEqual(making)

      const came = async (how: CardCame) => {
        const next = await again(path)
        await next.cards.settled(TWO, how)
        const kept = (await again(path)).cards.now()
        await next.cards.settled(TWO, 'made')
        expect(next.cards.now()).toEqual(kept)
        return kept
      }
      const file = await readFile(path)
      expect(await came('not-made')).toEqual({ current, making: null, void: [] })
      await writeFile(path, file)
      expect(await came('unknown')).toEqual({ current: null, making: null, void: [] })
      await writeFile(path, file)
      expect(await came('made')).toEqual({
        current: { key: TWO, address, usedAt: null },
        making: null,
        void: [{ key: ONE, address, told: true }],
      })
    })

    it('has one as made once the relay had it to replace, or had it called off', async () => {
      const store = await made(await listPath(), ONE)
      await store.cards.making({ key: TWO, address, replaces: ONE })
      await store.cards.making({ key: THREE, address, replaces: TWO })
      expect(store.cards.now()).toMatchObject({
        current: { key: TWO },
        making: { key: THREE },
        void: [{ key: ONE, address, told: true }],
      })
      await store.cards.voided(THREE, address, false)
      expect(store.cards.now()).toEqual({
        current: null,
        making: null,
        void: [
          { key: ONE, address, told: true },
          { key: TWO, address, told: true },
          { key: THREE, address, told: false },
        ],
      })
    })

    it('has one being made again no longer void, and one the relay took as it is', async () => {
      const path = await listPath()
      const store = await made(path, ONE)
      await store.cards.making({ key: ONE, address, replaces: TWO })
      expect(store.cards.now()).toEqual({ current: { key: ONE, address, usedAt: null }, making: null, void: [] })
      await store.clear()
      await store.cards.making({ key: ONE, address, replaces: null })
      expect((await again(path)).cards.now()).toMatchObject({ current: null, making: { key: ONE }, void: [] })
      await store.cards.voided(ONE, address, true)
      await store.cards.made({ key: ONE, address, replaces: null })
      expect((await again(path)).cards.now()).toMatchObject({ current: { key: ONE }, making: null, void: [] })
    })

    it('goes by nothing that could not be written, and says so', async () => {
      const path = await listPath()
      const os = cipher('ours')
      const noted = vi.fn()
      const store = createViewerStore(path, os, { isPerson, noted })
      await store.load()
      await store.cards.made({ key: ONE, address, replaces: null })
      await store.cards.voided(TWO, address, false)
      const before = store.cards.now()
      const seal = vi.spyOn(os, 'seal').mockImplementation(() => Promise.reject(new Error('no key store')))
      await expect(store.cards.making({ key: THREE, address, replaces: ONE })).rejects.toThrow()
      await expect(store.cards.voided(ONE, address, false)).rejects.toThrow()
      await expect(store.cards.voided(TWO, address, true)).rejects.toThrow()
      expect(store.cards.now()).toEqual(before)
      expect(noted).not.toHaveBeenCalled()
      seal.mockRestore()
      expect((await again(path)).cards.now()).toEqual(before)
    })

    it('writes nothing when what it is told is what it keeps', async () => {
      const os = cipher('ours')
      const store = createViewerStore(await listPath(), os, { isPerson })
      await store.load()
      await store.cards.voided(ONE, address, true)
      await store.cards.voided(TWO, address, false)
      await store.cards.made({ key: THREE, address, replaces: null })
      const seal = vi.spyOn(os, 'seal')
      await store.cards.settled(THREE, 'made')
      for (const told of [true, false]) await store.cards.voided(ONE, address, told)
      await store.cards.voided(TWO, address, false)
      await store.cards.used(THREE, null)
      expect(seal).not.toHaveBeenCalled()
    })

    it('has the card void once sharing is cleared after one ended it, with nobody listed too', async () => {
      const path = await listPath()
      const store = await made(path, ONE)
      await store.clear()
      expect((await again(path)).cards.now()).toEqual({ current: null, making: null, void: [{ key: ONE, address, told: true }] })
    })

    it('has one being made void too, once sharing is cleared', async () => {
      const store = await made(await listPath())
      await store.cards.making({ key: ONE, address, replaces: null })
      await store.clear()
      expect(store.cards.now()).toEqual({ current: null, making: null, void: [{ key: ONE, address, told: true }] })
    })

    it('has nothing more to say of a card once another is made in its place', async () => {
      const store = await made(await listPath())
      await store.disagreed.note({ card: 'unsure', calledOff: true, useLost: true })
      await store.cards.made({ key: ONE, address, replaces: null })
      expect(store.disagreed.now()).toEqual({ at: AT.toISOString(), card: 'works', calledOff: true, useLost: false })
    })

    it('tells whoever asked to hear once a note is kept, and not when it could not be', async () => {
      const noted = vi.fn()
      const os = cipher('ours')
      const store = createViewerStore(await listPath(), os, { isPerson, noted })
      await store.load()
      await store.disagreed.note({ card: null, calledOff: false, useLost: false })
      expect(noted).toHaveBeenCalledTimes(1)
      const seal = vi.spyOn(os, 'seal').mockImplementation(() => Promise.reject(new Error('no key store')))
      await expect(store.disagreed.note({ card: null, calledOff: false, useLost: false })).rejects.toThrow()
      expect(noted).toHaveBeenCalledTimes(1)
      seal.mockRestore()
    })

    it('tells them once the relay has heard at last that a card is void', async () => {
      const noted = vi.fn()
      const store = createViewerStore(await listPath(), cipher('ours'), { isPerson, noted })
      await store.load()
      await store.cards.voided(ONE, address, false)
      expect(noted).not.toHaveBeenCalled()
      await store.cards.voided(ONE, address, true)
      expect(noted).toHaveBeenCalledTimes(1)
      await store.cards.voided(TWO, address, true)
      expect(noted).toHaveBeenCalledTimes(1)
    })

    it('knows of no card in a list from before, and what a note from before said', async () => {
      const path = await listPath()
      await writeFile(path, sealedFile({ viewers: [kept()], removed: [], disagreed: AT.toISOString() }, 4))
      const store = await again(path)
      expect(store.list()).toHaveLength(1)
      expect(store.cards.now()).toEqual({ current: null, making: null, void: [] })
      expect(store.disagreed.now()).toEqual({ at: AT.toISOString(), card: 'unsure', calledOff: false, useLost: false })
    })

    it.each<[string, object]>([
      ['no word on the cards', {}],
      ['a card that is not a key', { cards: { current: { key: 'one', address, usedAt: null }, making: null, void: [] } }],
      ['a card with no relay', { cards: { current: { key: ONE, usedAt: null }, making: null, void: [] } }],
      ['a use at no time', { cards: { current: { key: ONE, address, usedAt: 'then' }, making: null, void: [] } }],
      ['one both good and void', { cards: { current: { key: ONE, address, usedAt: null }, making: null, void: [{ key: ONE, address, told: true }] } }],
      ['one void twice', { cards: { current: null, making: null, void: [true, false].map((told) => ({ key: ONE, address, told })) } }],
      ['one void with no word on the relay', { cards: { current: null, making: null, void: [{ key: ONE, address }] } }],
      ['one void for no relay', { cards: { current: null, making: null, void: [{ key: ONE, told: true }] } }],
      ['no word on one being made', { cards: { current: null, void: [] } }],
      ['one being made at no time', { cards: { current: null, making: { key: ONE, address, replaces: null }, void: [] } }],
      [
        'one being made in the place of no key',
        { cards: { current: null, making: { key: ONE, address, replaces: 'two', at: 1 }, void: [] } },
      ],
      [
        'one both being made and void',
        {
          cards: {
            current: null,
            making: { key: ONE, address, replaces: null, at: 1 },
            void: [{ key: ONE, address, told: true }],
          },
        },
      ],
      ['a note that is only a time', { cards: { current: null, making: null, void: [] }, disagreed: AT.toISOString() }],
      [
        'a note of a card that is neither',
        { cards: { current: null, making: null, void: [] }, disagreed: { at: AT.toISOString(), card: 'good', calledOff: false, useLost: false } },
      ],
    ])('refuses a version 5 list with %s, and keeps the file', async (_what, more) => {
      const path = await listPath()
      const text = sealedFile({ viewers: [kept()], removed: [], disagreed: null, ...more }, 5)
      await writeFile(path, text)
      const store = await again(path)
      expect(store.status()).toBe('unreadable')
      expect(store.cards.now()).toBeNull()
      expect(await readFile(path, 'utf8')).toBe(text)
    })
  })

  it.each<[string, object]>([
    ['a key removed that is not one', { removed: [{ key: 'ana', ended: true }], disagreed: null }],
    ['someone both on the list and off it', { removed: [{ key: kept().viewer.key, ended: true }], disagreed: null }],
    ['someone taken off with no word on the relay', { removed: [{ key: phone(2).key }], disagreed: null }],
    [
      'someone taken off twice',
      { removed: [true, false].map((ended) => ({ key: phone(2).key, ended })), disagreed: null },
    ],
    ['nobody said to be removed', { disagreed: null }],
    ['a time that is not one', { removed: [], disagreed: 'soon' }],
  ])('refuses a version 4 list with %s, and keeps the file (KV-351)', async (_what, more) => {
    const path = await listPath()
    const text = sealedFile({ viewers: [kept()], ...more }, 4)
    await writeFile(path, text)
    const store = createViewerStore(path, cipher('ours'), { isPerson })
    expect(await store.load()).toBe('unreadable')
    expect(store.removed()).toBeNull()
    expect(await readFile(path, 'utf8')).toBe(text)
  })

  it('clears the list, whoever is on it and however far, and only one that opens (KV-342)', async () => {
    const path = await listPath()
    const store = createViewerStore(path, cipher('ours'), { isPerson })
    await store.clear()
    await expect(readFile(path, 'utf8')).rejects.toThrow('ENOENT')
    const ana = await admit(store, approval())
    await store.end(ana.shareId)
    const added = await store.add(approval({ viewer: phone(9), name: 'Cleo' }), YES)
    if (!added.ok) throw new Error('not added')
    await store.clear()
    expect(store.list()).toEqual([])
    expect(store.pending()).toEqual([])
    const again = createViewerStore(path, cipher('ours'), { isPerson })
    expect(await again.load()).toBe('ready')
    expect(again.list()).toEqual([])
    await writeFile(path, 'not json')
    const shut = createViewerStore(path, cipher('ours'), { isPerson })
    await expect(shut.clear()).rejects.toThrow('kept as it is')
    expect(await readFile(path, 'utf8')).toBe('not json')
  })

  it('removes nothing over a list that will not open', async () => {
    const path = await listPath()
    await writeFile(path, 'not json')
    const store = createViewerStore(path, cipher('ours'), { isPerson })
    await expect(store.end(kept().shareId)).rejects.toThrow('kept as it is')
    await expect(store.forget(kept().shareId, true)).rejects.toThrow('kept as it is')
    expect(await readFile(path, 'utf8')).toBe('not json')
  })

  it('reads a version 1 list with nobody being removed, and writes it as version 5 at its next change', async () => {
    const path = await listPath()
    const old = { ...kept() } as Partial<ApprovedViewer>
    delete old.ending
    await writeFile(path, sealedFile({ viewers: [old] }, 1))
    const store = createViewerStore(path, cipher('ours'), { isPerson })
    expect(await store.load()).toBe('ready')
    expect(store.list()).toEqual([kept()])
    await store.end(kept().shareId)
    const file = JSON.parse(await readFile(path, 'utf8')) as { version: unknown }
    expect(file.version).toBe(5)
  })
})

describe('when a viewer\u2019s history begins, kept as the person was shown it (KV-302, review of #303)', () => {
  const START = '2026-11-25T09:00:00.000Z'

  it('keeps the start the yes came with, in the same write as the viewer', async () => {
    const path = await listPath()
    const store = createViewerStore(path, cipher('ours'), { isPerson, now: () => AT })
    const added = await store.add(approval(), () => Promise.resolve({ from: START }))
    expect(added).toMatchObject({ ok: true, viewer: { from: START } })
    await store.confirm((added as { viewer: ApprovedViewer }).viewer.shareId)
    const again = createViewerStore(path, cipher('ours'), { isPerson })
    await again.load()
    expect(again.list()).toMatchObject([{ from: START }])
  })

  it('refuses a start that is not a check-in\u2019s time, writing nothing', async () => {
    const path = await listPath()
    const store = createViewerStore(path, cipher('ours'), { isPerson, now: () => AT })
    for (const from of ['2026-11-25', 'soon', 7]) {
      await expect(store.add(approval(), () => Promise.resolve({ from } as Consent))).rejects.toThrow(
        /not when a viewer/,
      )
    }
    expect(await exists(path)).toBe(false)
  })

  it('reads a viewer from a version 2 list as sent check-ins from their approval onward', async () => {
    // Its start was shown and not kept: less than the person agreed to, never more.
    const path = await listPath()
    await writeFile(path, sealedFile({ viewers: [{ ...kept(), from: START }] }, 2))
    const store = createViewerStore(path, cipher('ours'), { isPerson })
    expect(await store.load()).toBe('ready')
    expect(store.list()).toEqual([kept({ from: null })])
  })

  it('reads a version 3 list with every start checked', async () => {
    const reads = async (from: unknown): Promise<string> => {
      const path = await listPath()
      await writeFile(path, sealedFile({ viewers: [{ ...kept(), from }] }, 3))
      return createViewerStore(path, cipher('ours'), { isPerson }).load()
    }
    expect(await reads(START)).toBe('ready')
    expect(await reads(null)).toBe('ready')
    for (const from of [undefined, '2026-11-25', 7]) expect(await reads(from)).toBe('unreadable')
  })
})

describe('what the person is told to put right', () => {
  it.each([
    ['', 'empty'],
    ['a'.repeat(MAX_NAME_LENGTH + 1), 'too-long'],
    ['An​a', 'invisible'],
  ] as const)('refuses the name %j as %s, and writes nothing', async (name, problem) => {
    const path = await listPath()
    const store = createViewerStore(path, cipher('ours'), { isPerson })
    expect(await store.add(approval({ name }), YES)).toEqual({ ok: false, problem })
    expect(store.list()).toEqual([])
    expect(await exists(path)).toBe(false)
  })

  it('refuses a name one of this person’s viewers has, however it is written', async () => {
    const store = createViewerStore(await listPath(), cipher('ours'), { isPerson })
    await store.add(approval({ name: 'Straße' }), YES)
    expect(await store.add(approval({ viewer: phone(2), name: ' STRASSE' }), YES)).toEqual({
      ok: false,
      problem: 'taken',
    })
  })

  it('takes a name another person’s viewer has', async () => {
    const store = createViewerStore(await listPath(), cipher('ours'), { isPerson })
    await store.add(approval(), YES)
    const other = await store.add(approval({ personId: OTHER_PERSON, viewer: phone(2) }), YES)
    expect(other.ok).toBe(true)
  })

  it('refuses keys already a share, by either key, whoever it was approved for', async () => {
    const store = createViewerStore(await listPath(), cipher('ours'), { isPerson })
    await admit(store, approval())
    // A pending share's keys are held as well: the relay may have confirmed it.
    await store.add(approval({ viewer: phone(4), name: 'Dee' }), YES)
    expect(await store.add(approval({ personId: OTHER_PERSON, viewer: phone(4), name: 'Cal' }), YES)).toEqual({
      ok: false,
      problem: 'keys-held',
    })
    for (const viewer of [
      phone(1),
      { key: phone(1).key, receiveKey: keyOf(50) },
      { key: keyOf(51), receiveKey: phone(1).receiveKey },
      { key: phone(1).receiveKey, receiveKey: keyOf(52) },
      { key: keyOf(53), receiveKey: phone(1).key },
    ]) {
      expect(await store.add(approval({ personId: OTHER_PERSON, viewer, name: 'Cal' }), YES)).toEqual({
        ok: false,
        problem: 'keys-held',
      })
    }
    expect(store.list()).toHaveLength(1)
    expect(store.pending()).toHaveLength(1)
  })

  it('has words for every problem', () => {
    expect(APPROVAL_PROBLEM['too-long']).toContain(String(MAX_NAME_LENGTH))
    // The keys may be another person's share, so the words do not say the phone sees these
    // check-ins, and say how a caregiver follows two people (review of #287).
    expect(APPROVAL_PROBLEM['keys-held']).not.toMatch(/see/)
    expect(APPROVAL_PROBLEM['keys-held']).toContain('pairs once for each')
    for (const words of Object.values(APPROVAL_PROBLEM)) expect(words).toMatch(/\.$/)
  })
})

describe('an approval that is not one', () => {
  it.each([
    ['the demo', { personId: DEMO_PERSON_ID }],
    ['no person', { personId: '' }],
    ['a person id with blank ends', { personId: ` ${PERSON}` }],
    ['a key that is not one', { viewer: { key: 'short', receiveKey: keyOf(3) } }],
    ['one key in both places', { viewer: { key: keyOf(3), receiveKey: keyOf(3) } }],
    ['no word on the pain note', { painNote: 'yes' as unknown as boolean }],
    ['no name at all (review of #287)', { name: undefined as unknown as string }],
  ] as const)('throws for %s, and writes nothing', async (_, changes) => {
    const path = await listPath()
    const store = createViewerStore(path, cipher('ours'), { isPerson })
    await expect(store.add(approval(changes as Partial<Approval>), YES)).rejects.toThrow(/^That|^Whether/)
    expect(await exists(path)).toBe(false)
    expect(store.list()).toEqual([])
  })
})

describe('a person who is not on the list (review of #287)', () => {
  it('keeps nobody for a person this computer does not have, and writes nothing', async () => {
    const path = await listPath()
    const store = createViewerStore(path, cipher('ours'), { isPerson })
    const stranger = '0e9d8c7b-6a5f-4e4d-8c3b-2a1f0e9d8c7b'
    await expect(store.add(approval({ personId: stranger }), YES)).rejects.toThrow('not on this computer')
    expect(await exists(path)).toBe(false)
  })

  it('asks as the viewer is added, so a person removed meanwhile gets nobody', async () => {
    const listed = new Set([PERSON])
    const store = createViewerStore(await listPath(), cipher('ours'), {
      isPerson: (id) => Promise.resolve(listed.has(id)),
    })
    expect((await store.add(approval(), YES)).ok).toBe(true)
    listed.delete(PERSON)
    await expect(store.add(approval({ viewer: phone(2), name: 'Ben' }), YES)).rejects.toThrow('not on this computer')
    expect(store.pending()).toHaveLength(1)
  })
})

describe('where no list can be kept', () => {
  it('keeps none where the operating system holds no key, and says so', async () => {
    const path = await listPath()
    const store = createViewerStore(path, cipher('ours', { holds: false }), { isPerson })
    expect(await store.load()).toBe('no-key-store')
    expect(store.list()).toEqual([])
    await expect(store.add(approval(), YES)).rejects.toThrow('does not share')
    expect(await exists(path)).toBe(false)
  })

  it('adds nobody before the operating system’s key is on disk, and does once it is', async () => {
    const path = await listPath()
    const c = cipher('ours', { landed: false })
    const store = createViewerStore(path, c, { isPerson })
    expect(await store.load()).toBe('not-yet')
    await expect(store.add(approval(), YES)).rejects.toThrow('not saved yet')
    expect(await exists(path)).toBe(false)
    c.s.landed = true
    expect(store.status()).toBe('ready')
    expect((await store.add(approval(), YES)).ok).toBe(true)
  })

  it('writes nothing it would refuse to read: a seal anyone could make (review of #287)', async () => {
    const path = await listPath()
    const store = createViewerStore(path, cipher('ours', { unkeyed: true }), { isPerson })
    // Said as what happened: the store was reached, and sealed under the wrong key (review of #289).
    await expect(store.add(approval(), YES)).rejects.toThrow("sealed the list under a fixed key, not this computer's own")
    expect(await exists(path)).toBe(false)
    expect(store.list()).toEqual([])
  })

  it('reads no list where the operating system holds no key, and keeps the file (review of #287)', async () => {
    const path = await listPath()
    const text = sealedFile({ viewers: [kept()] })
    await writeFile(path, text)
    const store = createViewerStore(path, cipher('ours', { holds: false }), { isPerson })
    expect(await store.load()).toBe('unreadable')
    expect(store.list()).toBeNull()
    await expect(store.add(approval({ viewer: phone(2), name: 'Ben' }), YES)).rejects.toThrow('kept as it is')
    expect(await readFile(path, 'utf8')).toBe(text)
  })

  it('reads a list as locked, not unreadable, when the key store was out of reach at start (review of #289)', async () => {
    // `OsCipher` asks the same call for both, once at start and again when reading: out of
    // reach then holds no key and is not reachable now.
    const path = await listPath()
    const text = sealedFile({ viewers: [kept()] })
    await writeFile(path, text)
    const store = createViewerStore(path, cipher('ours', { holds: false, reachable: false }), { isPerson })
    expect(await store.load()).toBe('locked')
    expect(store.list()).toBeNull()
    await expect(store.add(approval({ viewer: phone(2), name: 'Ben' }), YES)).rejects.toThrow('could not be read just now')
    expect(await readFile(path, 'utf8')).toBe(text)
  })

  it('writes nothing when the key store cannot be reached, or will not seal', async () => {
    const path = await listPath()
    const c = cipher('ours', { reachable: false })
    const store = createViewerStore(path, c, { isPerson })
    await expect(store.add(approval(), YES)).rejects.toThrow('could not be reached')
    c.s.reachable = true
    c.s.sealRefused = true
    await expect(store.add(approval(), YES)).rejects.toThrow('could not be reached')
    expect(await exists(path)).toBe(false)
    expect(store.list()).toEqual([])
  })

  it('holds nobody the write did not land for, and reads the disk again after', async () => {
    const path = await listPath()
    const store = createViewerStore(path, cipher('ours'), { isPerson })
    await admit(store, approval())
    // A folder where the temporary file goes: the write fails, and the file is as it was.
    await mkdir(`${path}.tmp`)
    // Watched while the write is under way: Ben is never listed, not even for a moment.
    const watch = { done: false, seen: [] as (string[] | null)[] }
    // Its failure caught at once, so it is not unhandled while the loop watches.
    const outcome = store
      .add(approval({ viewer: phone(2), name: 'Ben' }), YES)
      .then(
        () => null,
        (err: unknown) => err,
      )
      .finally(() => {
        watch.done = true
      })
    while (!watch.done) {
      watch.seen.push([...(store.list() ?? []), ...(store.pending() ?? [])].map((v) => v.name))
      await new Promise((resolve) => setImmediate(resolve))
    }
    expect(await outcome).toBeInstanceOf(Error)
    expect(watch.seen.length).toBeGreaterThan(1)
    expect(watch.seen.flat()).not.toContain('Ben')
    // Read again without being asked (review of #287): the file is as it was.
    await vi.waitFor(() => {
      expect(store.list()?.map((v) => v.name)).toEqual(['Ana'])
    })
    expect(store.status()).toBe('ready')
  })
})

describe('a file that will not open', () => {
  it.each([
    ['not JSON', 'not json'],
    ['another version', sealedFile({ viewers: [], removed: [], disagreed: null, cards: { current: null, void: [] } }, 6)],
    [
      'a pending viewer being removed (KV-300)',
      sealedFile({ viewers: [kept({ confirmed: false, ending: AT.toISOString() })] }, 2),
    ],
    ['a viewer whose removal has no time (KV-300)', sealedFile({ viewers: [kept({ ending: 'soon' })] }, 2)],
    [
      'a version 2 viewer with no word on their removal (KV-300)',
      sealedFile({ viewers: [{ ...kept(), ending: undefined }] }, 2),
    ],
    ['nothing sealed', JSON.stringify({ version: 1 })],
    ['sealed by another key', JSON.stringify({ version: 1, sealed: sealedBy('theirs', '{"viewers":[]}') })],
    [
      'sealed under a key any install opens (review of #287)',
      JSON.stringify({
        version: 1,
        sealed: Buffer.from(`v10:ours:${JSON.stringify({ viewers: [kept()] })}`).toString('base64'),
      }),
    ],
    ['no list inside', sealedFile({ people: [] })],
    [
      'a viewer neither confirmed nor not (review of #287)',
      sealedFile({ viewers: [{ ...kept(), confirmed: 'soon' }] }),
    ],
    [
      'a viewer whose pain note is not a yes or no',
      sealedFile({ viewers: [kept(), { ...kept({ shareId: 'x', viewer: phone(2), name: 'Ben' }), painNote: 'no' }] }),
    ],
    ['a viewer of nobody', sealedFile({ viewers: [kept({ personId: '' })] })],
    ['a time that is not one', sealedFile({ viewers: [kept({ approvedAt: 'soon' })] })],
    ['a blank share id', sealedFile({ viewers: [kept({ shareId: '' })] })],
    ['one share id twice', sealedFile({ viewers: [kept(), kept({ viewer: phone(2), name: 'Ben' })] })],
    ['one phone twice', sealedFile({ viewers: [kept(), kept({ shareId: 'x', name: 'Ben' })] })],
    [
      'one key under two viewers',
      sealedFile({
        viewers: [kept(), kept({ shareId: 'x', viewer: { key: keyOf(60), receiveKey: phone(1).key } })],
      }),
    ],
  ])('reads %s as unreadable: says it cannot tell, adds nobody, and keeps it', async (_, text) => {
    const path = await listPath()
    await writeFile(path, text)
    const store = createViewerStore(path, cipher('ours'), { isPerson })
    expect(await store.load()).toBe('unreadable')
    expect(store.list()).toBeNull()
    await expect(store.add(approval({ viewer: phone(9) }), YES)).rejects.toThrow('kept as it is')
    expect(await readFile(path, 'utf8')).toBe(text)
  })

  it('reads a folder at its name as unreadable', async () => {
    const path = await listPath()
    await mkdir(path)
    const store = createViewerStore(path, cipher('ours'), { isPerson })
    expect(await store.load()).toBe('unreadable')
  })

  it('reads a name that no longer holds as a name, rather than losing who has access', async () => {
    const path = await listPath()
    await writeFile(path, sealedFile({ viewers: [kept({ name: '' })] }))
    const store = createViewerStore(path, cipher('ours'), { isPerson })
    expect(await store.load()).toBe('ready')
    expect(store.list()?.[0]?.name).toBe('')
  })

  it('reads a person id the rules for adding would refuse, rather than losing who has access (review of #287)', async () => {
    const path = await listPath()
    const viewers = [kept({ personId: DEMO_PERSON_ID }), kept({ shareId: 'x', viewer: phone(2), personId: ' p ' })]
    await writeFile(path, sealedFile({ viewers }))
    const store = createViewerStore(path, cipher('ours'), { isPerson })
    expect(await store.load()).toBe('ready')
    expect(store.list()).toEqual(viewers)
  })

  it('leaves out what it does not know, and keeps the rest', async () => {
    const path = await listPath()
    await writeFile(path, sealedFile({ viewers: [{ ...kept(), seen: 3 }] }))
    const store = createViewerStore(path, cipher('ours'), { isPerson })
    await store.load()
    expect(store.list()).toEqual([kept()])
  })

  it('reads a locked one again when next asked, and never writes over it', async () => {
    const path = await listPath()
    const text = sealedFile({ viewers: [kept()] })
    await writeFile(path, text)
    const c = cipher('ours', { reachable: false })
    const store = createViewerStore(path, c, { isPerson })
    expect(await store.load()).toBe('locked')
    expect(store.list()).toBeNull()
    await expect(store.add(approval({ viewer: phone(2), name: 'Ben' }), YES)).rejects.toThrow('just now')
    expect(await readFile(path, 'utf8')).toBe(text)
    c.s.reachable = true
    expect(await store.load()).toBe('ready')
    expect(store.list()).toEqual([kept()])
  })

  it('reads a seal that will not open as locked where a locked store fails that way', async () => {
    const path = await listPath()
    await writeFile(path, JSON.stringify({ version: 1, sealed: sealedBy('theirs', '{"viewers":[]}') }))
    const store = createViewerStore(path, cipher('ours', { lockedLooksLikeForeign: true }), { isPerson })
    expect(await store.load()).toBe('locked')
  })
})

describe('what a viewer is sent', () => {
  it('sends nothing to a viewer the relay has not confirmed (review of #287)', () => {
    expect(() => sharingWith(kept({ confirmed: false }))).toThrow('not confirmed')
  })

  it('takes its share id and grants from the list', () => {
    expect(sharingWith(kept({ painNote: true }))).toEqual({
      shareId: kept().shareId,
      painNote: true,
    })
  })

  it('sends a record under the viewer’s share id, and the pain note only when it is on', () => {
    const record = session({ answers: { painReported: true, painNote: 'left knee' } })
    const off = toShared(record, sharingWith(kept()))
    const on = toShared(record, sharingWith(kept({ painNote: true })))
    expect(off?.personId).toBe(kept().shareId)
    expect(off?.answers).not.toHaveProperty('painNote')
    expect(on?.answers).toHaveProperty('painNote', 'left knee')
  })
})

describe('confirmed before it is kept (KV-296)', () => {
  // Review of #297: the question was optional here, one layer below the `confirm` sharing
  // requires, so a later caller could have kept a viewer with nobody asked.
  it('cannot be called without its question', () => {
    const oneArgument = (store: ViewerStore): unknown =>
      // @ts-expect-error `askFirst` is required: no caller keeps a viewer unasked.
      store.add(approval())
    expect(oneArgument).toBeTypeOf('function')
  })

  it('asks with the viewer as they will be kept, once every check has passed, before anything is written', async () => {
    const path = await listPath()
    const store = createViewerStore(path, cipher('ours'), { isPerson, now: () => AT })
    await store.load()
    const asked: unknown[] = []
    const added = await store.add(approval({ name: '  Ana ', painNote: true }), async (keeping) => {
      asked.push(keeping)
      // Nothing written while the person is asked.
      expect(await exists(path)).toBe(false)
      expect(store.pending()).toEqual([])
      return { from: null }
    })
    // The name normalised, as kept: never the text the page sent.
    expect(asked).toEqual([{ personId: PERSON, name: 'Ana', painNote: true }])
    expect(added).toMatchObject({ ok: true, viewer: { name: 'Ana', painNote: true, confirmed: false } })
    expect(store.pending()).toHaveLength(1)
  })

  it('writes nothing when the answer is no', async () => {
    const path = await listPath()
    const store = createViewerStore(path, cipher('ours'), { isPerson, now: () => AT })
    await store.load()
    expect(await store.add(approval(), () => Promise.resolve(false))).toEqual({ ok: false, declined: true })
    expect(await exists(path)).toBe(false)
    expect(store.pending()).toEqual([])
    expect(store.list()).toEqual([])
    // And the same viewer can still be approved after.
    expect(await store.add(approval(), YES)).toMatchObject({ ok: true })
  })

  it('writes nothing when asking throws, and says so', async () => {
    const path = await listPath()
    const store = createViewerStore(path, cipher('ours'), { isPerson, now: () => AT })
    await store.load()
    await expect(store.add(approval(), () => Promise.reject(new Error('gone')))).rejects.toThrow('gone')
    expect(await exists(path)).toBe(false)
    expect(store.pending()).toEqual([])
  })

  it('does not ask for a name that does not hold, keys already held, or a person not on the list', async () => {
    const path = await listPath()
    const store = createViewerStore(path, cipher('ours'), { isPerson, now: () => AT })
    await store.load()
    await admit(store, approval())
    let asks = 0
    const ask = (): Promise<Consent> => {
      asks += 1
      return YES()
    }
    // A name with a line break in it never reaches the dialog, where it could draw a line of its own.
    expect(await store.add(approval({ viewer: phone(2), name: 'Ben\nThe pain note: not shared' }), ask)).toEqual({
      ok: false,
      problem: 'invisible',
    })
    expect(await store.add(approval({ viewer: phone(2), name: ' ' }), ask)).toEqual({ ok: false, problem: 'empty' })
    expect(await store.add(approval({ viewer: phone(2), name: 'ana' }), ask)).toEqual({ ok: false, problem: 'taken' })
    expect(await store.add(approval({ name: 'Ben' }), ask)).toEqual({ ok: false, problem: 'keys-held' })
    await expect(store.add(approval({ viewer: phone(2), personId: 'not-on-the-list' }), ask)).rejects.toThrow()
    expect(asks).toBe(0)
  })
})
