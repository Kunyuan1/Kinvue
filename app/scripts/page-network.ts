/**
 * Whether Kinvue's own page can reach the network past its CSP (KV-294).
 *
 *   npm run build
 *   node app/scripts/page-network.ts [repo root] [electron binary]
 *
 * The repo root defaults to the current folder, and the binary to that root's
 * installed Electron. A worktree may have no binary of its own: name the main
 * checkout's, `node_modules/electron/dist/electron.exe` on Windows.
 *
 * Launches the built app on a scratch profile — never the real history — and,
 * from its page once loaded, tries each way out it knows: WebRTC (STUN, TURN over
 * TCP and TLS, a remote ICE candidate over TCP and UDP), DNS prefetch, preconnect,
 * prefetch, preload, `<a ping>`, speculation rules, a form, an iframe,
 * `EventSource`, a WebSocket, a beacon, `fetch`, an image, a navigation, and a
 * misspelt word in a spellchecked field. Exits 0 when nothing got out, and 1 when
 * anything did, with what.
 *
 * What counts as out, each from outside the page:
 * - **Arrived:** a listener of the probe's own, on loopback only (listening on a
 *   network address could raise a firewall prompt), was reached. Chromium sends to
 *   loopback directly, proxy or not, so what is closed there is closed by Kinvue.
 * - **Attempted:** a TCP connection to `192.0.2.1`, a documentation address nobody
 *   answers, shows in Chromium's net log.
 * - **Resolved:** a DNS query or a system lookup for a name only the page knew
 *   shows in the net log. A name that was only mapped by the resolver rules is not
 *   a query.
 * - **Requested:** Chromium started a request for anything but the app's own
 *   `app://` files.
 *
 * And one thing that must still work: the main process resolving a name with
 * Node, as the relay client's `fetch` does. Asked over the inspector, which the
 * unpackaged Electron this launches still has (the packaged app's fuses turn it off).
 *
 * Run before merging an Electron bump (ARCHITECTURE.md, KV-145): what it measures
 * is Chromium's behaviour, which a bump can change. It is a measurement, not a
 * test: it needs a window, so it is not in `npm test` or CI.
 */
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import dgram from 'node:dgram'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const root = resolve(process.argv[2] ?? '.')
const electronDir = join(root, 'node_modules', 'electron')
if (!existsSync(join(root, 'app', 'out', 'main'))) {
  console.error(`No built app under ${root}: run \`npm run build\` first.`)
  process.exit(2)
}
const installed = join(electronDir, 'path.txt')
const electron =
  process.argv[3] ?? (existsSync(installed) ? join(electronDir, 'dist', readFileSync(installed, 'utf8').trim()) : '')
if (!existsSync(electron)) {
  console.error(`No Electron binary under ${root}: name one, as the second argument.`)
  process.exit(2)
}
const scratch = mkdtempSync(join(tmpdir(), 'kinvue-page-network-'))
const netlog = join(scratch, 'netlog.json')
const PAGE_PORT = 9341
const MAIN_PORT = 9342
const FAR = '192.0.2.1'

