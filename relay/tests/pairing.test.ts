import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { request, type Server } from 'node:http'
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from 'vitest'
import {
  ENDED,
  ENROL_TOKEN_TTL_MS,
  MAX_ENVELOPES_PER_POST,
  MAX_WAITING_PER_VIEWER,
  PAIRING_TTL_MS,
  REQUEST_WINDOW_MS,
  ROUTES,
} from '@kinvue/core/sync/protocol'
import {
  ATTEMPT_SWEEP_MS,
  ATTEMPT_WINDOW_MS,
  attemptLedger,
  countedAddress,
  counterKey,
  createRelayServer,
  CONNECTIONS_CHECK_MS,
  forwardedAddress,
  isFrom,
  MAX_ADDRESSES_COUNTED,
  MAX_FAILED_ATTEMPTS,
  routeOf,
  type LogEntry,
} from '../server'
import { createRelayStore, DeviceEnrolledError, type RelayStore } from '../store'
import {
  call,
  commitmentOf,
  identity,
  listening,
  pairingValue,
  receiveKey,
  sealed,
  signedHeaders,
  type Identity,
} from './helpers'

/** A commitment in its shape, for a join nothing will reveal (KV-276). */
const ANY_COMMITMENT = 'c'.repeat(64)

/**
 * How anyone gets in (KV-39): the check-in device by the household's one-time token, a
 * viewer by a pairing the device opened and confirmed. Over real HTTP, with real
 * signatures; only the clock is the test's.
 */

let dir: string
let store: RelayStore
let server: Server
let base: string
let clock: number
let logged: LogEntry[]
const device = identity()
const deviceReceive = receiveKey()

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kinvue-relay-pairing-'))
  store = createRelayStore(join(dir, 'relay.json'))
  clock = Date.now()
  logged = []
  server = createRelayServer({ store, now: () => clock, log: (entry) => logged.push(entry) })
  base = await listening(server)
})

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve))
  await rm(dir, { recursive: true, force: true })
})

const enrol = (who: Identity, token: string, receive = receiveKey()) =>
  call(base, who, {
    method: 'POST',
    path: ROUTES.enrol,
    body: { token, receiveKey: receive },
    at: clock,
  })

async function enrolled(): Promise<void> {
  const token = await store.issueToken(clock)
  expect((await enrol(device, token, deviceReceive)).status).toBe(204)
}

const open = async (): Promise<string> => {
  const opened = await call(base, device, { method: 'POST', path: ROUTES.pairings, at: clock })
  expect(opened.status).toBe(201)
  return (opened.json as { pairing: string }).pairing
}

/**
 * The value each viewer committed to, by pairing and key (KV-276). Kept, so a viewer that
 * asks again commits to the same one, as a real one would from what it stored.
 */
const committed = new Map<string, string>()
const valueOf = (who: Identity, pairing: string): string => {
  const at = `${pairing} ${who.key}`
  const value = committed.get(at) ?? pairingValue()
  committed.set(at, value)
  return value
}

const joinAs = (who: Identity, pairing: string, receive = receiveKey()) =>
  call(base, who, {
    method: 'POST',
    path: `${ROUTES.pairings}/${pairing}/viewer`,
    body: {
      receiveKey: receive,
      commitment: commitmentOf(pairing, { key: who.key, receiveKey: receive }, valueOf(who, pairing)),
    },
    at: clock,
  })

/** The device adding its value to a pairing someone has joined (KV-276). */
const addValue = (pairing: string, value = pairingValue()) =>
  call(base, device, {
    method: 'POST',
    path: `${ROUTES.pairings}/${pairing}/device`,
    body: { value },
    at: clock,
  })

/** A viewer revealing its value: by default the one it committed to. */
const revealAs = (who: Identity, pairing: string, value = valueOf(who, pairing)) =>
  call(base, who, {
    method: 'POST',
    path: `${ROUTES.pairings}/${pairing}/reveal`,
    body: { value },
    at: clock,
  })

const seenBy = (pairing: string) =>
  call(base, device, { method: 'GET', path: `${ROUTES.pairings}/${pairing}`, at: clock })

const confirm = (pairing: string) =>
  call(base, device, { method: 'POST', path: `${ROUTES.pairings}/${pairing}/confirm`, at: clock })

/** A viewer let in by the whole exchange, in its order: join, value, reveal, confirm. */
async function approve(who: Identity, pairing: string, receive = receiveKey()): Promise<void> {
  expect((await joinAs(who, pairing, receive)).status).toBe(200)
  expect((await addValue(pairing)).status).toBe(204)
  expect((await revealAs(who, pairing)).status).toBe(204)
  expect((await confirm(pairing)).status).toBe(204)
}

const fetchAs = (who: Identity) =>
  call(base, who, { method: 'GET', path: ROUTES.envelopes, at: clock })

describe('the check-in device, enrolled by the household’s token', () => {
  it('enrols the device that redeems it, and lets it open a pairing', async () => {
    await enrolled()
    await open()
  })

  it('redeems a token once', async () => {
    const token = await store.issueToken(clock)
    expect((await enrol(device, token)).status).toBe(204)
    expect(await enrol(identity(), token)).toEqual({
      status: 401,
      json: { error: 'not a token here' },
    })
  })

  it('enrols no second device, whatever token it brings (#45 replaces one)', async () => {
    // A token outstanding while a device is enrolled another way finds a device there.
    const token = await store.issueToken(clock)
    await store.enrolDevice(device.key, deviceReceive, clock)
    expect(await enrol(identity(), token)).toEqual({
      status: 409,
      json: { error: 'a check-in device is enrolled' },
    })
  })

  it('issues no token once a device is enrolled, and says why (review of #218)', async () => {
    // A token that could only be refused would send a household round in circles, and
    // its retries would lock their own address out of the route they need.
    await enrolled()
    await expect(store.issueToken(clock)).rejects.toBeInstanceOf(DeviceEnrolledError)
    await expect(store.issueToken(clock)).rejects.toThrow(/recovery card/)
  })

  it('refuses a token past its 15 minutes', async () => {
    const token = await store.issueToken(clock)
    clock += ENROL_TOKEN_TTL_MS
    expect((await enrol(device, token)).status).toBe(401)
  })

  it('refuses a token it never issued', async () => {
    expect((await enrol(device, 'A'.repeat(22))).status).toBe(401)
  })

  it('keeps no token in its file, only its hash', async () => {
    const token = await store.issueToken(clock)
    expect(await readFile(join(dir, 'relay.json'), 'utf8')).not.toContain(token)
  })
})

