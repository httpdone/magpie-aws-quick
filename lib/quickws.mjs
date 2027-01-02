// Amazon Quick chat bidi WebSocket client.
//
// Social/AIDP wire protocol (as used by the desktop renderer, v1.2.4660):
//   URL: wss://<ws_host>/streaming/quickwork-chat-bidirectional-stream
//        ?surfaceType=<surface>&token=<id_token>&outpostId=<id>
//        &workingSessionId=<uuid>&channel=<beta|prod>
//   out: binary frame = UTF8 JSON {"eventType":"rawInputEvent",
//        "payload":{"payload":base64(utf8({"type":…,"payload":{…}}))}}
//   in:  AWS event-stream frames; :event-type=rawOutputEvent,
//        body = JSON {"payload":base64(utf8({"type":…,"thread_id":…,"payload":{…}}))}
//
// Enterprise gateway: bearer header on the upgrade, then AWS event-stream
// frames containing a CBOR map {"payload": <UTF-8 JSON bytes>} both ways.
//
// Events observed: session_established, connected, status, message_start,
// text_delta, thinking_delta, turn_usage, text_complete, message_complete,
// task_list_update, runs_updated, title_generated, keepalive.
import { isGatewayHost } from './enterprise.mjs'

const te = new TextEncoder()
const td = new TextDecoder()

// ---- AWS event-stream framing (port of the app's esDrain) ----
const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let j = 0; j < 8; j++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    t[i] = c >>> 0
  }
  return t
})()
function crc32(data) {
  let crc = 0xffffffff
  for (let i = 0; i < data.length; i++) crc = CRC_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}
const HV = { BOOL_TRUE: 0, BOOL_FALSE: 1, BYTE: 2, SHORT: 3, INT: 4, LONG: 5, BYTES: 6, STRING: 7, TIMESTAMP: 8, UUID: 9 }

function esDrain(buffer) {
  const messages = []
  const n = buffer.length
  let pos = 0
  while (pos + 16 <= n) {
    const view = new DataView(buffer.buffer, buffer.byteOffset + pos)
    const totalLen = view.getUint32(0, false)
    if (totalLen < 16 || totalLen > 16 * 1024 * 1024) { pos += 1; continue }
    if (pos + totalLen > n) break
    const headersLen = view.getUint32(4, false)
    const hstart = pos + 12
    const hend = hstart + headersLen
    const headers = {}
    let j = hstart
    try {
      while (j < hend) {
        const nl = buffer[j++]
        const name = td.decode(buffer.slice(j, j + nl)); j += nl
        const vt = buffer[j++]
        if (vt === HV.BOOL_TRUE) headers[name] = true
        else if (vt === HV.BOOL_FALSE) headers[name] = false
        else if (vt === HV.BYTE) { headers[name] = buffer[j]; j += 1 }
        else if (vt === HV.SHORT) { headers[name] = (buffer[j] << 8) | buffer[j + 1]; j += 2 }
        else if (vt === HV.INT) { headers[name] = new DataView(buffer.buffer, buffer.byteOffset + j).getUint32(0, false); j += 4 }
        else if (vt === HV.LONG || vt === HV.TIMESTAMP) {
          let v = 0; for (let k = 0; k < 8; k++) v = v * 256 + buffer[j + k]
          headers[name] = v; j += 8
        } else if (vt === HV.BYTES || vt === HV.STRING) {
          const l = (buffer[j] << 8) | buffer[j + 1]; j += 2
          const raw = buffer.slice(j, j + l); j += l
          headers[name] = vt === HV.STRING ? td.decode(raw) : raw
        } else if (vt === HV.UUID) { headers[name] = buffer.slice(j, j + 16); j += 16 }
        else break
      }
      const payload = buffer.slice(hend, pos + totalLen - 4)
      messages.push({ headers, payload })
    } catch { /* malformed — skip */ }
    pos += totalLen
  }
  return { messages, consumed: pos }
}

const b64e = (s) => Buffer.from(s, 'utf8').toString('base64')
const b64d = (s) => Buffer.from(s, 'base64').toString('utf8')

