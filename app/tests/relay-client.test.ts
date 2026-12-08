import { createHash, randomBytes } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import sodium from 'libsodium-wrappers'
import {
  ENROL_TOKEN_TTL_MS,
  HEADERS,
  REFUSED,
  requestBytes,
  ROUTES,
} from '@kinvue/core/sync/protocol'
import { type DeviceSecrets, publicKeys } from '../main/envelope-seal'
import {
  addressProblem,
  createRelayClient,
  type EnrolRefusal,
  enrolWords,
  MAX_ANSWER_BYTES,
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

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const empty = (status: number): Response => new Response(null, { status })
const refusal = (status: number, error: string): Response => json(status, { error })

const headersOf = (s: Sent): Record<string, string> => s.init.headers as Record<string, string>

beforeAll(async () => {
  await sodium.ready
})

describe('the relay address', () => {
  it.each([
    'https://relay.example',
    'https://relay.example/',
    'https://relay.example:8443',
    '  https://relay.example  ',
    'http://127.0.0.1:8787',
    'http://127.5.6.7:8787',
    'http://localhost:8787',
    'http://[::1]:8787',
  ])('takes %s', (address) => {
    expect(addressProblem(address)).toBeNull()
  })

  it.each([
    ['http://relay.example', 'https://'],
    ['http://192.168.1.10:8787', 'https://'],
    ['http://[::2]:8787', 'https://'],
    ['http://localhost.relay.example', 'https://'],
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
      createRelayClient({ address: 'http://relay.example', secrets: secrets(), fetch }),
    ).toThrow('https://')
    expect(sent).toHaveLength(0)
  })

  it('is kept as its origin', () => {
    const client = createRelayClient({ address: ' https://relay.example/ ', secrets: secrets() })
    expect(client.address).toBe('https://relay.example')
  })
})