describe('a viewer, enrolled by a pairing the device confirms (KV-31)', () => {
  it('passes keys and values both ways, in order, and enrols only on the device’s confirmation', async () => {
    await enrolled()
    const pairing = await open()
    const ann = identity()
    const annReceive = receiveKey()
    const annValue = valueOf(ann, pairing)
    const commitment = commitmentOf(pairing, { key: ann.key, receiveKey: annReceive }, annValue)
    // The viewer commits, and gets the device's two keys; no value from it yet (KV-276).
    const device_ = { key: device.key, receiveKey: deviceReceive }
    expect(await joinAs(ann, pairing, annReceive)).toEqual({
      status: 200,
      json: { device: device_, deviceValue: null },
    })
    // The device gets the viewer's keys and commitment, and nothing it could not commit to.
    expect((await seenBy(pairing)).json).toMatchObject({
      viewer: { key: ann.key, receiveKey: annReceive, commitment, value: null },
    })
    // Then it adds its value, and the viewer, asking again, is given it.
    const deviceValue = pairingValue()
    expect((await addValue(pairing, deviceValue)).status).toBe(204)
    expect(await joinAs(ann, pairing, annReceive)).toEqual({
      status: 200,
      json: { device: device_, deviceValue },
    })
    // Then the viewer reveals, and the device has everything for its half of the code.
    expect((await revealAs(ann, pairing)).status).toBe(204)
    // Its own value is not handed back: it derives the code from the copy it kept.
    expect((await seenBy(pairing)).json).toEqual({
      pairing,
      expiresAt: expect.any(Number) as unknown,
      viewer: { key: ann.key, receiveKey: annReceive, commitment, value: annValue },
    })
    // Joined is not enrolled: nothing until the codes matched and the device said so.
    expect((await fetchAs(ann)).status).toBe(401)
    expect((await confirm(pairing)).status).toBe(204)
    expect((await fetchAs(ann)).status).toBe(200)
    expect((await seenBy(pairing)).status).toBe(404)
  })

  it('answers the viewer who joined again, when they ask again (review of #270)', async () => {
    // Their answer lost on the way, they ask with the keys they stored. Told "someone
    // joined it already", they would be T18's stranger's victim, and told not to confirm.
    await enrolled()
    const pairing = await open()
    const viewer = identity()
    const viewerReceive = receiveKey()
    const joined = {
      status: 200,
      json: { device: { key: device.key, receiveKey: deviceReceive }, deviceValue: null },
    }
    expect(await joinAs(viewer, pairing, viewerReceive)).toEqual(joined)
    expect(await joinAs(viewer, pairing, viewerReceive)).toEqual(joined)
    expect((await joinAs(identity(), pairing)).status).toBe(409)
  })

  it('takes one viewer per pairing', async () => {
    await enrolled()
    const pairing = await open()
    expect((await joinAs(identity(), pairing)).status).toBe(200)
    expect(await joinAs(identity(), pairing)).toEqual({
      status: 409,
      json: { error: 'someone joined it already' },
    })
  })

  it('enrols nobody from a pairing never confirmed, once it expires', async () => {
    await enrolled()
    const pairing = await open()
    const ann = identity()
    await joinAs(ann, pairing)
    clock += PAIRING_TTL_MS
    expect((await confirm(pairing)).status).toBe(404)
    expect((await fetchAs(ann)).status).toBe(401)
  })

  it('refuses to confirm a pairing nobody joined', async () => {
    await enrolled()
    const pairing = await open()
    expect(await confirm(pairing)).toEqual({
      status: 409,
      json: { error: 'the viewer has not revealed' },
    })
  })

  it('closes a pairing the device cancels', async () => {
    await enrolled()
    const pairing = await open()
    const closed = await call(base, device, {
      method: 'DELETE',
      path: `${ROUTES.pairings}/${pairing}`,
      at: clock,
    })
    expect(closed.status).toBe(204)
    expect((await joinAs(identity(), pairing)).status).toBe(404)
  })

  it('closes the last pairing when another opens: one at a time', async () => {
    await enrolled()
    const first = await open()
    await open()
    expect((await joinAs(identity(), first)).status).toBe(404)
  })

  it('approves again someone whose sharing ended, with new keys and never the old (review of #324)', async () => {
    await enrolled()
    const ann = identity()
    const first = await open()
    await approve(ann, first)
    await call(base, device, { method: 'DELETE', path: ROUTES.viewers + ann.key, at: clock })
    expect(await fetchAs(ann)).toEqual({ status: 410, json: ENDED })
    const second = await open()
    expect((await joinAs(ann, second)).status).toBe(409)
    expect(await fetchAs(ann)).toEqual({ status: 410, json: ENDED })
    // The same phone, as the caregiver's app comes back: another key, and another viewer.
    const again = identity()
    await approve(again, second)
    expect((await fetchAs(again)).status).toBe(200)
    expect((await fetchAs(ann)).status).toBe(410)
  })

  it('refuses to join with the device’s key, or a viewer’s already enrolled', async () => {
    await enrolled()
    const ann = identity()
    const first = await open()
    await approve(ann, first)
    const second = await open()
    expect((await joinAs(device, second)).status).toBe(409)
    expect((await joinAs(ann, second)).status).toBe(409)
  })

  it('lets only the device open, read, add its value to, confirm and close a pairing', async () => {
    await enrolled()
    const ann = identity()
    const first = await open()
    await approve(ann, first)
    const pairing = await open()
    const asAnn = (method: string, path: string) => call(base, ann, { method, path, at: clock })
    expect((await asAnn('POST', ROUTES.pairings)).status).toBe(403)
    expect((await asAnn('GET', `${ROUTES.pairings}/${pairing}`)).status).toBe(403)
    expect((await asAnn('POST', `${ROUTES.pairings}/${pairing}/confirm`)).status).toBe(403)
    expect((await asAnn('POST', `${ROUTES.pairings}/${pairing}/device`)).status).toBe(403)
    expect((await asAnn('DELETE', `${ROUTES.pairings}/${pairing}`)).status).toBe(403)
  })

  it('takes four keys as four different keys (review of #218)', async () => {
    // #40's code is derived from all four, and #41 seals to the receiving ones.
    const token = await store.issueToken(clock)
    const same = await enrol(device, token, device.key)
    expect(same).toEqual({ status: 409, json: { error: 'that key is in use here' } })
    expect((await enrol(device, token, deviceReceive)).status).toBe(204)
    // A viewer offering the device's signing key, which joining hands them, as their own.
    expect((await joinAs(identity(), await open(), device.key)).status).toBe(409)
    expect((await joinAs(identity(), await open(), deviceReceive)).status).toBe(409)
    // Two viewers with one receiving key.
    const shared = receiveKey()
    const first = await open()
    await approve(identity(), first, shared)
    expect((await joinAs(identity(), await open(), shared)).status).toBe(409)
  })

  it('takes no ended viewer’s key as anyone else’s (second review of #218)', async () => {
    // Kept so that viewer is told sharing ended; not someone else's to reuse.
    const token = await store.issueToken(clock)
    const ann = identity()
    await store.enrolViewer(ann.key, receiveKey(), clock)
    await store.revoke(ann.key, clock)
    // A device redeeming a token, offering that key as where it receives.
    expect((await enrol(device, token, ann.key)).status).toBe(409)
    expect((await enrol(device, token, deviceReceive)).status).toBe(204)
    // A viewer joining with it as theirs.
    expect((await joinAs(identity(), await open(), ann.key)).status).toBe(409)
    // Nor as Ann's own: she comes back with new ones (review of #324).
    expect((await joinAs(ann, await open())).status).toBe(409)
  })

  it('finds no pairing to join before a device is enrolled', async () => {
    expect((await joinAs(identity(), 'ABCDEFGHJK')).status).toBe(404)
  })
})

