import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { checkInMessage } from '@kinvue/core/sync/message'
import { toShared } from '@kinvue/core/share'
import { publicKeys } from '../crypto'
import { createCaregiverClient } from '../phone'
import { fetchThrough, type Native, phoneOf, reminderOf } from '../shell/native'
import { createShareStore } from '../shares'
import { history, type Household, household, phone, sealAll } from './helpers'

/**
 * The page's side of the phone's own code (KV-327). The Java has its own tests, beside it; here
 * something that answers as it does stands in for it.
 */

/** The machine's own, for what stands in for the phone, while the page's is watched. */
const real = globalThis.fetch

/** As `PhonePlugin.java` answers: absent text said apart, an answer whole, a stop heard. */
function native(kept = phone()) {
  const asked: Parameters<Native['request']>[0][] = []
  const stopped: string[] = []
  const answers: Native = {
    read: async ({ place, name }) => {
      const text = await kept[place].read(name)
      return text === null ? { kept: false } : { kept: true, text }
    },
    write: ({ place, name, text }) => kept[place].write(name, text),
    remove: ({ place, name }) => kept[place].remove(name),
    request: async (what) => {
      asked.push(what)
      const { url, method, headers, body } = what
      const res = await real(url, { method, headers, body, redirect: 'error' })
      return { status: res.status, body: await res.text() }
    },
    stop: async ({ id }) => {
      stopped.push(id)
    },
    // Left out when it is off, as Java's object leaves out what is null.
    reminder: async () => ({ allowed: true }),
    remindAt: async ({ at }) => ({ at, allowed: false }),
    remindNoMore: async () => ({ allowed: false }),
  }
  return { answers, kept, asked, stopped }
}

const ALWAYS = { redirect: 'error', credentials: 'omit' } as const

describe('what the phone keeps', () => {
  it('goes to the place it is meant for, and comes back', async () => {
    const { answers, kept } = native()
    const { secrets, files } = phoneOf(answers)
    expect(await secrets.read('shares')).toBeNull()
    await secrets.write('shares', '')
    await files.write('check-ins-a', 'b')
    expect([[...kept.secrets.kept], [...kept.files.kept]]).toEqual([[['shares', '']], [['check-ins-a', 'b']]])
    // Kept and empty is not nothing kept.
    expect(await secrets.read('shares')).toBe('')
    await secrets.remove('shares')
    expect(await secrets.read('shares')).toBeNull()
    expect(await files.read('check-ins-a')).toBe('b')
  })

  it('is never read as nothing when it could not be handed over', async () => {
    const { answers } = native()
    await expect(phoneOf({ ...answers, read: async () => ({ kept: true }) }).secrets.read('shares')).rejects.toThrow('not handed over')
    const refused = { ...answers, read: () => Promise.reject(new Error('IOException')) }
    await expect(phoneOf(refused).files.read('x')).rejects.toThrow('IOException')
  })
})

describe('the daily reminder (KV-43)', () => {
  it('is the phone’s own, told as it is: when, or off, and whether it would be seen', async () => {
    const reminder = reminderOf(native().answers)
    expect(await reminder.read()).toEqual({ at: null, allowed: true })
    expect(await reminder.set('07:30')).toEqual({ at: '07:30', allowed: false })
    expect(await reminder.off()).toEqual({ at: null, allowed: false })
  })
})

