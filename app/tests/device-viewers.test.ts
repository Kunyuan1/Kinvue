import { afterEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEMO_PERSON_ID, MAX_NAME_LENGTH } from '@kinvue/core/session/people'
import { toShared } from '@kinvue/core/share'
import type { Keys } from '@kinvue/core/sync/protocol'
import { session } from '../../core/tests/helpers'
import type { KeyCipher } from '../main/cipher'
import {
  APPROVAL_PROBLEM,
  createViewerStore,
  sharingWith,
  type Approval,
  type ApprovedViewer,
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
  } = {},
) {
  const s = {
    holds: true,
    landed: true,
    reachable: true,
    lockedLooksLikeForeign: false,
    sealRefused: false,
    ...state,
  }
  const c: KeyCipher & { s: typeof s } = {
    s,
    get holdsKey() {
      return s.holds
    },
    get encrypts() {
      return s.holds && s.landed
    },
    available: () => s.reachable,
    get lockedLooksLikeForeign() {
      return s.lockedLooksLikeForeign
    },
    seal: (text) => {
      if (s.sealRefused) throw new Error('Error while encrypting the text provided to encryptString.')
      return Buffer.from(`${name}:${text}`).toString('base64')
    },
    open: (sealed) => {
      const text = Buffer.from(sealed, 'base64').toString()
      if (!text.startsWith(`${name}:`)) throw new Error('not this key')
      return text.slice(name.length + 1)
    },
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

const approval = (changes: Partial<Approval> = {}): Approval => ({
  personId: PERSON,
  viewer: phone(1),
  name: 'Ana',
  painNote: false,
  ...changes,
})

/** A list file as `cipher('ours')` would seal `inside`. */
const sealedFile = (inside: unknown, version: unknown = 1): string =>
  JSON.stringify({ version, sealed: cipher('ours').seal(JSON.stringify(inside)) })

const kept = (changes: Partial<ApprovedViewer> = {}): ApprovedViewer => ({
  shareId: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d',
  personId: PERSON,
  viewer: phone(1),
  name: 'Ana',
  painNote: false,
  approvedAt: AT.toISOString(),
  ...changes,
})

describe('keeping a viewer', () => {
  it('starts with nobody, and keeps one the person approved', async () => {
    const path = await listPath()
    const store = createViewerStore(path, cipher('ours'), () => AT)
    expect(await store.load()).toBe('ready')
    expect(store.list()).toEqual([])
    expect(await exists(path)).toBe(false)

    const added = await store.add(approval({ name: '  Ana ', painNote: true }))
    expect(added).toEqual({
      ok: true,
      viewer: {
        shareId: expect.stringMatching(/^[0-9a-f-]{36}$/) as unknown,
        personId: PERSON,
        viewer: phone(1),
        name: 'Ana',
        painNote: true,
        approvedAt: AT.toISOString(),
      },
    })
    expect(store.list()).toEqual([added.ok && added.viewer])
  })

  it('gives each viewer a share id of its own, never the person’s', async () => {
    const store = createViewerStore(await listPath(), cipher('ours'))
    await store.add(approval())
    await store.add(approval({ viewer: phone(2), name: 'Ben' }))
    const [one, two] = store.list() ?? []
    expect(one?.shareId).not.toBe(two?.shareId)
    expect([one?.shareId, two?.shareId]).not.toContain(PERSON)
  })

  it('writes the list sealed, and never as itself', async () => {
    const path = await listPath()
    const store = createViewerStore(path, cipher('ours'), () => AT)
    await store.add(approval())
    const text = await readFile(path, 'utf8')
    expect(text).not.toContain('Ana')
    expect(text).not.toContain(phone(1).key)
    expect(text).not.toContain(PERSON)
    const file = JSON.parse(text) as { version: unknown; sealed: string }
    expect(Object.keys(file).sort()).toEqual(['sealed', 'version'])
    expect(file.version).toBe(1)
    expect(JSON.parse(cipher('ours').open(file.sealed))).toEqual({ viewers: store.list() })
  })

  it('reads the same list back after a restart, oldest first', async () => {
    const path = await listPath()
    const store = createViewerStore(path, cipher('ours'))
    await store.add(approval())
    await store.add(approval({ viewer: phone(2), name: 'Ben' }))
    const again = createViewerStore(path, cipher('ours'))
    expect(again.list()).toBeNull()
    expect(await again.load()).toBe('ready')
    expect(again.list()).toEqual(store.list())
    expect(again.list()?.map((v) => v.name)).toEqual(['Ana', 'Ben'])
  })

  it('hands out copies: a caller’s changes never reach the list', async () => {
    const store = createViewerStore(await listPath(), cipher('ours'))
    const added = await store.add(approval())
    if (!added.ok) throw new Error('not added')
    added.viewer.painNote = true
    added.viewer.viewer.key = keyOf(99)
    const listed = store.list()
    if (listed?.[0] === undefined) throw new Error('none listed')
    listed[0].name = 'Someone else'
    expect(store.list()).toEqual([kept({ shareId: added.viewer.shareId, approvedAt: added.viewer.approvedAt })])
  })

  it('adds two at once one after the other, and refuses the same phone twice', async () => {
    const path = await listPath()
    const store = createViewerStore(path, cipher('ours'))
    const [one, two, three] = await Promise.all([
      store.add(approval()),
      store.add(approval({ viewer: phone(2), name: 'Ben' })),
      store.add(approval({ name: 'Ana again' })),
    ])
    expect(one.ok && two.ok).toBe(true)
    expect(three).toEqual({ ok: false, problem: 'keys-held' })
    const again = createViewerStore(path, cipher('ours'))
    await again.load()
    expect(again.list()?.map((v) => v.name)).toEqual(['Ana', 'Ben'])
  })
})

describe('what the person is told to put right', () => {
  it.each([
    ['', 'empty'],
    ['a'.repeat(MAX_NAME_LENGTH + 1), 'too-long'],
    ['An​a', 'invisible'],
  ] as const)('refuses the name %j as %s, and writes nothing', async (name, problem) => {
    const path = await listPath()
    const store = createViewerStore(path, cipher('ours'))
    expect(await store.add(approval({ name }))).toEqual({ ok: false, problem })
    expect(store.list()).toEqual([])
    expect(await exists(path)).toBe(false)
  })

  it('refuses a name one of this person’s viewers has, however it is written', async () => {
    const store = createViewerStore(await listPath(), cipher('ours'))
    await store.add(approval({ name: 'Straße' }))
    expect(await store.add(approval({ viewer: phone(2), name: ' STRASSE' }))).toEqual({
      ok: false,
      problem: 'taken',
    })
  })

  it('takes a name another person’s viewer has', async () => {
    const store = createViewerStore(await listPath(), cipher('ours'))
    await store.add(approval())
    const other = await store.add(approval({ personId: OTHER_PERSON, viewer: phone(2) }))
    expect(other.ok).toBe(true)
  })

  it('refuses a phone already a viewer, by either key, whoever it was approved for', async () => {
    const store = createViewerStore(await listPath(), cipher('ours'))
    await store.add(approval())
    for (const viewer of [
      phone(1),
      { key: phone(1).key, receiveKey: keyOf(50) },
      { key: keyOf(51), receiveKey: phone(1).receiveKey },
      { key: phone(1).receiveKey, receiveKey: keyOf(52) },
      { key: keyOf(53), receiveKey: phone(1).key },
    ]) {
      expect(await store.add(approval({ personId: OTHER_PERSON, viewer, name: 'Cal' }))).toEqual({
        ok: false,
        problem: 'keys-held',
      })
    }
    expect(store.list()).toHaveLength(1)
  })

  it('has words for every problem', () => {
    expect(APPROVAL_PROBLEM['too-long']).toContain(String(MAX_NAME_LENGTH))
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
  ] as const)('throws for %s, and writes nothing', async (_, changes) => {
    const path = await listPath()
    const store = createViewerStore(path, cipher('ours'))
    await expect(store.add(approval(changes as Partial<Approval>))).rejects.toThrow()
    expect(await exists(path)).toBe(false)
    expect(store.list()).toEqual([])
  })
})

describe('where no list can be kept', () => {
  it('keeps none where the operating system holds no key, and says so', async () => {
    const path = await listPath()
    const store = createViewerStore(path, cipher('ours', { holds: false }))
    expect(await store.load()).toBe('no-key-store')
    expect(store.list()).toEqual([])
    await expect(store.add(approval())).rejects.toThrow('does not share')
    expect(await exists(path)).toBe(false)
  })

  it('adds nobody before the operating system’s key is on disk, and does once it is', async () => {
    const path = await listPath()
    const c = cipher('ours', { landed: false })
    const store = createViewerStore(path, c)
    expect(await store.load()).toBe('not-yet')
    await expect(store.add(approval())).rejects.toThrow('not saved yet')
    expect(await exists(path)).toBe(false)
    c.s.landed = true
    expect(store.status()).toBe('ready')
    expect((await store.add(approval())).ok).toBe(true)
  })

  it('writes nothing when the key store cannot be reached, or will not seal', async () => {
    const path = await listPath()
    const c = cipher('ours', { reachable: false })
    const store = createViewerStore(path, c)
    await expect(store.add(approval())).rejects.toThrow('could not be reached')
    c.s.reachable = true
    c.s.sealRefused = true
    await expect(store.add(approval())).rejects.toThrow('could not be reached')
    expect(await exists(path)).toBe(false)
    expect(store.list()).toEqual([])
  })

  it('holds nobody the write did not land for, and reads the disk again after', async () => {
    const path = await listPath()
    const store = createViewerStore(path, cipher('ours'))
    await store.add(approval())
    // A folder where the temporary file goes: the write fails, and the file is as it was.
    await mkdir(`${path}.tmp`)
    // Watched while the write is under way: Ben is never listed, not even for a moment.
    const watch = { done: false, seen: [] as (string[] | null)[] }
    // Its failure caught at once, so it is not unhandled while the loop watches.
    const outcome = store
      .add(approval({ viewer: phone(2), name: 'Ben' }))
      .then(
        () => null,
        (err: unknown) => err,
      )
      .finally(() => {
        watch.done = true
      })
    while (!watch.done) {
      watch.seen.push(store.list()?.map((v) => v.name) ?? null)
      await new Promise((resolve) => setImmediate(resolve))
    }
    expect(await outcome).toBeInstanceOf(Error)
    expect(watch.seen.length).toBeGreaterThan(1)
    expect(watch.seen.flat()).not.toContain('Ben')
    expect(store.list()).toBeNull()
    await rm(`${path}.tmp`, { recursive: true })
    expect(await store.load()).toBe('ready')
    expect(store.list()?.map((v) => v.name)).toEqual(['Ana'])
  })
})

describe('a file that will not open', () => {
  it.each([
    ['not JSON', 'not json'],
    ['another version', sealedFile({ viewers: [] }, 2)],
    ['nothing sealed', JSON.stringify({ version: 1 })],
    ['sealed by another key', JSON.stringify({ version: 1, sealed: cipher('theirs').seal('{"viewers":[]}') })],
    ['no list inside', sealedFile({ people: [] })],
    [
      'a viewer whose pain note is not a yes or no',
      sealedFile({ viewers: [kept(), { ...kept({ shareId: 'x', viewer: phone(2), name: 'Ben' }), painNote: 'no' }] }),
    ],
    ['a viewer of the demo', sealedFile({ viewers: [kept({ personId: DEMO_PERSON_ID })] })],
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
    const store = createViewerStore(path, cipher('ours'))
    expect(await store.load()).toBe('unreadable')
    expect(store.list()).toBeNull()
    await expect(store.add(approval({ viewer: phone(9) }))).rejects.toThrow('kept as it is')
    expect(await readFile(path, 'utf8')).toBe(text)
  })

  it('reads a folder at its name as unreadable', async () => {
    const path = await listPath()
    await mkdir(path)
    const store = createViewerStore(path, cipher('ours'))
    expect(await store.load()).toBe('unreadable')
  })

  it('reads a name that no longer holds as a name, rather than losing who has access', async () => {
    const path = await listPath()
    await writeFile(path, sealedFile({ viewers: [kept({ name: '' })] }))
    const store = createViewerStore(path, cipher('ours'))
    expect(await store.load()).toBe('ready')
    expect(store.list()?.[0]?.name).toBe('')
  })

  it('leaves out what it does not know, and keeps the rest', async () => {
    const path = await listPath()
    await writeFile(path, sealedFile({ viewers: [{ ...kept(), seen: 3 }] }))
    const store = createViewerStore(path, cipher('ours'))
    await store.load()
    expect(store.list()).toEqual([kept()])
  })

  it('reads a locked one again when next asked, and never writes over it', async () => {
    const path = await listPath()
    const text = sealedFile({ viewers: [kept()] })
    await writeFile(path, text)
    const c = cipher('ours', { reachable: false })
    const store = createViewerStore(path, c)
    expect(await store.load()).toBe('locked')
    expect(store.list()).toBeNull()
    await expect(store.add(approval({ viewer: phone(2), name: 'Ben' }))).rejects.toThrow('just now')
    expect(await readFile(path, 'utf8')).toBe(text)
    c.s.reachable = true
    expect(await store.load()).toBe('ready')
    expect(store.list()).toEqual([kept()])
  })

  it('reads a seal that will not open as locked where a locked store fails that way', async () => {
    const path = await listPath()
    await writeFile(path, JSON.stringify({ version: 1, sealed: cipher('theirs').seal('{"viewers":[]}') }))
    const store = createViewerStore(path, cipher('ours', { lockedLooksLikeForeign: true }))
    expect(await store.load()).toBe('locked')
  })
})

describe('what a viewer is sent', () => {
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