describe('a pairing commits before it reveals (KV-276)', () => {
  /** A pairing on an enrolled relay, joined by a viewer. */
  async function joined() {
    await enrolled()
    const pairing = await open()
    const ann = identity()
    const annReceive = receiveKey()
    expect((await joinAs(ann, pairing, annReceive)).status).toBe(200)
    return { pairing, ann, annReceive }
  }

  it('takes the device’s value only after someone has committed', async () => {
    await enrolled()
    const pairing = await open()
    expect(await addValue(pairing)).toEqual({ status: 409, json: { error: 'nobody has joined it' } })
    expect((await joinAs(identity(), pairing)).status).toBe(200)
    expect((await addValue(pairing)).status).toBe(204)
  })

  it('takes the device’s same value again, and refuses another', async () => {
    const { pairing } = await joined()
    const value = pairingValue()
    expect((await addValue(pairing, value)).status).toBe(204)
    expect((await addValue(pairing, value)).status).toBe(204)
    expect(await addValue(pairing)).toEqual({
      status: 409,
      json: { error: 'its value is added already' },
    })
  })

  it('takes no reveal before the device’s value', async () => {
    const { pairing, ann } = await joined()
    expect(await revealAs(ann, pairing)).toEqual({
      status: 409,
      json: { error: 'the device has not added its value' },
    })
  })

  it('takes no reveal that does not open the commitment, and the right one after it', async () => {
    const { pairing, ann } = await joined()
    await addValue(pairing)
    expect(await revealAs(ann, pairing, pairingValue())).toEqual({
      status: 422,
      json: { error: 'does not open the commitment' },
    })
    expect((await revealAs(ann, pairing)).status).toBe(204)
    expect((await revealAs(ann, pairing)).status).toBe(204)
  })

  it('says nobody joined, not someone else, to a reveal with no join before it', async () => {
    // A join that never arrived is not an intruder; "someone else joined it" is what the
    // caregiver app reads as "do not confirm" (T18, review of #279).
    await enrolled()
    const pairing = await open()
    expect(await revealAs(identity(), pairing)).toEqual({
      status: 409,
      json: { error: 'nobody has joined it' },
    })
  })

  it('takes a reveal only from the viewer who committed', async () => {
    const { pairing, ann } = await joined()
    await addValue(pairing)
    expect(await revealAs(identity(), pairing, valueOf(ann, pairing))).toEqual({
      status: 409,
      json: { error: 'someone else joined it' },
    })
  })

  it('answers the viewer again only with the commitment it joined with', async () => {
    const { pairing, ann, annReceive } = await joined()
    committed.set(`${pairing} ${ann.key}`, pairingValue())
    expect(await joinAs(ann, pairing, annReceive)).toEqual({
      status: 409,
      json: { error: 'joined already, with another commitment' },
    })
  })

  it('refuses a value or a commitment out of shape', async () => {
    const { pairing, ann } = await joined()
    expect((await addValue(pairing, 'short')).status).toBe(400)
    await addValue(pairing)
    expect((await revealAs(ann, pairing, 'short')).status).toBe(400)
    const noCommitment = await call(base, identity(), {
      method: 'POST',
      path: `${ROUTES.pairings}/${await open()}/viewer`,
      body: { receiveKey: receiveKey() },
      at: clock,
    })
    expect(noCommitment).toEqual({ status: 400, json: { error: 'commitment: not a SHA-256 in hex' } })
  })

  it('counts a reveal at an unknown pairing as a guess', async () => {
    const { pairing } = await joined()
    for (let i = 0; i < MAX_FAILED_ATTEMPTS; i += 1) {
      expect((await revealAs(identity(), 'ABCDEFGHJK')).status).toBe(404)
    }
    expect((await revealAs(identity(), pairing)).status).toBe(429)
  })

  it('does not count a reveal the joined viewer got wrong, or sent too early', async () => {
    // Only the viewer holding the id can reach these: a client's bug, or the device not
    // ready yet, and the viewer asks again. Locking it out would end the pairing.
    const { pairing, ann } = await joined()
    for (let i = 0; i < MAX_FAILED_ATTEMPTS + 2; i += 1) {
      expect((await revealAs(ann, pairing)).status).toBe(409)
    }
    await addValue(pairing)
    for (let i = 0; i < MAX_FAILED_ATTEMPTS + 2; i += 1) {
      expect((await revealAs(ann, pairing, pairingValue())).status).toBe(422)
    }
    expect((await revealAs(ann, pairing)).status).toBe(204)
  })

  it('takes a reveal from a key nobody enrolled, as the join does', async () => {
    // The viewer is not enrolled until the device confirms, after this.
    const { pairing, ann } = await joined()
    await addValue(pairing)
    expect(await store.roleOf(ann.key)).toBeNull()
    expect((await revealAs(ann, pairing)).status).toBe(204)
  })

  it('tells a viewer polling a pairing the device closed that it closed, and never counts it (review of #279)', async () => {
    const { pairing, ann } = await joined()
    const closed = await call(base, device, {
      method: 'DELETE',
      path: `${ROUTES.pairings}/${pairing}`,
      at: clock,
    })
    expect(closed.status).toBe(204)
    for (let i = 0; i < MAX_FAILED_ATTEMPTS + 2; i += 1) {
      expect(await joinAs(ann, pairing)).toEqual({
        status: 404,
        json: { error: 'that pairing has closed' },
      })
      expect((await revealAs(ann, pairing)).status).toBe(404)
    }
    // Still free to try the next pairing the household opens.
    expect((await joinAs(identity(), await open())).status).toBe(200)
  })

  it('tells a viewer asking its reveal again after the confirm that it closed, uncounted', async () => {
    const { pairing, ann } = await joined()
    await addValue(pairing)
    await revealAs(ann, pairing)
    expect((await confirm(pairing)).status).toBe(204)
    for (let i = 0; i < MAX_FAILED_ATTEMPTS + 2; i += 1) {
      expect(await revealAs(ann, pairing)).toEqual({
        status: 404,
        json: { error: 'that pairing has closed' },
      })
    }
    expect((await joinAs(identity(), await open())).status).toBe(200)
  })

  it('counts an id that closed as unknown once ten minutes have passed', async () => {
    const { pairing, ann } = await joined()
    await open()
    clock += PAIRING_TTL_MS
    for (let i = 0; i < MAX_FAILED_ATTEMPTS; i += 1) {
      expect(await joinAs(ann, pairing)).toEqual({ status: 404, json: { error: 'no such pairing' } })
    }
    expect((await joinAs(identity(), pairing)).status).toBe(429)
  })

  it('confirms only once the viewer has revealed', async () => {
    const { pairing, ann } = await joined()
    expect((await confirm(pairing)).status).toBe(409)
    await addValue(pairing)
    expect(await confirm(pairing)).toEqual({
      status: 409,
      json: { error: 'the viewer has not revealed' },
    })
    await revealAs(ann, pairing)
    expect((await confirm(pairing)).status).toBe(204)
  })
})

