import { createHash, randomBytes } from 'node:crypto'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import sodium from 'libsodium-wrappers'
import {
  ANSWER_WAIT_MS,
  ENROL_TOKEN_TTL_MS,
  HEADERS,
  REFUSED,
  requestBytes,
  ROUTES,
} from '@kinvue/core/sync/protocol'
import {
  type DeviceSecrets,
  type DeviceSigner,
  publicKeys,
  signCard,
  signVoidCard,
  signEnding,
  signRequest,
} from '../main/envelope-seal'
import {
  addressProblem,
  createRelayClient,
  createRelayTransport,
  type EnrolRefusal,
  enrolWords,
  MAX_ANSWER_BYTES,
  type RelayClient,
  type RelayTransport,
} from '../main/relay-client'

/**
 * The check-in device's relay client (KV-282), against a stand-in `fetch`: what it sends,
 * how it signs it, and how it reads each answer. `relay-client-relay.test.ts` runs it
 * against the real relay.
 */

const secrets = (): DeviceSecrets => ({
  signSeed: new Uint8Array(randomBytes(32)),
  receiveSecret: new Uint8Array(randomBytes(32)),
})

/** A signer over `keys`, as the key store hands one out. */
const signerOf = (keys: DeviceSecrets): DeviceSigner => ({
  keys: () => publicKeys(keys),
  sign: (request) => signRequest(keys, request),
  signEnding: (viewer) => signEnding(keys, viewer),
  signCard: (c) => signCard(keys, c),
  signVoidCard: (c) => signVoidCard(keys, c),
})

const TOKEN = 'abcdefghijklmnopqrstuv'
const ADDRESS = 'https://relay.example'

interface Sent {
  url: string
  init: RequestInit
}

type Answer = Response | Error

/** A `fetch` that answers each call with the next of `answers`, and records what it was sent. */
function standIn(...answers: Answer[]): { fetch: typeof fetch; sent: Sent[] } {
  const sent: Sent[] = []
  const fetchLike = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    sent.push({ url: String(input), init: init ?? {} })
    const next = answers.shift()
    if (next === undefined) throw new Error('asked more than the test answers')
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next)
  }
  return { fetch: fetchLike as typeof fetch, sent }
}

type Fetch = typeof fetch

const transportOf = (send: Fetch, keys = secrets(), now?: () => number): RelayTransport =>
  createRelayTransport({ address: ADDRESS, signer: signerOf(keys), fetch: send, now })

const clientOf = (send: Fetch, keys = secrets()): RelayClient =>
  createRelayClient(transportOf(send, keys))

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const empty = (status: number): Response => new Response(null, { status })
const refusal = (status: number, error: string): Response => json(status, { error })

const headersOf = (s: Sent): Record<string, string> => s.init.headers as Record<string, string>

/** Whether `s` carries the device's signature over `path`, as the relay would check it. */
function signedOver(s: Sent, path: string, key: string): boolean {
  const h = headersOf(s)
  const signed = requestBytes({
    method: String(s.init.method),
    path,
    at: Number(h[HEADERS.at]),
    nonce: h[HEADERS.nonce] ?? '',
    bodyHash: h[HEADERS.bodyHash] ?? '',
  })
  return sodium.crypto_sign_verify_detached(
    Buffer.from(h[HEADERS.signature] ?? '', 'base64url'),
    Buffer.from(signed, 'utf8'),
    Buffer.from(key, 'base64url'),
  )
}

