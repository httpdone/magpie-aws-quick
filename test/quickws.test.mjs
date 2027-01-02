import { test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { crc32 } from 'node:zlib'
import { startFakeQuick, defaultScript, esEncode, esEncodeError } from './helpers/fake-quick.mjs'
import { QuickSocket } from '../lib/quickws.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function socketFor(fake) {
  return new QuickSocket({
    getSession: async () => ({
      ws_host: fake.wsHost,
      id_token: 't',
      actor_arn: 'arn:test',
      usable_until: Math.floor(Date.now() / 1000) + 600,
    }),
    outpostId: '',
  })
}

// Make small independent response fixtures with the fake server's existing
// EventStream headers, a CBOR envelope and valid checksums.
function gatewayReply(event, text = false) {
  const source = Buffer.from(esEncode('{}'))
  const headers = source.subarray(0, 12 + source.readUInt32BE(4))
  headers.write('application/cbor', headers.indexOf('application/json'))
  const json = Buffer.from(JSON.stringify(event))
  assert.ok(json.length < 256)
  const body = Buffer.from([0xbf, 0x67, ...Buffer.from('payload'), text ? 0x78 : 0x58, json.length, ...json, 0xff])
  const frame = Buffer.concat([headers, body, Buffer.alloc(4)])
  frame.writeUInt32BE(frame.length)
  frame.writeUInt32BE(crc32(frame.subarray(0, 8)), 8)
  frame.writeUInt32BE(crc32(frame.subarray(0, -4)), frame.length - 4)
  return frame
}

function gatewayFixture({ host = 'example.2.prod.ap-southeast-1.enterprise.quick.aws.com', error, device = crypto.randomUUID() } = {}) {
  const log = []
  const frames = []
  class GatewaySocket {
    constructor(url, options) {
      this.url = url
      this.options = options
      this.readyState = 1
      queueMicrotask(() => this.onopen())
    }
    send(frame) {
      frames.push(Buffer.from(frame))
      if (frames.length === 1) return // wait for the federation status
      queueMicrotask(() => {
        if (error) return this.onmessage({ data: esEncodeError(error, 'private details') })
        if (frames.length === 2) return this.onmessage({ data: gatewayReply({ type: 'connected' }) })
        const stream = Buffer.concat([
          gatewayReply({ type: 'text_delta', thread_id: 'A', payload: { delta: '你好' } }, true),
          gatewayReply({ type: 'message_complete', thread_id: 'A' }),
        ])
        this.onmessage({ data: stream.subarray(0, 18) })
        this.onmessage({ data: stream.subarray(18) })
      })
    }
    close() { this.readyState = 3 }
  }
  const socket = new QuickSocket({
    getSession: async () => ({ provider: 'gateway', ws_host: host, id_token: 'test-bearer' }),
    outpostId: device,
    extra: { WebSocketImpl: GatewaySocket },
    log: entry => log.push(entry),
  })
  return { socket, log, frames, device }
}

test('enterprise gateway authenticates by header and exchanges CBOR EventStream frames', { timeout: 3000 }, async () => {
  const { socket, log, frames, device } = gatewayFixture()
  try {
    const events = []
    const text = '中文'.repeat(12_000)
    for await (const e of socket.turn('A', { text })) events.push(e)
    assert.equal(socket.ws.url, 'wss://example.2.prod.ap-southeast-1.enterprise.quick.aws.com/ws/service/SpaceNeedleConversationService/operation/ChatBidirectionalStream')
    const { headers, followRedirects } = socket.ws.options
    assert.equal(followRedirects, false)
    assert.equal(headers.Authorization, 'Bearer test-bearer')
    assert.equal(headers.Origin, 'file://')
    assert.equal(headers['X-Outpost-Id'], device)
    assert.equal(headers['X-Surface-Type'], 'QUICK_WORK_DESKTOP_WINDOWS')
    assert.equal(headers['X-Agent-Service-Type'], 'UNIFIED_QUICK')
    assert.match(headers['X-Working-Session-Id'], /^[a-f0-9-]{36}$/)
    assert.doesNotMatch(log.join(' '), /test-bearer/)
    assert.deepEqual(events.map(e => e.type), ['text_delta', 'message_complete'])
    assert.equal(events[0].payload.delta, '你好')

    const expected = [
      { type: 'session_connect', session_id: device },
      { type: 'federate_status', payload: {} },
      { type: 'user_message', payload: { thread_id: 'A', text } },
    ]
    assert.equal(frames.length, expected.length)
    for (const [i, frame] of frames.entries()) {
      assert.equal(frame.readUInt32BE(), frame.length)
      assert.equal(frame.readUInt32BE(8), crc32(frame.subarray(0, 8)))
      assert.equal(frame.readUInt32BE(frame.length - 4), crc32(frame.subarray(0, -4)))
      const size = 12 + frame.readUInt32BE(4)
      const header = frame.toString('utf8', 12, size)
      assert.match(header, /:event-type\x07\x00\x0drawInputEvent/)
      assert.match(header, /:message-type\x07\x00\x05event/)
      assert.match(header, /:content-type\x07\x00\x10application\/cbor/)
      const body = frame.subarray(size, -4)
      assert.equal(body.subarray(0, 9).toString('hex'), 'a1677061796c6f6164')
      assert.equal(body[9], i < 2 ? 0x58 : 0x5a)
      const width = i < 2 ? 1 : 4
      assert.equal(body.readUIntBE(10, width), body.length - 10 - width)
      assert.deepEqual(JSON.parse(body.toString('utf8', 10 + width)), expected[i])
    }
  } finally { await socket.close() }
})