describe('what a stranger can reach', () => {
  it(`refuses an address after ${MAX_FAILED_ATTEMPTS} failures, until the window`, async () => {
    // Guessing pairing ids, or tokens. A real one is refused too once the address is: the
    // limit is on the address, not on whether the next guess happens to be right.
    await enrolled()
    for (let i = 0; i < MAX_FAILED_ATTEMPTS; i += 1) {
      expect((await joinAs(identity(), 'ABCDEFGHJK')).status).toBe(404)
    }
    const pairing = await open()
    expect(await joinAs(identity(), pairing)).toEqual({
      status: 429,
      json: { error: 'too many attempts' },
    })
    clock += ATTEMPT_WINDOW_MS
    // The pairing expired with the window; a new one is what the device would show.
    expect((await joinAs(identity(), await open())).status).toBe(200)
  })

  it('counts no attempt that succeeded, and none on the signed routes', async () => {
    await enrolled()
    for (let i = 0; i < MAX_FAILED_ATTEMPTS + 2; i += 1) {
      expect((await fetchAs(identity())).status).toBe(401)
    }
    expect((await joinAs(identity(), await open())).status).toBe(200)
  })

  it('does not count what is refused on headers alone (second review of #218)', async () => {
    // Unsigned, or from a clock that has drifted: refused before a body is read, so they
    // cost nothing. And a skewed clock is the likeliest real failure at enrolment — told
    // "outside the time window" every time, a household can see what to fix.
    const token = await store.issueToken(clock)
    for (let i = 0; i < MAX_FAILED_ATTEMPTS + 2; i += 1) {
      const unsigned = await fetch(base + ROUTES.enrol, { method: 'POST', body: '{}' })
      expect(unsigned.status).toBe(401)
      const skewed = await call(base, device, {
        method: 'POST',
        path: ROUTES.enrol,
        body: { token, receiveKey: deviceReceive },
        at: clock - REQUEST_WINDOW_MS - 1,
      })
      expect(skewed).toEqual({ status: 401, json: { error: 'outside the time window' } })
    }
    expect((await enrol(device, token, deviceReceive)).status).toBe(204)
  })

  it('counts a bad signature at an open route', async () => {
    await enrolled()
    const pairing = await open()
    for (let i = 0; i < MAX_FAILED_ATTEMPTS; i += 1) {
      const forged = await call(base, identity(), {
        method: 'POST',
        path: `${ROUTES.pairings}/${pairing}/viewer`,
        body: { receiveKey: receiveKey(), commitment: ANY_COMMITMENT },
        signedBody: { receiveKey: receiveKey(), commitment: ANY_COMMITMENT },
        at: clock,
      })
      expect(forged.status).toBe(401)
    }
    expect((await joinAs(identity(), pairing)).status).toBe(429)
  })

  it('does not count what a signed request got wrong in its body (review of #218)', async () => {
    // A client with a bug in its request is not a stranger guessing; ten tries must not
    // lock it out of the route it needs.
    await enrolled()
    const pairing = await open()
    const path = `${ROUTES.pairings}/${pairing}/viewer`
    for (let i = 0; i < MAX_FAILED_ATTEMPTS + 2; i += 1) {
      const bad = await call(base, identity(), { method: 'POST', path, body: { receiveKey: 'x' } })
      expect(bad.status).toBe(400)
    }
    expect((await joinAs(identity(), pairing)).status).toBe(200)
  })

  it('answers the device again when it asks with its own keys, uncounted (review of #284)', async () => {
    // A device whose 204 was lost asks again with the token it used; the token is gone.
    const token = await store.issueToken(clock)
    expect((await enrol(device, token, deviceReceive)).status).toBe(204)
    for (let i = 0; i < MAX_FAILED_ATTEMPTS + 2; i += 1) {
      expect((await enrol(device, token, deviceReceive)).status).toBe(204)
    }
    expect((await joinAs(identity(), await open())).status).toBe(200)
  })

  it('refuses the device its own signing key with another receiving key, uncounted', async () => {
    await enrolled()
    for (let i = 0; i < MAX_FAILED_ATTEMPTS + 2; i += 1) {
      expect(await enrol(device, 'AAAAAAAAAAAAAAAAAAAAAA', receiveKey())).toEqual({
        status: 409,
        json: { error: 'that key is in use here' },
      })
    }
    expect((await joinAs(identity(), await open())).status).toBe(200)
  })

  it('does not count a household redeeming a token after its device enrolled', async () => {
    const token = await store.issueToken(clock)
    await store.enrolDevice(device.key, deviceReceive, clock)
    for (let i = 0; i < MAX_FAILED_ATTEMPTS + 2; i += 1) {
      expect((await enrol(identity(), token)).status).toBe(409)
    }
    expect((await joinAs(identity(), await open())).status).toBe(200)
  })

  it('does not count a viewer beaten to a pairing (KV-269)', async () => {
    // Only someone holding the id can be told it was taken, so it is no guess; the one it
    // would lock out is the viewer who was meant to join, trying again with the one key it
    // stored (T18, review of #270).
    await enrolled()
    const pairing = await open()
    expect((await joinAs(identity(), pairing)).status).toBe(200)
    const meant = identity()
    const meantReceive = receiveKey()
    for (let i = 0; i < MAX_FAILED_ATTEMPTS + 2; i += 1) {
      expect(await joinAs(meant, pairing, meantReceive)).toEqual({
        status: 409,
        json: { error: 'someone joined it already' },
      })
    }
    expect((await joinAs(meant, await open(), meantReceive)).status).toBe(200)
  })
})