beforeAll(async () => {
  await sodium.ready
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('waiting its turn (KV-311)', () => {
  it('waits before the request is timed and signed, so one held back is not signed late', async () => {
    const keys = secrets()
    const { fetch, sent } = standIn(empty(200))
    let at = 1000
    let go = (): void => undefined
    const transport = createRelayTransport({
      address: ADDRESS,
      signer: signerOf(keys),
      fetch,
      now: () => at,
      turn: () => new Promise((done) => (go = done)),
    })
    const asked = transport.request('GET', ROUTES.deliveries)
    await new Promise((done) => setTimeout(done, 0))
    expect(sent).toEqual([])
    at = 900_000
    go()
    await asked
    expect(sent).toHaveLength(1)
    expect(headersOf(sent[0] as Sent)[HEADERS.at]).toBe('900000')
  })
})

describe('the relay address', () => {
  it.each([
    'https://relay.example',
    'https://relay.example/',
    'https://relay.example:8443',
    '  https://relay.example  ',
    'https://localhost:8443',
    'http://127.0.0.1:8787',
    'http://127.5.6.7:8787',
    'http://[::1]:8787',
  ])('takes %s', (address) => {
    expect(addressProblem(address)).toBeNull()
  })

  it.each([
    ['http://relay.example', 'https://'],
    ['http://192.168.1.10:8787', 'https://'],
    ['http://[::2]:8787', 'https://'],
    ['http://localhost.relay.example', 'https://'],
    // A name is what the resolver says it is, so this computer is named by number.
    ['http://localhost:8787', 'http://127.0.0.1'],
    ['ftp://relay.example', 'not a web address'],
    ['relay.example', 'not a web address'],
    ['', 'not a web address'],
    ['https://me:secret@relay.example', 'name or a password'],
    ['https://relay.example/kinvue', 'name alone'],
    ['https://relay.example/?a=1', 'name alone'],
    ['https://relay.example/#a', 'name alone'],
  ])('refuses %s', (address, words) => {
    expect(addressProblem(address)).toContain(words)
  })

  it('is checked before anything is sent', () => {
    const { fetch, sent } = standIn()
    expect(() =>
      createRelayTransport({ address: 'http://relay.example', signer: signerOf(secrets()), fetch }),
    ).toThrow('https://')
    expect(sent).toHaveLength(0)
  })

  it('is kept as its origin, by the transport and the client', () => {
    const transport = createRelayTransport({
      address: ' https://relay.example/ ',
      signer: signerOf(secrets()),
    })
    expect(transport.address).toBe('https://relay.example')
    expect(createRelayClient(transport).address).toBe('https://relay.example')
  })
})

describe('a request', () => {
  it('is signed by the device, over the method, path, time, nonce and body', async () => {
    const keys = secrets()
    const { fetch, sent } = standIn(empty(204))
    const transport = transportOf(fetch, keys, () => 1234)
    await transport.request('POST', '/v1/pairings/ABCDEFGHJK/device?x=1', { value: 'v' })

    const [s] = sent
    if (s === undefined) throw new Error('nothing sent')
    expect(s.url).toBe(`${ADDRESS}/v1/pairings/ABCDEFGHJK/device?x=1`)
    expect(s.init.method).toBe('POST')
    expect(s.init.body).toBe(JSON.stringify({ value: 'v' }))
    const h = headersOf(s)
    const { key } = await publicKeys(keys)
    expect(h[HEADERS.key]).toBe(key)
    expect(h[HEADERS.at]).toBe('1234')
    expect(h['content-type']).toBe('application/json')
    const bodyHash = createHash('sha256').update(String(s.init.body), 'utf8').digest('hex')
    expect(h[HEADERS.bodyHash]).toBe(bodyHash)
    expect(signedOver(s, '/v1/pairings/ABCDEFGHJK/device?x=1', key)).toBe(true)
  })

  it('signs the path as it is sent, where the URL rewrites it (review of #284)', async () => {
    const keys = secrets()
    const { fetch, sent } = standIn(empty(204))
    await transportOf(fetch, keys).request('GET', '/v1/x/../deliveries?a=b c')
    const [s] = sent
    if (s === undefined) throw new Error('nothing sent')
    expect(s.url).toBe(`${ADDRESS}/v1/deliveries?a=b%20c`)
    const { key } = await publicKeys(keys)
    expect(signedOver(s, '/v1/deliveries?a=b%20c', key)).toBe(true)
    expect(signedOver(s, '/v1/x/../deliveries?a=b c', key)).toBe(false)
  })

  it('takes the device keys from the signer, once', async () => {
    const keys = secrets()
    const signer = signerOf(keys)
    const asked = vi.spyOn(signer, 'keys')
    const { fetch } = standIn(empty(204), empty(204))
    const transport = createRelayTransport({ address: ADDRESS, signer, fetch })
    await transport.request('GET', ROUTES.deliveries)
    await transport.request('GET', ROUTES.deliveries)
    expect(await transport.keys()).toEqual(await publicKeys(keys))
    expect(asked).toHaveBeenCalledTimes(1)
  })

  it('without a body signs the empty body, and says no content type', async () => {
    const { fetch, sent } = standIn(json(200, { viewers: [] }))
    await transportOf(fetch).request('GET', ROUTES.deliveries)
    const [s] = sent
    if (s === undefined) throw new Error('nothing sent')
    expect(s.init.body).toBeUndefined()
    const h = headersOf(s)
    expect(h[HEADERS.bodyHash]).toBe(createHash('sha256').update('').digest('hex'))
    expect(h['content-type']).toBeUndefined()
  })

  it('carries a fresh nonce each time', async () => {
    const { fetch, sent } = standIn(empty(204), empty(204))
    const transport = transportOf(fetch)
    await transport.request('GET', ROUTES.deliveries)
    await transport.request('GET', ROUTES.deliveries)
    const [a, b] = sent.map((s) => headersOf(s)[HEADERS.nonce])
    expect(a).toMatch(/^[A-Za-z0-9_-]{22}$/)
    expect(a).not.toBe(b)
  })

  it('follows no redirect', async () => {
    const { fetch, sent } = standIn(empty(204))
    await transportOf(fetch).request('GET', ROUTES.deliveries)
    expect(sent[0]?.init.redirect).toBe('error')
    expect(sent[0]?.init.signal).toBeInstanceOf(AbortSignal)
  })

  it('waits for an answer longer than the relay waits for a request (review of #284)', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    const { fetch } = standIn(empty(204))
    await transportOf(fetch).request('GET', ROUTES.deliveries)
    expect(timeout).toHaveBeenCalledWith(ANSWER_WAIT_MS)
  })

  it.each(['v1/deliveries', '//elsewhere.example/v1/deliveries', '/v1/deliveries#a'])(
    'refuses %s as a path at the relay, and sends nothing',
    async (path) => {
      const { fetch, sent } = standIn()
      await expect(transportOf(fetch).request('GET', path)).rejects.toThrow('not a path')
      expect(sent).toHaveLength(0)
    },
  )

  it('reads the answer as its status and JSON body', async () => {
    const { fetch } = standIn(json(201, { pairing: 'ABCDEFGHJK', expiresAt: 5 }))
    expect(await transportOf(fetch).request('POST', ROUTES.pairings)).toEqual({
      status: 201,
      body: { pairing: 'ABCDEFGHJK', expiresAt: 5 },
    })
  })

  it('reads an empty answer, or one that is not JSON, as no body', async () => {
    const { fetch } = standIn(empty(204), new Response('<html>', { status: 502 }))
    const transport = transportOf(fetch)
    expect(await transport.request('GET', ROUTES.deliveries)).toEqual({ status: 204, body: null })
    expect(await transport.request('GET', ROUTES.deliveries)).toEqual({ status: 502, body: null })
  })

  it('is no answer when nothing came back', async () => {
    const { fetch } = standIn(new TypeError('fetch failed'))
    expect(await transportOf(fetch).request('GET', ROUTES.deliveries)).toBeNull()
  })

  it('is no answer when the answer says it is too long, and is not read', async () => {
    let pulled = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1
        controller.enqueue(new Uint8Array(1024))
      },
    })
    const tooLong = new Response(body, {
      status: 200,
      headers: { 'content-length': String(MAX_ANSWER_BYTES + 1) },
    })
    const { fetch } = standIn(tooLong)
    expect(await transportOf(fetch).request('GET', ROUTES.deliveries)).toBeNull()
    // A stream pulls ahead of its reader; none of it was read past that.
    expect(pulled).toBeLessThanOrEqual(1)
  })

  it('is no answer when the answer runs past the limit unannounced', async () => {
    let sentBytes = 0
    const body = new ReadableStream<Uint8Array>({
      // Ends a little past the limit, so a client that reads it all is caught by what it
      // returns, not by running out of memory.
      pull(controller) {
        if (sentBytes > MAX_ANSWER_BYTES + 128 * 1024) {
          controller.close()
          return
        }
        sentBytes += 64 * 1024
        controller.enqueue(new TextEncoder().encode('"'.padEnd(64 * 1024, 'x')))
      },
    })
    const { fetch } = standIn(new Response(body, { status: 200 }))
    expect(await transportOf(fetch).request('GET', ROUTES.deliveries)).toBeNull()
    expect(sentBytes).toBeLessThan(MAX_ANSWER_BYTES + 3 * 64 * 1024)
  })

  it('reads an answer of exactly the limit', async () => {
    const text = JSON.stringify('x'.repeat(MAX_ANSWER_BYTES - 2))
    const { fetch } = standIn(new Response(text, { status: 200 }))
    const answer = await transportOf(fetch).request('GET', ROUTES.deliveries)
    expect(answer?.status).toBe(200)
    expect((answer?.body as string).length).toBe(MAX_ANSWER_BYTES - 2)
  })

  it('is no answer when the answer stops partway', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"viewers":'))
        controller.error(new Error('connection reset'))
      },
    })
    const { fetch } = standIn(new Response(body, { status: 200 }))
    expect(await transportOf(fetch).request('GET', ROUTES.deliveries)).toBeNull()
  })
})