function wrapEvent(innerJson) {
  return te.encode(JSON.stringify({ eventType: 'rawInputEvent', payload: { payload: b64e(innerJson) } }))
}

const GATEWAY_PATH = '/ws/service/SpaceNeedleConversationService/operation/ChatBidirectionalStream'
const GATEWAY_HEADERS = Buffer.concat([
  [':event-type', 'rawInputEvent'],
  [':content-type', 'application/cbor'],
  [':message-type', 'event'],
].map(([name, value]) => Buffer.concat([
  Buffer.from([name.length]), Buffer.from(name), Buffer.from([HV.STRING, 0, value.length]), Buffer.from(value),
])))

// The only CBOR shape sent by this operation is a one-entry map. The
// length prefix counts UTF-8 bytes, including for non-ASCII prompts.
const PAYLOAD_KEY = Buffer.from([0x67, ...te.encode('payload')])
function gatewayFrame(json) {
  const bytes = Buffer.from(json)
  const n = bytes.length
  const width = n < 24 ? 0 : n <= 0xff ? 1 : n <= 0xffff ? 2 : 4
  const body = 12 + GATEWAY_HEADERS.length
  const size = body + 1 + PAYLOAD_KEY.length
  const frame = Buffer.alloc(size + 1 + width + n + 4)
  frame.writeUInt32BE(frame.length)
  frame.writeUInt32BE(GATEWAY_HEADERS.length, 4)
  frame.writeUInt32BE(crc32(frame.subarray(0, 8)), 8)
  GATEWAY_HEADERS.copy(frame, 12)
  frame[body] = 0xa1
  PAYLOAD_KEY.copy(frame, body + 1)
  frame[size] = width === 0 ? 0x40 + n : width === 1 ? 0x58 : width === 2 ? 0x59 : 0x5a
  if (width) frame.writeUIntBE(n, size + 1, width)
  bytes.copy(frame, size + 1 + width)
  frame.writeUInt32BE(crc32(frame.subarray(0, -4)), frame.length - 4)
  return frame
}

function gatewayEvent(payload) {
  const b = Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength)
  // Accept definite and streaming maps, and either bytes or a text string.
  if (b[0] !== 0xa1 && b[0] !== 0xbf) return
  const start = 1 + PAYLOAD_KEY.length
  if (!b.subarray(1, start).equals(PAYLOAD_KEY)) return
  const type = b[start] >> 5
  if (type !== 2 && type !== 3) return
  const info = b[start] & 31
  if (info > 26) return
  const width = info < 24 ? 0 : 1 << (info - 24)
  const pos = start + 1 + width
  if (pos > b.length) return
  const end = pos + (width ? b.readUIntBE(start + 1, width) : info)
  if (b[0] === 0xbf ? end !== b.length - 1 || b[end] !== 0xff : end !== b.length) return
  try { return JSON.parse(b.toString('utf8', pos, end)) } catch { return }
}

export class QuickWsError extends Error {
  constructor(message, { code, kind } = {}) {
    super(message)
    this.name = 'QuickWsError'
    this.code = code
    this.kind = kind || 'ws'
  }
}

const PING_MS = 25_000
const CONNECT_TIMEOUT_MS = 30_000
// After stop_generation Quick keeps flushing the stopped turn's terminal
// events for a few hundred ms (verified live); a user_message sent inside
// that window is lost server-side. turn() waits for the first terminal
// event for the thread — or this cap — before sending the next message.
const STOP_SETTLE_MS = 3_000
// The settle ends on the FIRST stale terminal; the rest of the tail can
// trail it by a few hundred ms. A turn starting this soon after a settle
// still filters terminal events until it shows real generation.
const STALE_TAIL_MS = 1_500
const TERMINAL_EVENTS = new Set(['text_complete', 'message_complete', 'turn_aborted', 'stream_ended', 'error'])
// Events that can only come from NEW generation on the thread — used to
// re-arm terminal filtering after a stop-settle (a stopped turn's tail can
// only be terminal events, never these).
const TURN_ACTIVITY = new Set(['message_start', 'text_delta', 'thinking_delta', 'tool_start', 'tool_arguments'])

/**
 * One bidi socket, multiplexed across threads by thread_id.
 * Events are dispatched to per-thread waiters registered via turn().
 */