describe('behind a reverse proxy (KV-268)', () => {
  /** A relay told `trustedProxy`, on the same store; the tests' requests come from 127.0.0.1. */
  async function behind(trustedProxy: string, tell?: (line: string) => void): Promise<string> {
    const relay = createRelayServer({ store, now: () => clock, trustedProxy, tell: tell ?? (() => {}) })
    const url = await listening(relay)
    onTestFinished(() => new Promise<void>((resolve) => relay.close(() => resolve())))
    return url
  }

  const joinVia = (url: string, pairing: string, from: string) =>
    call(url, identity(), {
      method: 'POST',
      path: `${ROUTES.pairings}/${pairing}/viewer`,
      body: { receiveKey: receiveKey(), commitment: ANY_COMMITMENT },
      at: clock,
      headers: { 'x-forwarded-for': from },
    })

  it('counts each address the trusted proxy forwards apart', async () => {
    await enrolled()
    const url = await behind('127.0.0.1')
    for (let i = 0; i < MAX_FAILED_ATTEMPTS; i += 1) {
      expect((await joinVia(url, 'ABCDEFGHJK', '198.51.100.9')).status).toBe(404)
    }
    const pairing = await open()
    expect(await joinVia(url, pairing, '198.51.100.9')).toEqual({
      status: 429,
      json: { error: 'too many attempts' },
    })
    // The household, through the same proxy, from its own address.
    expect((await joinVia(url, pairing, '203.0.113.7')).status).toBe(200)
  })

  it('counts one IPv6 subscriber’s addresses as one (review of #271)', async () => {
    await enrolled()
    const url = await behind('127.0.0.1')
    for (let i = 0; i < MAX_FAILED_ATTEMPTS; i += 1) {
      const from = `2001:db8:1:2:${(i + 1).toString(16)}::1`
      expect((await joinVia(url, 'ABCDEFGHJK', from)).status).toBe(404)
    }
    const pairing = await open()
    expect((await joinVia(url, pairing, '2001:db8:1:2::ffff')).status).toBe(429)
    expect((await joinVia(url, pairing, '2001:db8:1:3::1')).status).toBe(200)
  })

  it('counts by the last of two X-Forwarded-For lines, the proxy’s (review of #271)', async () => {
    // A stranger sends a line of their own, and the proxy adds one: Node joins the two,
    // and the stranger's, first, is never the one counted.
    await enrolled()
    const url = await behind('127.0.0.1')
    const path = `${ROUTES.pairings}/ABCDEFGHJK/viewer`
    const twoLines = (theirs: string) =>
      new Promise<number>((resolve, reject) => {
        const body = JSON.stringify({ receiveKey: receiveKey(), commitment: ANY_COMMITMENT })
        const signed = signedHeaders(identity(), { method: 'POST', path, body, at: clock })
        const headers = {
          ...Object.fromEntries(signed.map((line) => line.split(': '))),
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(body)),
          // An array goes as two lines, as a stranger's and the proxy's would arrive.
          'x-forwarded-for': [theirs, '198.51.100.9'],
        }
        const sent = request(url + path, { method: 'POST', headers }, (res) => {
          res.resume()
          res.on('end', () => resolve(res.statusCode ?? 0))
        })
        sent.on('error', reject)
        sent.end(body)
      })
    for (let i = 0; i < MAX_FAILED_ATTEMPTS; i += 1) {
      expect(await twoLines(`192.0.2.${String(i)}`)).toBe(404)
    }
    expect(await twoLines('192.0.2.99')).toBe(429)
    expect((await joinVia(url, await open(), '203.0.113.7')).status).toBe(200)
  })

  it('does not let a stranger walk round the limit by forwarding a new address each time', async () => {
    // What the stranger sends comes first; the proxy adds the address it saw them at last.
    await enrolled()
    const url = await behind('127.0.0.1')
    for (let i = 0; i < MAX_FAILED_ATTEMPTS; i += 1) {
      const from = `192.0.2.${String(i)}, 198.51.100.9`
      expect((await joinVia(url, 'ABCDEFGHJK', from)).status).toBe(404)
    }
    expect((await joinVia(url, await open(), '192.0.2.99, 198.51.100.9')).status).toBe(429)
  })

  it('says once, and with no address, when the trusted proxy forwards none (review of #271)', async () => {
    // The setting then changes nothing, and whoever runs the relay would not know.
    await enrolled()
    const told: string[] = []
    const url = await behind('127.0.0.1', (line) => told.push(line))
    const join = (headers: Record<string, string>) =>
      call(url, identity(), {
        method: 'POST',
        path: `${ROUTES.pairings}/ABCDEFGHJK/viewer`,
        body: { receiveKey: receiveKey(), commitment: ANY_COMMITMENT },
        at: clock,
        headers,
      })
    // A route that counts nothing does not read who sent it, so tells nothing either.
    const fetched = await call(url, identity(), { method: 'GET', path: ROUTES.envelopes, at: clock })
    expect(fetched.status).toBe(401)
    expect((await join({ 'x-forwarded-for': '203.0.113.7' })).status).toBe(404)
    expect(told).toEqual([])
    expect((await join({})).status).toBe(404)
    expect((await join({ 'x-forwarded-for': 'unknown' })).status).toBe(404)
    expect(told).toHaveLength(1)
    expect(told[0]).toMatch(/^A request came through the trusted proxy .* Said once\.$/)
    expect(told[0]).not.toMatch(/\d+\.\d+\.\d+\.\d+/)
  })

  it('reads no forwarded address from a request the trusted proxy did not send', async () => {
    // The relay is told of a proxy elsewhere, so these, from 127.0.0.1, are not its: every
    // one is counted as 127.0.0.1, whatever it forwards, as with no proxy named at all.
    await enrolled()
    const url = await behind('192.0.2.1')
    for (let i = 0; i < MAX_FAILED_ATTEMPTS; i += 1) {
      expect((await joinVia(url, 'ABCDEFGHJK', `198.51.100.${String(i)}`)).status).toBe(404)
    }
    expect((await joinVia(url, await open(), '203.0.113.7')).status).toBe(429)
  })
})