describe('the client', () => {
  it('has no call that signs whatever it is given (review of #284)', () => {
    const client = clientOf(standIn().fetch)
    expect(Object.keys(client).sort()).toEqual([
      'addPairingValue',
      'address',
      'cancelCard',
      'card',
      'closePairing',
      'confirmPairing',
      'deliveries',
      'dropCard',
      'endViewer',
      'enrol',
      'enrolled',
      'keys',
      'openPairing',
      'pairing',
      'postEnvelopes',
      'putBack',
      'setCard',
    ])
  })

  it('gives the device keys the transport signs with', async () => {
    const keys = secrets()
    expect(await clientOf(standIn().fetch, keys).keys()).toEqual(await publicKeys(keys))
  })
})

describe('the pairing calls (KV-283)', () => {
  const ID = 'ABCDEFGHJK'
  const VALUE = 'A'.repeat(43)

  it.each([
    ['openPairing', (c: RelayClient) => c.openPairing(), 'POST', ROUTES.pairings, undefined],
    ['pairing', (c: RelayClient) => c.pairing(ID), 'GET', `${ROUTES.pairings}/${ID}`, undefined],
    [
      'addPairingValue',
      (c: RelayClient) => c.addPairingValue(ID, VALUE),
      'POST',
      `${ROUTES.pairings}/${ID}/device`,
      JSON.stringify({ value: VALUE }),
    ],
    ['confirmPairing', (c: RelayClient) => c.confirmPairing(ID), 'POST', `${ROUTES.pairings}/${ID}/confirm`, undefined],
    ['closePairing', (c: RelayClient) => c.closePairing(ID), 'DELETE', `${ROUTES.pairings}/${ID}`, undefined],
    [
      'putBack',
      (c: RelayClient) => c.putBack({ key: 'A'.repeat(43), receiveKey: 'B'.repeat(42) + 'A' }, 7),
      'POST',
      ROUTES.viewers + 'A'.repeat(43),
      JSON.stringify({ receiveKey: 'B'.repeat(42) + 'A', ackedThrough: 7 }),
    ],
    ['deliveries', (c: RelayClient) => c.deliveries(), 'GET', ROUTES.deliveries, undefined],
  ] as const)('%s asks its route, and gives the answer as it came', async (_, ask, method, path, body) => {
    const { fetch, sent } = standIn(json(200, { said: 'this' }))
    expect(await ask(clientOf(fetch))).toEqual({ status: 200, body: { said: 'this' } })
    expect(sent[0]?.url).toBe(ADDRESS + path)
    expect(sent[0]?.init.method).toBe(method)
    expect(sent[0]?.init.body).toBe(body)
  })

  it.each(['../enrol', 'abcdefghjk', 'ABCDEFGHJ', 'ABCDEFGHJK/confirm', ''])(
    'refuses %j as a pairing’s id, and sends nothing',
    async (id) => {
      const { fetch, sent } = standIn()
      const client = clientOf(fetch)
      await expect(client.pairing(id)).rejects.toThrow('not a pairing')
      await expect(client.addPairingValue(id, VALUE)).rejects.toThrow('not a pairing')
      await expect(client.confirmPairing(id)).rejects.toThrow('not a pairing')
      await expect(client.closePairing(id)).rejects.toThrow('not a pairing')
      expect(sent).toHaveLength(0)
    },
  )
})