describe('a request made by the phone', () => {
  it('carries what it was given, and answers as fetch does', async () => {
    const { answers } = native()
    const request = vi.fn<Native['request']>(async () => ({ status: 403, body: '{"a":1}' }))
    const through = fetchThrough({ ...answers, request })
    const res = await through('https://relay.example/v1/ack', { ...ALWAYS, method: 'POST', headers: { 'X-Key': 'k' }, body: '{}' })
    expect([res.status, res.ok, await res.text()]).toEqual([403, false, '{"a":1}'])
    await through('https://relay.example/v1/standing', ALWAYS)
    expect(request.mock.calls.map(([what]) => what)).toEqual([
      { id: expect.any(String), url: 'https://relay.example/v1/ack', method: 'POST', headers: { 'x-key': 'k' }, body: '{}' },
      { id: expect.any(String), url: 'https://relay.example/v1/standing', method: 'GET', headers: {}, body: null },
    ])
    // Told apart by a page loaded again too, which counts from the start (review of #328).
    await fetchThrough({ ...answers, request })('https://relay.example/v1/standing', ALWAYS)
    expect(new Set(request.mock.calls.map(([what]) => what.id)).size).toBe(3)
  })

  it('may answer with no body at all', async () => {
    const { answers } = native()
    const through = fetchThrough({ ...answers, request: async () => ({ status: 204, body: '' }) })
    expect((await through('https://relay.example', ALWAYS)).status).toBe(204)
  })

  it('refuses what it would not keep to', async () => {
    const { answers, asked } = native()
    const through = fetchThrough(answers)
    await expect(through('https://relay.example', { credentials: 'omit' })).rejects.toThrow('no redirect')
    await expect(through('https://relay.example', { redirect: 'error' })).rejects.toThrow('no cookie')
    await expect(through('https://relay.example', { ...ALWAYS, method: 'POST', body: new Blob(['a']) })).rejects.toThrow('text alone')
    // One that brings its own method and body, which would not be sent (review of #328).
    const whole = new Request('https://relay.example', { method: 'POST', body: 'a' })
    await expect(through(whole, ALWAYS)).rejects.toThrow('takes an address')
    expect(asked).toEqual([])
  })

  it('is stopped on the phone when the page stops waiting, and not once it is answered', async () => {
    const { answers, stopped } = native()
    const waiting = new AbortController()
    const ids: string[] = []
    const never = fetchThrough({
      ...answers,
      request: ({ id }) => {
        ids.push(id)
        return new Promise(() => undefined)
      },
    })
    const asking = never('https://relay.example', { ...ALWAYS, signal: waiting.signal })
    waiting.abort(new Error('long enough'))
    await expect(asking).rejects.toThrow('long enough')
    expect(stopped).toEqual(ids)
    expect(ids).toHaveLength(1)

    const done = new AbortController()
    await fetchThrough({ ...answers, request: async () => ({ status: 200, body: '' }) })('https://relay.example', { ...ALWAYS, signal: done.signal })
    done.abort()
    expect(stopped).toEqual(ids)

    const over = vi.fn<Native['request']>()
    await expect(
      fetchThrough({ ...answers, request: over })('https://relay.example', { ...ALWAYS, signal: AbortSignal.abort() }),
    ).rejects.toThrow()
    expect(over).not.toHaveBeenCalled()
  })
})

describe('the client over it', () => {
  let home: Household
  beforeEach(async () => {
    home = await household()
  })
  afterEach(() => home.close())

  it('says at once that a released app speaks https alone, and asks for nothing (review of #328)', async () => {
    const { answers, asked, kept } = native()
    const client = (thisMachine?: boolean) =>
      createCaregiverClient({ phone: phoneOf(answers), fetch: fetchThrough(answers), now: () => home.clock.at, thisMachine })
    const opened = await home.pairing.open()
    if (opened.step !== 'waiting') throw new Error(opened.step)
    // Left out as much as said: silence is never yes.
    for (const thisMachine of [false, undefined]) {
      const refused = await client(thisMachine).pairing.start(home.base, opened.pairing)
      expect(JSON.stringify(refused)).toContain('has to be reached over https://')
    }
    expect([asked.length, kept.secrets.kept.size]).toEqual([0, 0])
    // A debug build may: the relay here is on this machine.
    await client(true).pairing.start(home.base, opened.pairing)
    expect(asked).toHaveLength(1)
  })

  it('pairs, receives and keeps, with every request the phone’s', async () => {
    const { answers, kept, asked } = native()
    const client = createCaregiverClient({ phone: phoneOf(answers), fetch: fetchThrough(answers), now: () => home.clock.at, thisMachine: true })

    const opened = await home.pairing.open()
    if (opened.step !== 'waiting') throw new Error(opened.step)
    await client.pairing.start(home.base, opened.pairing)
    await home.pairing.poll()
    expect((await client.pairing.poll()).step).toBe('code')
    await home.pairing.poll()
    await home.pairing.confirm()
    const compared = await client.pairing.compared(true)
    const paired = compared.step === 'paired' ? compared : await client.pairing.poll()
    if (paired.step !== 'paired') throw new Error(paired.step)

    const [share] = await createShareStore(kept.secrets).list()
    if (share === undefined || share.ended) throw new Error('no share kept')
    const messages = history(3).map((r) => checkInMessage(toShared(r, { shareId: 's', painNote: false })!))
    const viewer = await publicKeys(share.secrets)
    const sealed = await sealAll(home.sealer, viewer, messages)
    await home.client.postEnvelopes(sealed.map(({ stream, sealed }) => ({ viewer: viewer.key, stream, sealed })))
    // Whatever the page's own fetch would do, it is not asked.
    const own = vi.spyOn(globalThis, 'fetch')
    await client.receive(paired.share)
    expect(own).not.toHaveBeenCalled()
    own.mockRestore()
    const held = await client.read(paired.share)
    expect(held.ended ? null : [held.trouble, held.checkIns.length]).toEqual([null, 3])
    expect([...kept.files.kept.keys()]).toEqual([`check-ins-${paired.share}`])
    expect(asked.some(({ url, method }) => method === 'POST' && url.endsWith('/v1/ack'))).toBe(true)
  })
})