describe('the address a request is counted as (KV-268)', () => {
  const proxy = isFrom('127.0.0.1')

  it('is the connection’s, when no proxy is trusted, whatever the request forwards', () => {
    expect(countedAddress('127.0.0.1', '203.0.113.7', null)).toBe('127.0.0.1')
    expect(countedAddress('::ffff:127.0.0.1', undefined, null)).toBe('127.0.0.1')
    expect(countedAddress(undefined, '203.0.113.7', proxy)).toBe('unknown')
  })

  it('is the connection’s, when it is not from the trusted proxy', () => {
    expect(countedAddress('192.0.2.1', '203.0.113.7', proxy)).toBe('192.0.2.1')
  })

  it('is the last address forwarded, from the trusted proxy, however its address is written', () => {
    expect(countedAddress('127.0.0.1', '198.51.100.1, 203.0.113.7', proxy)).toBe('203.0.113.7')
    expect(countedAddress('::ffff:127.0.0.1', '203.0.113.7', proxy)).toBe('203.0.113.7')
    expect(countedAddress('127.0.0.1', ['198.51.100.1', '203.0.113.7'], proxy)).toBe('203.0.113.7')
    expect(countedAddress('127.0.0.1', ' 2001:DB8::1 ', proxy)).toBe('2001:db8::1')
    expect(countedAddress('::1', '203.0.113.7', isFrom('0:0:0:0:0:0:0:1'))).toBe('203.0.113.7')
  })

  it('is the proxy’s, shared, when the proxy forwards no address last', () => {
    for (const forwarded of [undefined, '', 'unknown', '203.0.113.7, ', '203.0.113.7, x']) {
      expect(countedAddress('127.0.0.1', forwarded, proxy), String(forwarded)).toBe('127.0.0.1')
    }
  })

  it('drops a port the proxy wrote beside an address (review of #271)', () => {
    expect(forwardedAddress('203.0.113.7:51234')).toBe('203.0.113.7')
    expect(forwardedAddress('[2001:db8::1]:443')).toBe('2001:db8::1')
    expect(forwardedAddress(' [2001:DB8::1] ')).toBe('2001:db8::1')
    expect(forwardedAddress('2001:db8::1')).toBe('2001:db8::1')
    for (const entry of ['unknown', '', '203.0.113.7:', '203.0.113.7:123456', '[unknown]:443']) {
      expect(forwardedAddress(entry), entry).toBeNull()
    }
    const withPort = countedAddress('127.0.0.1', '198.51.100.1, 203.0.113.7:51234', proxy)
    expect(withPort).toBe('203.0.113.7')
  })

  it('takes no name for the proxy', () => {
    expect(() => isFrom('localhost')).toThrow(/not an IP address/)
  })
})