describe('taking away a card made void (KV-352)', () => {
  it('names it with this device’s signature that it is void', async () => {
    const CARD = Buffer.alloc(32, 9).toString('base64url')
    const { fetch, sent } = standIn(empty(204))
    const keys = secrets()
    expect(await clientOf(fetch, keys).dropCard(CARD)).toEqual({ status: 204, body: null })
    expect(sent[0]?.url).toBe(`${ADDRESS}${ROUTES.card}?card=${CARD}&signature=${await signVoidCard(keys, CARD)}`)
    expect(sent[0]?.init.method).toBe('DELETE')
  })
})

describe('ending a viewer’s share (KV-300)', () => {
  const KEY = Buffer.alloc(32, 7).toString('base64url')

  it('asks the viewer’s route, and gives the answer as it came', async () => {
    const { fetch, sent } = standIn(empty(204))
    const keys = secrets()
    expect(await clientOf(fetch, keys).endViewer(KEY)).toEqual({ status: 204, body: null })
    // With this device's signature that it ended, for the viewer's phone to check (KV-317).
    const ending = await signEnding(keys, KEY)
    expect(sent[0]?.url).toBe(`${ADDRESS}${ROUTES.viewers}${KEY}?ending=${ending}`)
    expect(sent[0]?.init.method).toBe('DELETE')
    expect(sent[0]?.init.body).toBeUndefined()
  })

  it.each(['../deliveries', '', 'not a key', `${KEY}/x`, Buffer.alloc(31, 7).toString('base64url')])(
    'refuses %j as a viewer’s key, and sends nothing',
    async (key) => {
      const { fetch, sent } = standIn()
      await expect(clientOf(fetch).endViewer(key)).rejects.toThrow('not a viewer')
      expect(sent).toHaveLength(0)
    },
  )
})