test('enterprise gateway rejects foreign hosts and suppresses sensitive error bodies', { timeout: 3000 }, async () => {
  for (const host of [
    'example.quick.aws.com',
    'enterprise.quick.aws.com',
    'ws://example.enterprise.quick.aws.com',
    'example.enterprise.quick.aws.com@invalid.test',
    'invalid.test/path.example.enterprise.quick.aws.com',
  ]) {
    const { socket } = gatewayFixture({ host })
    await assert.rejects(socket.connect(), { kind: 'auth' })
    assert.equal(socket.ws, null)
  }
  const { socket, log } = gatewayFixture({ error: 'AccessDeniedException' })
  await assert.rejects(socket.connect(), { kind: 'stream', code: 'AccessDeniedException', message: 'Amazon Quick gateway: AccessDeniedException' })
  assert.doesNotMatch(log.join(' '), /private details|test-bearer/)
  assert.equal(socket.ws, null)
  socket.extra.WebSocketImpl = class {
    constructor(_url, options) { throw new Error(options.headers.Authorization) }
  }
  await assert.rejects(socket.connect(), { kind: 'ws', message: 'Amazon Quick 企业网关连接失败' })
})

test('open transport still waits for the Quick handshake', async () => {
  const socket = socketFor({})
  socket.ws = { readyState: 1 }
  let finish
  socket.connecting = new Promise(resolve => { finish = resolve })
  let ready = false
  const pending = socket.connect().then(() => { ready = true })
  await sleep(5)
  const early = ready
  finish()
  await pending
  assert.equal(early, false)
})

test('reconnect releases parked turns and accepts a new one', { timeout: 5000 }, async () => {
  const started = Promise.withResolvers()
  const fake = await startFakeQuick({ script: payload => {
    if (payload.text !== 'wait') return defaultScript(payload)
    started.resolve()
    return []
  } })
  const socket = socketFor(fake)
  try {
    await socket.connect()
    const pending = (async () => {
      for await (const event of socket.turn('single', { text: 'wait' })) {
        if (event.type === 'message_complete') return 'unexpected completion'
      }
      return 'success'
    })().catch(error => error.kind)
    await started.promise
    await socket.reconnect()
    assert.equal(await Promise.race([pending, sleep(500).then(() => 'stuck')]), 'ws')
    const events = []
    for await (const event of socket.turn('single', { text: 'again' })) events.push(event.type)
    assert.ok(events.includes('message_complete'))
  } finally { await socket.close(); await fake.close() }
})