describe('a request', () => {
  it('is signed by the device, over the method, path, time, nonce and body', async () => {
    const keys = secrets()
    const { fetch, sent } = standIn(empty(204))
    const client = createRelayClient({ address: ADDRESS, secrets: keys, fetch, now: () => 1234 })
    await client.request('POST', '/v1/pairings/ABCDEFGHJK/device?x=1', { value: 'v' })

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
    const signed = requestBytes({
      method: 'POST',
      path: '/v1/pairings/ABCDEFGHJK/device?x=1',
      at: 1234,
      nonce: h[HEADERS.nonce] ?? '',
      bodyHash,
    })
    const verified = sodium.crypto_sign_verify_detached(
      Buffer.from(h[HEADERS.signature] ?? '', 'base64url'),
      Buffer.from(signed, 'utf8'),
      Buffer.from(key, 'base64url'),
    )
    expect(verified).toBe(true)
  })

  it('without a body signs the empty body, and says no content type', async () => {
    const { fetch, sent } = standIn(json(200, { viewers: [] }))
    const client = createRelayClient({ address: ADDRESS, secrets: secrets(), fetch })
    await client.request('GET', ROUTES.deliveries)
    const [s] = sent
    if (s === undefined) throw new Error('nothing sent')
    expect(s.init.body).toBeUndefined()
    const h = headersOf(s)
    expect(h[HEADERS.bodyHash]).toBe(createHash('sha256').update('').digest('hex'))
    expect(h['content-type']).toBeUndefined()
  })

  it('carries a fresh nonce each time', async () => {
    const { fetch, sent } = standIn(empty(204), empty(204))
    const client = createRelayClient({ address: ADDRESS, secrets: secrets(), fetch })
    await client.request('GET', ROUTES.deliveries)
    await client.request('GET', ROUTES.deliveries)
    const [a, b] = sent.map((s) => headersOf(s)[HEADERS.nonce])
    expect(a).toMatch(/^[A-Za-z0-9_-]{22}$/)
    expect(a).not.toBe(b)
  })

  it('follows no redirect, and waits a limited time', async () => {
    const { fetch, sent } = standIn(empty(204))
    const client = createRelayClient({ address: ADDRESS, secrets: secrets(), fetch })
    await client.request('GET', ROUTES.deliveries)
    expect(sent[0]?.init.redirect).toBe('error')
    expect(sent[0]?.init.signal).toBeInstanceOf(AbortSignal)
  })

  it('refuses a path that does not start with /', async () => {
    const { fetch, sent } = standIn()
    const client = createRelayClient({ address: ADDRESS, secrets: secrets(), fetch })
    await expect(client.request('GET', 'v1/deliveries')).rejects.toThrow('starts with /')
    expect(sent).toHaveLength(0)
  })

  it('reads the answer as its status and JSON body', async () => {
    const { fetch } = standIn(json(201, { pairing: 'ABCDEFGHJK', expiresAt: 5 }))
    const client = createRelayClient({ address: ADDRESS, secrets: secrets(), fetch })
    expect(await client.request('POST', ROUTES.pairings)).toEqual({
      status: 201,
      body: { pairing: 'ABCDEFGHJK', expiresAt: 5 },
    })
  })

  it('reads an empty answer, or one that is not JSON, as no body', async () => {
    const { fetch } = standIn(empty(204), new Response('<html>', { status: 502 }))
    const client = createRelayClient({ address: ADDRESS, secrets: secrets(), fetch })
    expect(await client.request('GET', ROUTES.deliveries)).toEqual({ status: 204, body: null })
    expect(await client.request('GET', ROUTES.deliveries)).toEqual({ status: 502, body: null })
  })

  it('is no answer when nothing came back', async () => {
    const { fetch } = standIn(new TypeError('fetch failed'))
    const client = createRelayClient({ address: ADDRESS, secrets: secrets(), fetch })
    expect(await client.request('GET', ROUTES.deliveries)).toBeNull()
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
    const client = createRelayClient({ address: ADDRESS, secrets: secrets(), fetch })
    expect(await client.request('GET', ROUTES.deliveries)).toBeNull()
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
    const client = createRelayClient({ address: ADDRESS, secrets: secrets(), fetch })
    expect(await client.request('GET', ROUTES.deliveries)).toBeNull()
    expect(sentBytes).toBeLessThan(MAX_ANSWER_BYTES + 3 * 64 * 1024)
  })

  it('reads an answer of exactly the limit', async () => {
    const text = JSON.stringify('x'.repeat(MAX_ANSWER_BYTES - 2))
    const { fetch } = standIn(new Response(text, { status: 200 }))
    const client = createRelayClient({ address: ADDRESS, secrets: secrets(), fetch })
    const answer = await client.request('GET', ROUTES.deliveries)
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
    const client = createRelayClient({ address: ADDRESS, secrets: secrets(), fetch })
    expect(await client.request('GET', ROUTES.deliveries)).toBeNull()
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
    const client = createRelayClient({ address: ADDRESS, secrets: secrets(), fetch })
    expect(await client.enrolled()).toBe(known)
    expect(sent[0]?.url).toBe(ADDRESS + ROUTES.deliveries)
    expect(sent[0]?.init.method).toBe('GET')
  })
})