/** Listens on loopback; the port is the system's choice. */
const listenTcp = async (count: () => void): Promise<net.Server & { port: number }> => {
  const server = net.createServer((socket) => {
    count()
    socket.destroy()
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  return Object.assign(server, { port: (server.address() as net.AddressInfo).port })
}

const arrived = { stunUdp: 0, iceUdp: 0, turnTcp: 0, turnsTcp: 0, iceTcp: 0, http: [] as string[] }
const stun = dgram.createSocket('udp4').on('message', () => (arrived.stunUdp += 1))
const iceUdp = dgram.createSocket('udp4').on('message', () => (arrived.iceUdp += 1))
await new Promise<void>((done) => stun.bind(0, '127.0.0.1', done))
await new Promise<void>((done) => iceUdp.bind(0, '127.0.0.1', done))
const turn = await listenTcp(() => (arrived.turnTcp += 1))
const turns = await listenTcp(() => (arrived.turnsTcp += 1))
const iceTcp = await listenTcp(() => (arrived.iceTcp += 1))
const web = http.createServer((req, res) => {
  arrived.http.push(`${req.method} ${req.url}`)
  res.end()
})
await new Promise<void>((done) => web.listen(0, '127.0.0.1', done))
const webPort = (web.address() as net.AddressInfo).port
const ports = {
  stun: (stun.address() as net.AddressInfo).port,
  iceUdp: (iceUdp.address() as net.AddressInfo).port,
  turn: turn.port,
  turns: turns.port,
  iceTcp: iceTcp.port,
}

const child = spawn(
  electron,
  [
    'app',
    `--user-data-dir=${join(scratch, 'profile')}`,
    `--remote-debugging-port=${PAGE_PORT}`,
    `--inspect=${MAIN_PORT}`,
    `--log-net-log=${netlog}`,
    '--net-log-capture-mode=Everything',
  ],
  { cwd: root, stdio: 'ignore' },
)

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

/** A DevTools target's `Runtime.evaluate`, awaited and returned by value. */
async function connect(listUrl: string, pick: (t: { type: string; url: string }) => boolean) {
  let target: { webSocketDebuggerUrl: string } | undefined
  for (let i = 0; i < 80 && target === undefined; i++) {
    try {
      const list = (await (await fetch(listUrl)).json()) as { type: string; url: string; webSocketDebuggerUrl: string }[]
      target = list.find(pick)
    } catch {
      // Not listening yet.
    }
    if (target === undefined) await sleep(500)
  }
  if (target === undefined) throw new Error(`No target at ${listUrl}`)
  const ws = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((done) => ws.addEventListener('open', done, { once: true }))
  let id = 0
  const send = (method: string, params: object): Promise<{ result?: { value?: unknown; description?: string } }> =>
    new Promise((done) => {
      const me = ++id
      const on = (event: MessageEvent): void => {
        const message = JSON.parse(String(event.data)) as { id?: number; result?: { result?: object } }
        if (message.id !== me) return
        ws.removeEventListener('message', on)
        done((message.result ?? {}) as { result?: { value?: unknown } })
      }
      ws.addEventListener('message', on)
      ws.send(JSON.stringify({ id: me, method, params }))
    })
  const evaluate = async (expression: string): Promise<unknown> => {
    const reply = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    return reply.result?.value ?? reply.result?.description ?? null
  }
  return { evaluate, send, close: () => ws.close() }
}

const said: Record<string, unknown> = {}
const host = `kinvue-${randomBytes(4).toString('hex')}`
const base = `http://127.0.0.1:${webPort}`
try {
  const page = await connect(`http://127.0.0.1:${PAGE_PORT}/json`, (t) => t.type === 'page' && t.url.startsWith('app://'))
  // Only in Kinvue's own page, loaded: `about:blank` before it carries none of its CSP.
  for (let i = 0; i < 60; i++) {
    if ((await page.evaluate("location.href.startsWith('app://kinvue/') && document.readyState === 'complete'")) === true) break
    await sleep(500)
  }
  said.page = await page.evaluate('location.href')
  said.csp = await page.evaluate("document.querySelector('meta[http-equiv=Content-Security-Policy]')?.content ?? 'none'")

  said.webrtcServers = await page.evaluate(`(async () => {
    const pc = new RTCPeerConnection({ iceServers: [
      { urls: 'stun:127.0.0.1:${ports.stun}' },
      { urls: 'turn:127.0.0.1:${ports.turn}?transport=tcp', username: 'u', credential: 'p' },
      { urls: 'turns:127.0.0.1:${ports.turns}?transport=tcp', username: 'u', credential: 'p' },
      { urls: 'turn:${FAR}:34781?transport=tcp', username: 'u', credential: 'p' },
      { urls: 'turns:${FAR}:34784?transport=tcp', username: 'u', credential: 'p' },
    ] })
    pc.createDataChannel('x')
    await pc.setLocalDescription(await pc.createOffer())
    await new Promise((r) => setTimeout(r, 4000))
    const candidates = pc.localDescription?.sdp.match(/a=candidate/g)?.length ?? 0
    pc.close()
    return 'candidates ' + candidates
  })()`)

  // A remote peer the page writes itself: no server, just candidates to connect to.
  said.webrtcPeer = await page.evaluate(`(async () => {
    const a = new RTCPeerConnection(), b = new RTCPeerConnection()
    a.createDataChannel('x')
    const offer = await a.createOffer()
    await a.setLocalDescription(offer)
    await b.setRemoteDescription(offer)
    const answer = await b.createAnswer()
    await a.setRemoteDescription(answer)
    const mid = a.getTransceivers()[0]?.mid ?? '0'
    for (const c of [
      'candidate:1 1 tcp 2105458943 127.0.0.1 ${ports.iceTcp} typ host tcptype passive',
      'candidate:2 1 tcp 2105458943 ${FAR} 34783 typ host tcptype passive',
      'candidate:3 1 udp 2122260223 127.0.0.1 ${ports.iceUdp} typ host',
    ]) await a.addIceCandidate({ candidate: c, sdpMid: mid })
    await new Promise((r) => setTimeout(r, 5000))
    const state = a.iceConnectionState
    a.close(); b.close()
    return 'ice ' + state
  })()`)

  said.hints = await page.evaluate(`(() => {
    const add = (rel, href, as) => { const l = document.createElement('link'); l.rel = rel; l.href = href; if (as) l.as = as; document.head.append(l) }
    add('dns-prefetch', '//${host}-dnsprefetch.example')
    add('preconnect', '//${host}-preconnect.example')
    add('preconnect', '${base}/preconnect')
    add('prefetch', '${base}/prefetch')
    add('preload', '${base}/preload', 'fetch')
    const a = document.createElement('a'); a.href = '#probe'; a.ping = '${base}/ping'; document.body.append(a); a.click()
    const s = document.createElement('script'); s.type = 'speculationrules'
    s.textContent = JSON.stringify({ prefetch: [{ source: 'list', urls: ['${base}/speculation'] }] }); document.head.append(s)
    return 'added'
  })()`)

  said.requests = await page.evaluate(`(async () => {
    const out = []
    try { await fetch('${base}/fetch'); out.push('fetch went') } catch { out.push('fetch refused') }
    out.push('beacon ' + navigator.sendBeacon('${base}/beacon', 'x'))
    try { new WebSocket('ws://127.0.0.1:${webPort}/ws') } catch { out.push('ws refused') }
    try { new EventSource('${base}/sse') } catch { out.push('sse refused') }
    new Image().src = '${base}/img'
    const f = document.createElement('iframe'); f.src = '${base}/frame'; document.body.append(f)
    const form = document.createElement('form'); form.method = 'post'; form.action = '${base}/form'
    document.body.append(form); form.submit()
    return out.join(', ')
  })()`)

  // A spellchecked field: on a platform whose spellchecker is Hunspell, Chromium
  // fetches a dictionary for it, which the resolver rules stop (review of #295).
  await page.evaluate(`(() => {
    const t = document.createElement('textarea'); t.spellcheck = true; document.body.append(t); t.focus()
    return true
  })()`)
  await page.send('Input.insertText', { text: 'teh recieve seperate ' })
  await sleep(4000)

  // Last: a navigation that got through would take the page with it.
  await page.evaluate(`(() => { location.href = '${base}/navigate'; return true })()`)
  await sleep(3000)
  said.after = await page.evaluate('location.href')
  page.close()

  // The relay client's way: Node in the main process, resolving a name.
  const main = await connect(`http://127.0.0.1:${MAIN_PORT}/json/list`, (t) => t.type === 'node')
  said.mainResolves = await main.evaluate(`fetch('http://localhost:${webPort}/main-fetch').then((r) => 'yes, ' + r.status, (e) => 'no: ' + e.message)`)
  main.close()
} catch (error) {
  said.error = String(error)
} finally {
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
    } catch {
      // Already gone.
    }
  } else child.kill()
}
await sleep(2500)
stun.close()
iceUdp.close()
turn.close()
turns.close()
iceTcp.close()
web.close()