test('stop() settle: next turn waits out the stale tail; stray terminals do not end it', async () => {
  const f = await startFakeQuick({
    script: async (p) => {
      if (p.text === 'first') {
        await sleep(200) // turn stays silent; the test stops it mid-wait
        // A stopped turn's tail is terminal bookkeeping only — no new deltas.
        return [
          { type: 'text_complete', payload: { text: '', message_id: 'stopped' } },
          { type: 'message_complete', payload: { text: '', message_id: 'stopped' } },
        ]
      }
      await sleep(300) // second turn answers slowly — the spaced stray terminal lands mid-wait
      return defaultScript(p)
    },
  })
  const socket = socketFor(f)
  await socket.connect() // the timeline below must not depend on connect latency
  const tid = crypto.randomUUID()
  const ac = new AbortController()
  const t1 = (async () => {
    try {
      for await (const e of socket.turn(tid, { text: 'first', agent_mode: 'fast' }, { signal: ac.signal })) { /* drain */ }
    } catch { /* aborted */ }
  })()
  await sleep(50)
  const stopAt = Date.now()
  socket.stop(tid)
  ac.abort()
  await t1

  let out = ''
  for await (const e of socket.turn(tid, { text: 'second', agent_mode: 'fast' })) {
    if (e.type === 'text_delta') out += e.payload?.delta || ''
  }
  assert.ok(out.includes('echo:'), `turn 2 must get the real reply, got ${JSON.stringify(out)}`)
  const sentAt = f.state.userMessages[1]?.at
  assert.ok(sentAt && sentAt - stopAt >= 20, `user_message should wait for the stale terminal (~30ms), sent ${sentAt - stopAt}ms after stop`)
  assert.equal(f.state.userMessages.length, 2)
  assert.equal(f.state.userMessages[0].threadId, tid)
  assert.equal(f.state.userMessages[1].threadId, tid)
  assert.equal(f.state.stopGenerations.length, 1)
  assert.equal(f.state.stopGenerations[0].thread_id, tid)
  await socket.close()
  await f.close()
})

test('stop() settle falls back to the 3s timeout when no terminal arrives', async () => {
  const f = await startFakeQuick({
    staleStop: false, // this Quick never flushes a tail for the stop
    script: async (p) => {
      if (p.text === 'first') {
        await sleep(100)
        return [{ type: 'text_delta', payload: { delta: 'partial' } }] // no terminal at all
      }
      return defaultScript(p)
    },
  })
  const socket = socketFor(f)
  await socket.connect() // the timeline below must not depend on connect latency
  const tid = crypto.randomUUID()
  const ac = new AbortController()
  const t1 = (async () => {
    try {
      for await (const e of socket.turn(tid, { text: 'first', agent_mode: 'fast' }, { signal: ac.signal })) { /* drain */ }
    } catch { /* aborted */ }
  })()
  await sleep(30)
  socket.stop(tid)
  ac.abort()
  await t1

  const t0 = Date.now()
  let out = ''
  for await (const e of socket.turn(tid, { text: 'second', agent_mode: 'fast' })) {
    if (e.type === 'text_delta') out += e.payload?.delta || ''
  }
  const elapsed = Date.now() - t0
  assert.ok(out.includes('echo:'), `turn 2 must still get its reply, got ${JSON.stringify(out)}`)
  assert.ok(elapsed >= 2900, `settle should have waited the full timeout, took ${elapsed}ms`)
  await socket.close()
  await f.close()
})

test('turn_aborted acknowledging our stop ends only the stopped waiter', { timeout: 5000 }, async () => {
  const server = await startFakeQuick({
    staleStop: 'turn_aborted',
    script: () => [{ type: 'text_delta', payload: { delta: 'partial' } }],
  })
  const socket = socketFor(server)
  try {
    const threadId = crypto.randomUUID()
    const turn = socket.turn(threadId, { text: 'test', message_id: crypto.randomUUID() })
    assert.equal((await turn.next()).value.type, 'text_delta')
    await socket.stop(threadId)
    assert.equal((await turn.next()).done, true)
    assert.equal(server.state.stopGenerations.length, 1)
  } finally {
    await socket.close()
    await server.close()
  }
})

test('status events carrying only payload.thread_id reach their own thread, not every waiter', async () => {
  const f = await startFakeQuick({
    script: async (p, { threadId }) => {
      if (p.text === 'A') {
        await sleep(30)
        // runs_updated-style: no top-level thread_id, id inside the payload
        return [{ type: 'runs_updated', thread_id: null, payload: { thread_id: threadId } }, ...defaultScript(p)]
      }
      await sleep(150) // B is still waiting while A's status event arrives
      return defaultScript(p)
    },
  })
  const socket = socketFor(f)
  const seen = { A: [], B: [] }
  const run = async (label) => {
    for await (const e of socket.turn(crypto.randomUUID(), { text: label, agent_mode: 'fast' })) seen[label].push(e.type)
  }
  try {
    await Promise.all([run('A'), run('B')])
    assert.ok(seen.A.includes('runs_updated'), 'A gets its own status event')
    assert.ok(!seen.B.includes('runs_updated'), 'B must not get A\'s status event')
  } finally {
    socket.close?.()
    await f.close()
  }
})