describe('enrolment', () => {
  it('sends the token and the receiving key, signed', async () => {
    const keys = secrets()
    const { fetch, sent } = standIn(empty(204))
    const client = createRelayClient({ address: ADDRESS, secrets: keys, fetch })
    expect(await client.enrol(`  ${TOKEN}\n`)).toEqual({ outcome: 'enrolled' })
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
      const client = createRelayClient({ address: ADDRESS, secrets: secrets(), fetch })
      const result = await client.enrol(typed)
      expect(result.outcome).toBe('not-a-token')
      expect(sent).toHaveLength(0)
    },
  )

  it('says a drifted clock is a clock', async () => {
    const { fetch, sent } = standIn(refusal(401, REFUSED.clock))
    const client = createRelayClient({ address: ADDRESS, secrets: secrets(), fetch })
    expect(await client.enrol(TOKEN)).toMatchObject({ outcome: 'clock', status: 401 })
    expect(sent).toHaveLength(1)
  })

  it('says too many attempts are too many', async () => {
    const { fetch } = standIn(refusal(429, 'too many attempts'))
    const client = createRelayClient({ address: ADDRESS, secrets: secrets(), fetch })
    expect(await client.enrol(TOKEN)).toMatchObject({ outcome: 'too-many', status: 429 })
  })

  it('says no answer is no answer', async () => {
    const { fetch } = standIn(new TypeError('fetch failed'))
    const client = createRelayClient({ address: ADDRESS, secrets: secrets(), fetch })
    expect(await client.enrol(TOKEN)).toMatchObject({ outcome: 'unreachable', status: null })
  })

  describe('a refused token', () => {
    it('is enrolled after all when the relay knows this device: an answer was lost', async () => {
      const { fetch, sent } = standIn(refusal(401, REFUSED.token), json(200, { viewers: [] }))
      const client = createRelayClient({ address: ADDRESS, secrets: secrets(), fetch })
      expect(await client.enrol(TOKEN)).toEqual({ outcome: 'enrolled' })
      expect(sent[1]?.url).toBe(ADDRESS + ROUTES.deliveries)
    })

    it('is T17: possibly someone else, when the relay does not know this device', async () => {
      const { fetch } = standIn(refusal(401, REFUSED.token), refusal(401, REFUSED.notEnrolled))
      const client = createRelayClient({ address: ADDRESS, secrets: secrets(), fetch })
      const result = await client.enrol(TOKEN)
      expect(result).toMatchObject({ outcome: 'token-refused', status: 401 })
      if (result.outcome === 'enrolled') throw new Error('enrolled')
      expect(result.words).toContain('someone else may have used it first')
      expect(result.words).toContain('a check-in device is enrolled')
      expect(result.words).toContain('removing its data file')
      expect(result.words).not.toMatch(/connect/i)
    })

    it('is unreachable when the question after it has no answer', async () => {
      const { fetch } = standIn(refusal(401, REFUSED.token), new TypeError('fetch failed'))
      const client = createRelayClient({ address: ADDRESS, secrets: secrets(), fetch })
      expect(await client.enrol(TOKEN)).toMatchObject({ outcome: 'unreachable' })
    })

    it('is refused, with that answer, when the question after it is answered otherwise', async () => {
      const { fetch } = standIn(refusal(401, REFUSED.token), empty(500))
      const client = createRelayClient({ address: ADDRESS, secrets: secrets(), fetch })
      expect(await client.enrol(TOKEN)).toMatchObject({ outcome: 'refused', status: 500 })
    })
  })

  describe('a relay with a check-in device', () => {
    it('is enrolled when that device is this one', async () => {
      const { fetch } = standIn(refusal(409, REFUSED.deviceEnrolled), json(200, { viewers: [] }))
      const client = createRelayClient({ address: ADDRESS, secrets: secrets(), fetch })
      expect(await client.enrol(TOKEN)).toEqual({ outcome: 'enrolled' })
    })

    it('is another device when it is not', async () => {
      const { fetch } = standIn(
        refusal(409, REFUSED.deviceEnrolled),
        refusal(401, REFUSED.notEnrolled),
      )
      const client = createRelayClient({ address: ADDRESS, secrets: secrets(), fetch })
      expect(await client.enrol(TOKEN)).toMatchObject({ outcome: 'another-device', status: 409 })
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
    const client = createRelayClient({ address: ADDRESS, secrets: secrets(), fetch })
    const result = await client.enrol(TOKEN)
    expect(result.outcome).toBe('refused')
    expect(sent).toHaveLength(1)
  })
})

describe('the words', () => {
  const refusals: EnrolRefusal[] = [
    'not-a-token',
    'token-refused',
    'another-device',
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
  })

  it('never shows what the relay said in words', async () => {
    const { fetch } = standIn(refusal(409, 'click https://evil.example to fix this'))
    const client = createRelayClient({ address: ADDRESS, secrets: secrets(), fetch })
    const result = await client.enrol(TOKEN)
    if (result.outcome === 'enrolled') throw new Error('enrolled')
    expect(result.words).not.toContain('evil')
  })
})