describe('the attempt ledger', () => {
  it('forgets an address that failed and never came back (review of #218)', () => {
    // Strangers reach it from as many addresses as they have; one that never returns
    // must not stay for the life of the process.
    const ledger = attemptLedger()
    const t0 = 1_000_000
    for (let i = 0; i < 100; i += 1) ledger.failed(`198.51.100.${i}`, t0)
    expect(ledger.size()).toBe(100)
    ledger.allowed('203.0.113.1', t0 + ATTEMPT_WINDOW_MS + ATTEMPT_SWEEP_MS)
    expect(ledger.size()).toBe(0)
  })

  it('keeps an address whose failures are still inside the window', () => {
    const ledger = attemptLedger()
    ledger.failed('198.51.100.1', 0)
    ledger.allowed('203.0.113.1', ATTEMPT_WINDOW_MS - 1)
    expect(ledger.size()).toBe(1)
  })

  it('counts an IPv6 address by its /64, one subscriber’s (review of #271)', () => {
    const ledger = attemptLedger()
    for (let i = 0; i < MAX_FAILED_ATTEMPTS; i += 1) {
      ledger.failed(`2001:db8:1:2:${(i + 1).toString(16)}::1`, 0)
    }
    expect(ledger.size()).toBe(1)
    expect(ledger.allowed('2001:db8:1:2:ffff:ffff:ffff:ffff', 1)).toBe(false)
    expect(ledger.allowed('2001:db8:1:3::1', 1)).toBe(true)
    expect(ledger.allowed('198.51.100.1', 1)).toBe(true)
  })

  it(`keeps ${MAX_ADDRESSES_COUNTED} addresses apart, and counts the rest as one (review of #271)`, () => {
    // A stranger with more addresses than that fills it, and is back to sharing one
    // limit, as everyone behind a proxy did before KV-268: bounded, and fail-closed.
    const ledger = attemptLedger()
    const nth = (n: number) => `10.${String(n >> 16)}.${String((n >> 8) & 255)}.${String(n & 255)}`
    for (let n = 0; n < MAX_ADDRESSES_COUNTED; n += 1) ledger.failed(nth(n), 0)
    expect(ledger.size()).toBe(MAX_ADDRESSES_COUNTED)
    for (let n = 0; n < MAX_FAILED_ATTEMPTS; n += 1) {
      ledger.failed(nth(MAX_ADDRESSES_COUNTED + n), 1)
    }
    expect(ledger.size()).toBe(MAX_ADDRESSES_COUNTED + 1)
    expect(ledger.allowed(nth(MAX_ADDRESSES_COUNTED * 2), 2)).toBe(false)
    // One it already held is still counted apart.
    expect(ledger.allowed(nth(0), 2)).toBe(true)
    // And once the window passes, a new address is counted apart again.
    const later = ATTEMPT_WINDOW_MS + ATTEMPT_SWEEP_MS
    expect(ledger.allowed(nth(MAX_ADDRESSES_COUNTED * 2), later)).toBe(true)
    expect(ledger.size()).toBe(0)
  })

  it('reads an IPv6 address’s /64 however it is written', () => {
    const prefix = '2001:db8:1:2::/64'
    expect(counterKey('2001:db8:1:2:aaaa::1')).toBe(prefix)
    expect(counterKey('2001:0db8:0001:0002:0000:0000:0000:0001')).toBe(prefix)
    expect(counterKey('2001:db8:1:2::')).toBe(prefix)
    expect(counterKey('2001:db8:1:2::1%eth0')).toBe(prefix)
    expect(counterKey('2001:db8:1::2:3:4:5')).toBe('2001:db8:1:0::/64')
    expect(counterKey('64:ff9b::192.0.2.1')).toBe('64:ff9b:0:0::/64')
    expect(counterKey('::1')).toBe('0:0:0:0::/64')
    expect(counterKey('::')).toBe('0:0:0:0::/64')
    expect(counterKey('198.51.100.1')).toBe('198.51.100.1')
    expect(counterKey('unknown')).toBe('unknown')
  })
})

describe('a mailbox’s ceiling', () => {
  it(`takes ${MAX_WAITING_PER_VIEWER} envelopes for a viewer, and refuses the next`, async () => {
    await enrolled()
    const ann = identity()
    const pairing = await open()
    await approve(ann, pairing)
    for (let from = 1; from <= MAX_WAITING_PER_VIEWER; from += MAX_ENVELOPES_PER_POST) {
      const envelopes = Array.from({ length: MAX_ENVELOPES_PER_POST }, (_, i) => ({
        viewer: ann.key,
        stream: from + i,
        sealed: sealed(`s${from + i}`),
      }))
      const posted = await call(base, device, {
        method: 'POST',
        path: ROUTES.envelopes,
        body: { envelopes },
        at: clock,
      })
      expect(posted.status).toBe(200)
    }
    const over = await call(base, device, {
      method: 'POST',
      path: ROUTES.envelopes,
      body: { envelopes: [{ viewer: ann.key, stream: MAX_WAITING_PER_VIEWER + 1, sealed: 'x' }] },
      at: clock,
    })
    expect(over).toEqual({ status: 507, json: { error: 'a mailbox is full' } })
    const mailbox = (await fetchAs(ann)).json as { envelopes: unknown[] }
    expect(mailbox.envelopes).toHaveLength(MAX_WAITING_PER_VIEWER)
  })
})