describe('posting envelopes (KV-304)', () => {
  it('posts them to the envelopes route, signed, and gives the answer as it came', async () => {
    const posted = { added: 1, replaced: 0, held: 0, acknowledged: 0 }
    const { fetch, sent } = standIn(json(200, posted))
    const envelope = { viewer: Buffer.alloc(32, 7).toString('base64url'), stream: 1, sealed: 'AAAA' }
    expect(await clientOf(fetch).postEnvelopes([envelope])).toEqual({ status: 200, body: posted })
    expect(sent[0]?.url).toBe(`${ADDRESS}${ROUTES.envelopes}`)
    expect(sent[0]?.init.method).toBe('POST')
    expect(JSON.parse(String(sent[0]?.init.body))).toEqual({ envelopes: [envelope] })
  })
})

describe('whether the relay knows this device', () => {
  it.each([
    ['knows it', json(200, { viewers: [] }), true],
    ['does not', refusal(401, REFUSED.notEnrolled), false],
    ['says something else', refusal(401, REFUSED.clock), null],
    ['fails', empty(500), null],
    ['does not answer', new TypeError('fetch failed'), null],
  ] as const)('when the relay %s', async (_, answer, known) => {
    const { fetch, sent } = standIn(answer)
    expect(await clientOf(fetch).enrolled()).toBe(known)
    expect(sent[0]?.url).toBe(ADDRESS + ROUTES.deliveries)
    expect(sent[0]?.init.method).toBe('GET')
  })
})