export class QuickSocket {
  /**
   * @param {object} opts
   * @param {Function} opts.getSession async () => sncs-session object (fresh token)
   * @param {string} opts.outpostId device/outpost id
   * @param {object} [opts.extra] surfaceType/appVersion/channel overrides
   * @param {Function} [opts.log]
   */
  constructor({ getSession, outpostId, extra = {}, log = () => {} }) {
    this.getSession = getSession
    this.outpostId = outpostId
    this.extra = extra
    this.log = log
    this.ws = null
    this.buf = new Uint8Array(0)
    this.waiters = new Map() // threadId -> {resolve events queue}
    this.settling = new Map() // threadId -> {promise, resolve, timer} after stop()
    this.lastStop = new Map()
    this.connecting = null
    this.closed = false
    this.lastActivity = 0
  }

  async connect() {
    if (this.connecting) return this.connecting
    if (this.ws && this.ws.readyState === 1) return
    this.connecting = this._connect().finally(() => { this.connecting = null })
    return this.connecting
  }

  async _connect() {
    const sess = await this.getSession()
    if (!sess?.ws_host || !sess?.id_token) throw new QuickWsError('sncs-session 缺少 ws_host/id_token', { kind: 'auth' })
    const surface = this.extra.surfaceType || 'QUICK_WORK_DESKTOP_WINDOWS'
    // The desktop client always stamps its channel; prod is the safe default.
    const channel = this.extra.channel ?? 'prod'
    const gateway = sess.provider === 'gateway'
    const outpostId = this.outpostId || (gateway ? crypto.randomUUID() : '')
    let ws
    if (gateway) {
      // Never put a gateway bearer token in a URL or follow a redirect.
      if (!isGatewayHost(sess.ws_host)) {
        throw new QuickWsError('Amazon Quick 企业网关地址无效', { kind: 'auth' })
      }
      // Both Bun (magpie) and Node's Undici support upgrade headers via
      // the options object. The browser WebSocket API alone cannot do this.
      const GatewaySocket = this.extra.WebSocketImpl ?? WebSocket
      const headers = {
        Authorization: `Bearer ${sess.id_token}`,
        Origin: 'file://',
        'X-Surface-Type': surface,
        'X-Outpost-Id': outpostId,
        'X-Agent-Service-Type': 'UNIFIED_QUICK',
        'X-Working-Session-Id': crypto.randomUUID(),
        ...(['prod', 'beta'].includes(channel) ? { 'X-Channel': channel } : {}),
      }
      try {
        ws = new GatewaySocket(`wss://${sess.ws_host}${GATEWAY_PATH}`, { headers, followRedirects: false })
      } catch {
        // Constructor errors can include the rejected header value.
        throw new QuickWsError('Amazon Quick 企业网关连接失败', { kind: 'ws' })
      }
    } else {
      // Social ws_host may be a full ws:// or wss:// base for local gateways.
      const base = /^wss?:\/\//.test(sess.ws_host) ? sess.ws_host.replace(/\/+$/, '') : `wss://${sess.ws_host}`
      const url =
        `${base}/streaming/quickwork-chat-bidirectional-stream` +
        `?surfaceType=${encodeURIComponent(surface)}` +
        `&token=${encodeURIComponent(sess.id_token)}` +
        (this.outpostId ? `&outpostId=${encodeURIComponent(this.outpostId)}` : '') +
        `&workingSessionId=${encodeURIComponent(crypto.randomUUID())}` +
        (channel ? `&channel=${encodeURIComponent(channel)}` : '') +
        (this.extra.agentRuntimeArnOverride ? `&agentRuntimeArnOverride=${encodeURIComponent(this.extra.agentRuntimeArnOverride)}` : '')
      ws = new WebSocket(url)
    }
    this.log(`[ws] connecting wss://${sess.ws_host}/…`)
    this.gateway = gateway
    ws.binaryType = 'arraybuffer'
    this.ws = ws
    this.buf = new Uint8Array(0)

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new QuickWsError('WebSocket 连接超时', { kind: 'timeout' }))
        ws.close()
      }, CONNECT_TIMEOUT_MS)
      ws.onopen = () => { clearTimeout(timer); resolve() }
      ws.onerror = (e) => { clearTimeout(timer); reject(new QuickWsError('WebSocket 连接失败', { kind: 'ws' })) }
      ws.onclose = (e) => {
        clearTimeout(timer)
        if (this.ws === ws) {
          this.ws = null
          this._stopPing()
          this._failAll(new QuickWsError(`socket closed ${e.code}`, { code: e.code }))
        }
        reject(new QuickWsError(`socket closed before open (${e.code})`, { code: e.code }))
      }
      ws.onmessage = (ev) => { if (this.ws === ws) this._onFrame(ev) }
    })
    if (gateway) {
      this._sendRaw({ type: 'session_connect', session_id: outpostId })
      // Match the desktop's second frame when there is no separate
      // federation profile to include.
      this._sendRaw({ type: 'federate_status', payload: {} })
    } else {
      this._sendRaw({ type: 'session_connect', payload: { actor_id: sess.actor_arn || '', surfaceType: surface, outpostId: this.outpostId, appVersion: this.extra.appVersion || '1.2.4660' } })
    }
    // The server answers session_connect with session_established/connected;
    // user_message sent before that can be dropped. Wait for the ack (bounded —
    // a nonconforming server must not hang the connect forever). An error frame
    // during the handshake (e.g. LimitExceededException) rejects instead —
    // otherwise it lands with no waiters registered, gets dropped, and the
    // first turn hangs on a session that was never established.
    try {
      await new Promise((resolve, reject) => {
        const done = (fn, v) => { clearTimeout(t); this._sessionAck = null; this._connectFail = null; fn(v) }
        const t = setTimeout(() => {
          if (gateway) done(reject, new QuickWsError('Quick 企业网关会话握手超时', { kind: 'timeout' }))
          else done(resolve)
        }, 8000)
        t.unref?.()
        this._sessionAck = () => done(resolve)
        this._connectFail = (err) => done(reject, err)
      })
    } catch (e) {
      try { ws.close(4000, 'connect failed') } catch {}
      if (this.ws === ws) this.ws = null
      throw e
    }
    this._startPing()
    this.log('[ws] open')
  }

  _startPing() {
    this._pingTimer = setInterval(() => {
      try { this._sendRaw({ type: 'ping', payload: { timestamp: Date.now() } }) } catch {}
    }, PING_MS)
    this._pingTimer.unref?.()
  }

  _stopPing() {
    if (this._pingTimer) { clearInterval(this._pingTimer); this._pingTimer = null }
  }

  _sendRaw(obj) {
    if (!this.ws || this.ws.readyState !== 1) throw new QuickWsError('socket not open', { kind: 'ws' })
    const json = JSON.stringify(obj)
    this.ws.send(this.gateway ? gatewayFrame(json) : wrapEvent(json))
  }

  send(obj) { this._sendRaw(obj) }

  _onFrame(ev) {
    try {
      const data = typeof ev.data === 'string'
        ? te.encode(ev.data)
        : ev.data instanceof ArrayBuffer
          ? new Uint8Array(ev.data)
          : ArrayBuffer.isView(ev.data)
            ? new Uint8Array(ev.data.buffer, ev.data.byteOffset, ev.data.byteLength)
            : new Uint8Array(ev.data?.buffer ?? ev.data)
      const merged = new Uint8Array(this.buf.length + data.length)
      merged.set(this.buf); merged.set(data, this.buf.length)
      const { messages, consumed } = esDrain(merged)
      this.buf = merged.slice(consumed)
      for (const m of messages) this._onEsMessage(m)
    } catch (e) {
      this.log(`[ws] frame decode error: ${e.message}`)
    }
  }

  _onEsMessage(m) {
    const mt = m.headers[':message-type']
    if (mt === 'error' || mt === 'exception') {
      const code = m.headers[':error-code'] || m.headers[':exception-type'] || 'error'
      if (this.gateway) {
        // Error bodies may contain binary details or reflected authentication
        // material. Report the service exception name only.
        const safe = /^[\w.-]{1,80}$/.test(code) ? String(code) : 'error'
        this._dispatch({ type: 'error', code: safe, message: `Amazon Quick gateway: ${safe}` })
        return
      }
      const msg = m.headers[':error-message'] || td.decode(m.payload).slice(0, 300)
      this.log(`[ws] error frame ${code}: ${msg}`)
      this._dispatch({ type: 'error', code: String(code), message: String(msg).slice(0, 500) })
      return
    }
    if (this.gateway) {
      const evt = gatewayEvent(m.payload)
      if (evt?.type) this._dispatch(evt)
      return
    }
    if (m.headers[':event-type'] !== 'rawOutputEvent' || m.payload.length === 0) return
    let outer
    try { outer = JSON.parse(td.decode(m.payload)) } catch { return }
    const inner = outer?.payload ? b64d(outer.payload) : null
    if (!inner) return
    let evt
    try { evt = JSON.parse(inner) } catch { return }
    this._dispatch(evt)
  }

  _dispatch(evt) {
    if ((evt.type === 'session_established' || evt.type === 'connected') && this._sessionAck) {
      this._sessionAck()
    }
    // Handshake-phase errors have no thread waiters yet — fail connect() instead
    // of broadcasting into the void.
    if (evt.type === 'error' && this._connectFail) {
      this._connectFail(new QuickWsError(evt.message || `connect ${evt.code || 'error'}`, { kind: 'stream', code: evt.code }))
      return
    }
    // Route by thread_id — top-level, or inside the payload for status events
    // like runs_updated / task_list_update (PROTOCOL §4.3). Only events with
    // neither go to all waiters (session-level).
    const tid = evt.thread_id || evt.payload?.thread_id || ''
    if (tid) {
      // A terminal event for a settling thread ends the wait — it is also
      // dropped below when no waiter is registered (the stopped turn's tail).
      if (TERMINAL_EVENTS.has(evt.type) && this.settling.has(tid)) this._settleDone(tid)
      const w = this.waiters.get(tid)
      if (w) w.push(evt)
      return
    }
    for (const w of this.waiters.values()) w.push(evt)
  }

  _failAll(err) {
    this._connectFail?.(err)
    for (const w of this.waiters.values()) w.fail(err)
    this.waiters.clear()
    // The socket is gone — no terminal event can arrive, so don't make the
    // next turn() sit out the whole settle window.
    for (const tid of [...this.settling.keys()]) this._settleDone(tid)
  }

  /**
   * Send Quick's own stop_generation frame for threadId (best effort) and
   * arm the settle window described at STOP_SETTLE_MS: resolves on the
   * first terminal event for that thread, or after the timeout.
   * @returns {Promise<void>} the settle promise
   */
  stop(threadId, messageId) {
    const waiter = this.waiters.get(threadId)
    try { this.send({ type: 'stop_generation', payload: { thread_id: threadId } }) } catch { return }
    if (waiter) waiter.stopped = true
    if (!threadId || this.settling.has(threadId)) return this.settling.get(threadId)?.promise
    let resolve
    const promise = new Promise((r) => { resolve = r })
    const timer = setTimeout(() => this._settleDone(threadId), STOP_SETTLE_MS)
    timer.unref?.()
    this.settling.set(threadId, { promise, resolve, timer, messageId: messageId ?? waiter?.messageId })
    return promise
  }

  _settleDone(threadId) {
    const s = this.settling.get(threadId)
    if (!s) return
    clearTimeout(s.timer)
    this.settling.delete(threadId)
    this.lastStop.set(threadId, { at: Date.now(), messageId: s.messageId })
    s.resolve()
  }

  /**
   * Run one chat turn on threadId; sends {type:'user_message'} then yields every
   * decoded event routed to that thread until a terminal event
   * (message_complete / text_complete / error) or failure.
   * @param {string} threadId
   * @param {object} payload user_message payload fields (text, agent_mode, …)
   * @param {object} [opts] {signal, onEvent}
   */
  async *turn(threadId, payload, { signal, onEvent } = {}) {
    await this.connect()
    // A stop() on this thread may still be flushing the stopped turn's tail;
    // wait for its terminal event (or the timeout) before queueing a new
    // user_message — sending inside that window loses the message.
    const settle = this.settling.get(threadId)
    if (settle) await settle.promise
    // cancelled while connecting or settling: don't send a message nobody
    // will read — its reply tail would land on the thread's next turn
    if (signal?.aborted) throw new QuickWsError('aborted', { kind: 'abort' })
    if (this.waiters.has(threadId)) throw new QuickWsError(`thread ${threadId} already has an active turn`, { kind: 'busy' })
    const q = []
    let failed = null
    let notify = null
    // Stray terminals from the stopped turn can still land after the settle
    // resolved (Quick flushes them over a few hundred ms). Until this turn
    // shows real generation activity, drop terminal events so they can't end
    // the new turn early; non-terminal noise passes through untouched.
    const lastStop = this.lastStop.get(threadId)
    this.lastStop.delete(threadId)
    const since = Date.now() - (lastStop?.at ?? -Infinity)
    let guardTerminals = !!settle || since < STALE_TAIL_MS
    const waiter = {
      messageId: payload.message_id,
      stopped: false,
      push: (evt) => { q.push(evt); const n = notify; notify = null; n?.() },
      fail: (err) => { failed = err; const n = notify; notify = null; n?.() },
    }
    this.waiters.set(threadId, waiter)
    // Wake the parked waiter on abort: signal.aborted is otherwise only
    // re-checked after the next event arrives, so an abort during silence
    // would never take effect.
    const onAbort = () => { const n = notify; notify = null; n?.() }
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      this.send({ type: 'user_message', payload: { thread_id: threadId, ...payload } })
      for (;;) {
        while (q.length) {
          const evt = q.shift()
          if (evt.type === 'turn_aborted') {
            if (waiter.stopped) return
            if (evt.turn_message_id && evt.turn_message_id === lastStop?.messageId) continue
            if (evt.turn_message_id && evt.turn_message_id === payload.message_id) guardTerminals = false
          }
          if (guardTerminals) {
            // real errors still surface; only a completion tail is stale
            if (TERMINAL_EVENTS.has(evt.type) && evt.type !== 'error') continue
            if (TURN_ACTIVITY.has(evt.type)) guardTerminals = false
          }
          onEvent?.(evt)
          yield evt
          const t = evt.type
          const p = evt.payload || {}
          // Turn terminators on this transport (verified against live traffic):
          //  - message_complete WITHOUT payload.continuation_expected===true is
          //    the last assistant message of the turn (the desktop renderer
          //    finalizes on exactly this condition); agentic turns emit one
          //    message_start…message_complete cycle per step and set the flag
          //    on all but the last.
          //  - stream_ended / turn_aborted end the stream/turn outright.
          //  - error / guardrail_blocked / stream_truncated are failures.
          if (t === 'message_complete' && p.continuation_expected !== true) return
          if (t === 'stream_ended' || t === 'turn_aborted') return
          if (t === 'error' || t === 'guardrail_blocked' || t === 'stream_truncated') {
            const quota = ['error_type', 'errorType', 'failure_type', 'failureType', 'code', 'reason', 'error', 'type']
              .some((k) => String(p[k] ?? '') === 'usage_limit')
            if (quota) {
              throw new QuickWsError(p.message || 'usage limit reached', { kind: 'quota' })
            }
            throw new QuickWsError(p.message || p.error || p.reason || `stream ${t}`, { kind: 'stream' })
          }
        }
        if (signal?.aborted) throw new QuickWsError('aborted', { kind: 'abort' })
        if (failed) throw failed
        await new Promise((r) => { notify = r })
      }
    } finally {
      signal?.removeEventListener('abort', onAbort)
      if (this.waiters.get(threadId) === waiter) this.waiters.delete(threadId)
    }
  }

  /** Force a reconnect (e.g. after token refresh). */
  async reconnect() {
    this._stopPing()
    this._failAll(new QuickWsError('socket reconnecting', { kind: 'ws' }))
    try { this.ws?.close(4001, 'reconnect') } catch {}
    this.ws = null
    await this.connect()
  }

  async close() {
    this.closed = true
    this._stopPing()
    this._failAll(new QuickWsError('closed', { kind: 'ws' }))
    try { this.ws?.close(1000, 'bye') } catch {}
    this.ws = null
  }
}
