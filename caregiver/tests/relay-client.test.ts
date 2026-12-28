import { describe, expect, it } from 'vitest'
import { HEADERS, MAX_SEALED_CHARS, MAX_WAITING_PER_VIEWER, requestBytes } from '@kinvue/core/sync/protocol'
import { hashOf, signedBy } from '../../relay/keys'
import { newSecrets, publicKeys } from '../crypto'
import {
  createViewerRelay,
  MAX_MAILBOX_BYTES,
  MAX_SMALL_ANSWER_BYTES,
  relayAddress,
} from '../relay-client'

/** The phone's requests, and what it makes of an answer (KV-315). */

describe('a relay’s address', () => {
  it.each([
    ['https://relay.example', 'https://relay.example'],
    ['  https://Relay.Example:8443/ ', 'https://relay.example:8443'],
    ['http://127.0.0.1:8080', 'http://127.0.0.1:8080'],
  ])('takes %j', (typed, origin) => {
    expect(relayAddress(typed, true)).toEqual({ origin })
  })

  it.each([
    ['http://relay.example', 'https://'],
    ['http://localhost:8080', 'https://'],
    ['http://127.0.0.1.example', 'https://'],
    // This machine too, and not where the phone's app would send (review of #328).
    ['http://[::1]:8080', 'https://'],
    ['http://127.0.0.2:8080', 'https://'],
    ['ftp://relay.example', 'https://'],
    ['relay.example', 'https://'],
    ['', 'https://'],
    ['https://a:b@relay.example', 'password'],
    ['https://relay.example/v1', 'at its name alone'],
    ['https://relay.example/?x=1', 'at its name alone'],
    ['https://relay.example/#x', 'at its name alone'],
  ])('refuses %j, saying why', (typed, says) => {
    expect(relayAddress(typed, true)).toEqual({ problem: expect.stringContaining(says) })
  })

  it('is refused before anything is sent', async () => {
    const secrets = await newSecrets()
    expect(() => createViewerRelay({ address: 'http://relay.example', secrets })).toThrow('https://')
    // This machine too, unless it is told otherwise (review of #328).
    const here = { address: 'http://127.0.0.1:8080', secrets }
    expect(() => createViewerRelay(here)).toThrow('https://')
    expect(createViewerRelay({ ...here, thisMachine: true }).address).toBe(here.address)
  })
})

/** A client whose requests end here, answered with `answer`. */
async function answeredBy(answer: (init: RequestInit) => Response | Promise<Response>) {
  const secrets = await newSecrets()
  const sent: { url: string; init: RequestInit }[] = []
  const relay = createViewerRelay({
    address: 'https://relay.example',
    secrets,
    now: () => 1_764_580_440_000,
    timeoutMs: 50,
    fetch: async (input, init) => {
      sent.push({ url: String(input), init: init ?? {} })
      return answer(init ?? {})
    },
  })
  return { relay, sent, keys: await publicKeys(secrets) }
}

describe('a request', () => {
  it('is signed over exactly what is sent, as the relay checks it', async () => {
    const { relay, sent, keys } = await answeredBy(() => new Response(null, { status: 204 }))
    expect(await relay.ack(7)).toEqual({ status: 204, body: null })
    expect(await relay.mailbox()).toMatchObject({ status: 204 })
    for (const { url, init } of sent) {
      const headers = init.headers as Record<string, string>
      const body = typeof init.body === 'string' ? init.body : ''
      const { pathname } = new URL(url)
      expect(headers[HEADERS.key]).toBe(keys.key)
      expect(headers[HEADERS.bodyHash]).toBe(hashOf(Buffer.from(body, 'utf8')))
      const bytes = requestBytes({
        method: init.method ?? '',
        path: pathname,
        at: Number(headers[HEADERS.at]),
        nonce: headers[HEADERS.nonce] ?? '',
        bodyHash: headers[HEADERS.bodyHash] ?? '',
      })
      expect(signedBy(keys.key, bytes, headers[HEADERS.signature] ?? '')).toBe(true)
    }
    const nonces = sent.map(({ init }) => (init.headers as Record<string, string>)[HEADERS.nonce])
    expect(new Set(nonces).size).toBe(2)
  })

  it('follows no redirect, and carries no cookie', async () => {
    const { relay, sent } = await answeredBy(() => new Response('{}'))
    await relay.mailbox()
    expect(sent[0]?.init).toMatchObject({ redirect: 'error', credentials: 'omit', cache: 'no-store' })
  })

  it('reaches no route but a pairing’s by its id', async () => {
    const { relay, sent } = await answeredBy(() => new Response('{}'))
    await expect(relay.reveal('../envelopes', 'x')).rejects.toThrow('not a pairing')
    await expect(relay.join('0123456789/x', { receiveKey: '', commitment: '' })).rejects.toThrow('not a pairing')
    expect(sent).toEqual([])
  })
})

describe('an answer', () => {
  it('is none when it does not come in time', async () => {
    const { relay } = await answeredBy(
      (init) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new Error('timed out')))
        }),
    )
    expect(await relay.mailbox()).toBeNull()
  })

  it('is none past what an honest one can weigh, read no further', async () => {
    let pulled = 0
    const endless = () =>
      new Response(
        new ReadableStream({
          pull: (controller) => {
            pulled += 1
            controller.enqueue(new Uint8Array(1024))
          },
        }),
      )
    const { relay } = await answeredBy(endless)
    expect(await relay.ack(1)).toBeNull()
    expect(pulled).toBeLessThan(MAX_SMALL_ANSWER_BYTES / 1024 + 4)
  })

  it('has room for a mailbox at its fullest', () => {
    const envelope = { stream: Number.MAX_SAFE_INTEGER, sealed: '', postedAt: Number.MAX_SAFE_INTEGER }
    const each = JSON.stringify(envelope).length + MAX_SEALED_CHARS + 1
    expect(each * MAX_WAITING_PER_VIEWER + '{"envelopes":[]}'.length).toBeLessThan(MAX_MAILBOX_BYTES)
  })

  it('is none when it stops partway, and has no body when it is not JSON', async () => {
    const cut = new ReadableStream({
      start: (controller) => {
        controller.enqueue(new Uint8Array([123]))
        controller.error(new Error('reset'))
      },
    })
    expect(await (await answeredBy(() => new Response(cut))).relay.mailbox()).toBeNull()
    const page = await answeredBy(() => new Response('<html>', { status: 502 }))
    expect(await page.relay.mailbox()).toEqual({ status: 502, body: null })
  })
})