describe('enrolment', () => {
  it('sends the token and the receiving key, signed', async () => {
    const keys = secrets()
    const { fetch, sent } = standIn(empty(204))
    expect(await clientOf(fetch, keys).enrol(`  ${TOKEN}\n`)).toEqual({ outcome: 'enrolled' })
    expect(sent).toHaveLength(1)
    expect(sent[0]?.url).toBe(ADDRESS + ROUTES.enrol)
    expect(sent[0]?.init.method).toBe('POST')
    const { key, receiveKey } = await publicKeys(keys)
    expect(JSON.parse(String(sent[0]?.init.body))).toEqual({ token: TOKEN, receiveKey })
    expect(headersOf(sent[0] as Sent)[HEADERS.key]).toBe(key)
  })

  it.each(['', 'abc', `${TOKEN}x`, 'abcdefghijklmnopqrst+/', 'abcdefghij klmnopqrstu'])(
    'refuses %j as not a token, and sends nothing',
    async (typed) => {
      const { fetch, sent } = standIn()
      const result = await clientOf(fetch).enrol(typed)
      expect(result.outcome).toBe('not-a-token')
      expect(sent).toHaveLength(0)
    },
  )

  it('says a drifted clock is a clock', async () => {
    const { fetch, sent } = standIn(refusal(401, REFUSED.clock))
    expect(await clientOf(fetch).enrol(TOKEN)).toMatchObject({ outcome: 'clock', status: 401 })
    expect(sent).toHaveLength(1)
  })

  it('says no answer is no answer', async () => {
    const { fetch } = standIn(new TypeError('fetch failed'))
    expect(await clientOf(fetch).enrol(TOKEN)).toMatchObject({
      outcome: 'unreachable',
      status: null,
    })
  })

  describe('too many attempts (review of #284)', () => {
    it('is enrolled after all when the relay knows this device', async () => {
      const { fetch, sent } = standIn(refusal(429, 'too many attempts'), json(200, { viewers: [] }))
      expect(await clientOf(fetch).enrol(TOKEN)).toEqual({ outcome: 'enrolled' })
      expect(sent[1]?.url).toBe(ADDRESS + ROUTES.deliveries)
    })

    it.each([
      ['does not know it', refusal(401, REFUSED.notEnrolled)],
      ['cannot say', empty(500)],
      ['does not answer', new TypeError('fetch failed')],
    ] as const)('is too many when the relay %s', async (_, asked) => {
      const { fetch } = standIn(refusal(429, 'too many attempts'), asked)
      expect(await clientOf(fetch).enrol(TOKEN)).toMatchObject({
        outcome: 'too-many',
        status: 429,
      })
    })
  })

  describe('a refused token', () => {
    it('is enrolled after all when the relay knows this device: an answer was lost', async () => {
      const { fetch, sent } = standIn(refusal(401, REFUSED.token), json(200, { viewers: [] }))
      expect(await clientOf(fetch).enrol(TOKEN)).toEqual({ outcome: 'enrolled' })
      expect(sent[1]?.url).toBe(ADDRESS + ROUTES.deliveries)
    })

    it('is T17: possibly someone else, when the relay does not know this device', async () => {
      const { fetch } = standIn(refusal(401, REFUSED.token), refusal(401, REFUSED.notEnrolled))
      const result = await clientOf(fetch).enrol(TOKEN)
      expect(result).toMatchObject({ outcome: 'token-refused', status: 401 })
      if (result.outcome === 'enrolled') throw new Error('enrolled')
      expect(result.words).toContain('someone else may have used it first')
      expect(result.words).toContain('a check-in device is enrolled')
      expect(result.words).toContain('removing its data file')
      expect(result.words).not.toMatch(/connect/i)
    })

    it.each([
      ['has no answer', new TypeError('fetch failed')],
      ['is answered otherwise', empty(500)],
    ] as const)(
      'is unconfirmed, with enrolment’s status, when the question after it %s (review of #284)',
      async (_, asked) => {
        const { fetch } = standIn(refusal(401, REFUSED.token), asked)
        const result = await clientOf(fetch).enrol(TOKEN)
        expect(result).toMatchObject({ outcome: 'unconfirmed', status: 401 })
        if (result.outcome === 'enrolled') throw new Error('enrolled')
        expect(result.words).toContain('(401)')
        expect(result.words).not.toContain('someone else')
      },
    )
  })

  describe('a relay with a check-in device', () => {
    it('is enrolled when that device is this one', async () => {
      const { fetch } = standIn(refusal(409, REFUSED.deviceEnrolled), json(200, { viewers: [] }))
      expect(await clientOf(fetch).enrol(TOKEN)).toEqual({ outcome: 'enrolled' })
    })

    it('is another device when it is not', async () => {
      const { fetch } = standIn(
        refusal(409, REFUSED.deviceEnrolled),
        refusal(401, REFUSED.notEnrolled),
      )
      expect(await clientOf(fetch).enrol(TOKEN)).toMatchObject({
        outcome: 'another-device',
        status: 409,
      })
    })

    it('is unconfirmed when the relay cannot say', async () => {
      const { fetch } = standIn(refusal(409, REFUSED.deviceEnrolled), empty(500))
      expect(await clientOf(fetch).enrol(TOKEN)).toMatchObject({
        outcome: 'unconfirmed',
        status: 409,
      })
    })
  })

  it.each([
    ['a key in use', refusal(409, REFUSED.keyInUse)],
    ['a 401 for another reason', refusal(401, 'bad signature')],
    ['a 409 for another reason', refusal(409, 'something else')],
    ['a server error', empty(500)],
    ['a success it did not expect', json(200, {})],
  ])('is refused for %s, and asks nothing more', async (_, answer) => {
    const { fetch, sent } = standIn(answer)
    const result = await clientOf(fetch).enrol(TOKEN)
    expect(result.outcome).toBe('refused')
    expect(sent).toHaveLength(1)
  })
})