describe('the log', () => {
  it('cannot stop the relay by failing (review of #218)', async () => {
    // A full disk or a closed pipe behind the log must not take the household's relay
    // down: the request is answered, and the next one too.
    const failing = createRelayServer({
      store,
      now: () => clock,
      log: () => {
        throw new Error('the log sink died')
      },
    })
    const failingBase = await listening(failing)
    try {
      expect((await fetch(failingBase + ROUTES.envelopes)).status).toBe(401)
      expect((await fetch(failingBase + ROUTES.envelopes)).status).toBe(401)
    } finally {
      await new Promise((resolve) => failing.close(resolve))
    }
  })

  it('records method, route, status and time, and no key, token, id or byte sent', async () => {
    const token = await store.issueToken(clock)
    await enrol(device, token, deviceReceive)
    const ann = identity()
    const pairing = await open()
    await approve(ann, pairing)
    await call(base, device, {
      method: 'POST',
      path: ROUTES.envelopes,
      body: { envelopes: [{ viewer: ann.key, stream: 1, sealed: sealed('a reading') }] },
      at: clock,
    })
    await fetchAs(ann)
    await call(base, device, { method: 'DELETE', path: ROUTES.viewers + ann.key, at: clock })
    const text = JSON.stringify(logged)
    const secrets = [
      device.key,
      deviceReceive,
      ann.key,
      token,
      pairing,
      valueOf(ann, pairing),
      sealed('a reading'),
    ]
    for (const secret of secrets) {
      expect(text).not.toContain(secret)
    }
    expect(logged.map((entry) => entry.route)).toEqual([
      ROUTES.enrol,
      ROUTES.pairings,
      `${ROUTES.pairings}/:pairing/viewer`,
      `${ROUTES.pairings}/:pairing/device`,
      `${ROUTES.pairings}/:pairing/reveal`,
      `${ROUTES.pairings}/:pairing/confirm`,
      ROUTES.envelopes,
      ROUTES.envelopes,
      `${ROUTES.viewers}:viewer`,
    ])
    expect(Object.keys(logged[0] ?? {}).sort()).toEqual(['method', 'ms', 'route', 'status'])
  })

  it('cuts a stalled request at its timeout, not at Node’s sweep, and logs it', async () => {
    // Measured, since the constant alone was once wrong by twenty seconds (second review
    // of #218): Node only notices a timeout when it checks its connections.
    const headersTimeoutMs = 1500
    const slow = createRelayServer({
      store,
      log: (entry) => logged.push(entry),
      headersTimeoutMs,
    })
    const slowBase = await listening(slow)
    try {
      const started = Date.now()
      const answer = await new Promise<string>((resolve, reject) => {
        const { port } = new URL(slowBase)
        const socket = connect(Number(port), '127.0.0.1', () =>
          socket.write('GET /v1/envelopes HTTP/1.1\r\nHost: relay\r\n'),
        )
        let text = ''
        socket.on('data', (chunk) => (text += chunk.toString()))
        socket.on('end', () => resolve(text))
        socket.on('error', reject)
      })
      const took = Date.now() - started
      expect(answer).toMatch(/^HTTP.1.1 408 /)
      expect(took).toBeGreaterThanOrEqual(headersTimeoutMs - 50)
      expect(took).toBeLessThan(headersTimeoutMs + CONNECTIONS_CHECK_MS + 500)
      const [entry] = logged
      expect(entry).toMatchObject({ route: 'unknown', status: 408 })
      expect(entry?.ms).toBeGreaterThanOrEqual(headersTimeoutMs - 50)
    } finally {
      await new Promise((resolve) => slow.close(resolve))
    }
  }, 10_000)

  it('answers headers too large as Node does, 431, and logs it so', async () => {
    const answer = await new Promise<string>((resolve, reject) => {
      const { port } = server.address() as { port: number }
      const big = 'x'.repeat(20 * 1024)
      const socket = connect(port, '127.0.0.1', () =>
        socket.write(`GET /v1/envelopes HTTP/1.1\r\nHost: relay\r\nX-Big: ${big}\r\n\r\n`),
      )
      let text = ''
      socket.on('data', (chunk) => (text += chunk.toString()))
      socket.on('end', () => resolve(text))
      socket.on('error', reject)
    })
    expect(answer).toMatch(/^HTTP.1.1 431 /)
    expect(logged).toMatchObject([{ route: 'unknown', status: 431 }])
  })

  it('logs a request Node refuses before it is routed (review of #218)', async () => {
    // The same path a request cut by the timeouts takes; one Node cannot parse is quicker
    // to make than one that waits out a timeout.
    const answer = await new Promise<string>((resolve, reject) => {
      const { port } = server.address() as { port: number }
      const socket = connect(port, '127.0.0.1', () => socket.write('NOT HTTP\r\n\r\n'))
      let text = ''
      socket.on('data', (chunk) => (text += chunk.toString()))
      socket.on('end', () => resolve(text))
      socket.on('error', reject)
    })
    expect(answer).toMatch(/^HTTP\/1\.1 400 Bad Request/)
    expect(logged).toEqual([{ method: '', route: 'unknown', status: 400, ms: 0 }])
  })

  it.each([
    ['/v1/envelopes', '/v1/envelopes'],
    ['/v1/viewers/anything', '/v1/viewers/:viewer'],
    ['/v1/pairings/ABCDEFGHJK', '/v1/pairings/:pairing'],
    ['/v1/pairings/ABCDEFGHJK/confirm', '/v1/pairings/:pairing/confirm'],
    ['/v1/pairings/ABCDEFGHJK/device', '/v1/pairings/:pairing/device'],
    ['/v1/pairings/ABCDEFGHJK/reveal', '/v1/pairings/:pairing/reveal'],
    ['/v1/somewhere/else', 'unknown'],
  ])('names %s as %s', (path, route) => {
    expect(routeOf(path)).toBe(route)
  })
})