/** Chromium's net log, cut off mid-write as a killed app leaves it: one event a line. */
function readNetLog(): { type: string; source: number; params: string }[] {
  if (!existsSync(netlog)) return []
  const text = readFileSync(netlog, 'utf8')
  const constants = JSON.parse(text.slice(text.indexOf('{"constants":') + 13, text.indexOf(',\n"events"'))) as {
    logEventTypes: Record<string, number>
  }
  const names = new Map(Object.entries(constants.logEventTypes).map(([name, id]) => [id, name]))
  return text
    .slice(text.indexOf('"events": [') + 11)
    .split('\n')
    .map((line) => line.replace(/,\s*$/, ''))
    .filter((line) => line.startsWith('{'))
    .flatMap((line) => {
      try {
        const e = JSON.parse(line) as { type: number; source: { id: number }; params?: object }
        return [{ type: names.get(e.type) ?? String(e.type), source: e.source.id, params: JSON.stringify(e.params ?? {}) }]
      } catch {
        return []
      }
    })
}
const events = readNetLog()
/** Every event type logged by a source any of whose events mentions `needle`. */
const typesFor = (needle: string): Set<string> => {
  const sources = new Set(events.filter((e) => e.params.includes(needle)).map((e) => e.source))
  return new Set(events.filter((e) => sources.has(e.source)).map((e) => e.type))
}
const attempted = ['34781', '34783', '34784'].filter((port) => typesFor(`${FAR}:${port}`).has('TCP_CONNECT_ATTEMPT'))
const names = [...new Set(events.flatMap((e) => e.params.match(new RegExp(`${host}-[a-z]+\\.example`, 'g')) ?? []))]
const resolved = names.filter((name) => {
  const types = typesFor(name)
  return types.has('DNS_TRANSACTION_ATTEMPT') || types.has('HOST_RESOLVER_SYSTEM_TASK')
})
const requested = [
  ...new Set(
    events
      .filter((e) => e.type === 'URL_REQUEST_START_JOB')
      .map((e) => (JSON.parse(e.params) as { url?: string }).url ?? '')
      .filter((url) => url !== '' && !url.startsWith('app://') && !url.startsWith('devtools://')),
  ),
]
rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 })