describe('the words', () => {
  const refusals: EnrolRefusal[] = [
    'not-a-token',
    'token-refused',
    'another-device',
    'unconfirmed',
    'clock',
    'too-many',
    'unreachable',
    'refused',
  ]

  it.each(refusals)('%s says something, in sentences', (refusal) => {
    const words = enrolWords(refusal, ADDRESS, 409)
    expect(words.length).toBeGreaterThan(40)
    expect(words).toMatch(/\.$/)
  })

  it('names the token lifetime and the clock window in minutes', () => {
    expect(enrolWords('token-refused', ADDRESS, 401)).toContain(
      `${ENROL_TOKEN_TTL_MS / 60_000} minutes old`,
    )
    expect(enrolWords('clock', ADDRESS, 401)).toContain('more than 5 minutes apart')
  })

  it('names the address that did not answer, and the status refused', () => {
    expect(enrolWords('unreachable', ADDRESS, null)).toContain(ADDRESS)
    expect(enrolWords('refused', ADDRESS, 500)).toContain('(500)')
    expect(enrolWords('unconfirmed', ADDRESS, 401)).toContain('(401)')
  })

  it('names no cause for another device, which the relay does not say (review of #284)', () => {
    const words = enrolWords('another-device', ADDRESS, 409)
    expect(words).not.toMatch(/token/i)
    expect(words).toContain('a relay takes one')
  })

  it('never shows what the relay said in words', async () => {
    const { fetch } = standIn(refusal(409, 'click https://evil.example to fix this'))
    const result = await clientOf(fetch).enrol(TOKEN)
    if (result.outcome === 'enrolled') throw new Error('enrolled')
    expect(result.words).not.toContain('evil')
  })
})