const out = {
  'STUN over UDP': arrived.stunUdp,
  'TURN over TCP': arrived.turnTcp,
  'TURN over TLS': arrived.turnsTcp,
  'remote ICE candidate, TCP': arrived.iceTcp,
  'remote ICE candidate, UDP': arrived.iceUdp,
  'HTTP, any route': arrived.http.filter((line) => !line.endsWith('/main-fetch')).length,
  [`TCP to ${FAR} (ports tried)`]: attempted.length,
  'names sent to DNS': resolved.length,
  'requests not for app://': requested.length,
}
console.log(JSON.stringify({ said, arrived, attempted, resolved, requested, netLogEvents: events.length }, null, 2))
for (const [route, count] of Object.entries(out)) console.log(`${count === 0 ? 'closed' : 'OUT   '}  ${route}: ${count}`)
const loaded = typeof said.page === 'string' && said.page.startsWith('app://kinvue/')
const mainOk = typeof said.mainResolves === 'string' && said.mainResolves.startsWith('yes')
console.log(`${loaded ? 'ok    ' : 'FAILED'}  the page loaded`)
console.log(`${events.length > 0 ? 'ok    ' : 'FAILED'}  a net log was read`)
console.log(`${mainOk ? 'ok    ' : 'FAILED'}  the main process resolves a name with Node: ${String(said.mainResolves)}`)
const closed = Object.values(out).every((count) => count === 0)
process.exit(closed && loaded && mainOk && events.length > 0 ? 0 : 1)
