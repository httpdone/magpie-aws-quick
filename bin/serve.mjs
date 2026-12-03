#!/usr/bin/env node
// Standalone fallback: an OpenAI-compatible proxy on 127.0.0.1 for the same
// adapter, for when you would rather add Amazon Quick to magpie as a custom
// provider (magpie provider add … --base-url http://127.0.0.1:PORT/v1) than
// load the plugin, or use it from any other OpenAI-compatible client.
//
//   node bin/serve.mjs                  # boots the Quick outpost lazily on first request
//   PORT=3426  HOST=127.0.0.1
//   PROXY_TOKEN=…                       # require "Authorization: Bearer <PROXY_TOKEN>" (recommended)
//   QUICK_AGENT_PATH=…                  # explicit quickwork-agent(.exe)
//   QUICK_AGENT_ZIP=…                   # explicit resources/agent.zip to extract
//   QUICK_SESSION_REUSE=0               # send every request on a fresh Quick thread
//   QUICK_SESSION_TTL_MS=1800000  QUICK_SESSION_MAX=200
//   QUICK_WARMUP=0                      # don't pre-spawn the outpost/session at startup
//   QUICK_COMPACT_TOOL_SPECS_ON_REUSE=1 # compact tool signatures on reused threads
//   QUICK_NORMALIZE_REUSE_HASH=1        # ignore volatile reminders/dates when matching threads
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { handleChatCompletions, handleModels } from '../lib/handler.mjs'
import { createOutpostManager } from '../lib/outpost.mjs'
import { createSessionStore, SESSION_DEFAULTS } from '../lib/sessions.mjs'

export function createProxyServer({ options = {}, token = '', outpostMgr, sessions } = {}) {
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://local')
      const path = url.pathname.replace(/\/+$/, '')
      if (token) {
        const got = (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || req.headers['x-api-key'] || ''
        if (got !== token) {
          res.writeHead(401, { 'content-type': 'application/json' })
          return res.end(JSON.stringify({ error: { message: 'bad proxy token', type: 'authentication_error' } }))
        }
      }
      if (req.method === 'GET' && (path === '/health' || path === '')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ ok: true }))
      }
      const ac = new AbortController()
      res.on('close', () => { if (!res.writableEnded) ac.abort() })
      let out
      if (req.method === 'GET' && /\/models$/.test(path)) out = handleModels()
      else if (req.method === 'POST' && /\/chat\/completions$/.test(path)) {
        // Collect Buffers instead of `raw += chunk`: string-concatenating each
        // Buffer coerces it separately and can split a multibyte UTF-8
        // character across chunk boundaries.
        const chunks = []
        for await (const c of req) chunks.push(c)
        const raw = Buffer.concat(chunks).toString('utf8')
        let body
        try { body = JSON.parse(raw || '{}') } catch {
          res.writeHead(400, { 'content-type': 'application/json' })
          return res.end(JSON.stringify({ error: { message: 'request body must be JSON', type: 'invalid_request_error' } }))
        }
        out = await handleChatCompletions({ body, outpostMgr, options, signal: ac.signal, sessions })
      } else {
        res.writeHead(404, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ error: { message: `not found: ${req.method} ${path}`, type: 'invalid_request_error' } }))
      }
      res.writeHead(out.status, Object.fromEntries(out.headers))
      if (!out.body) return res.end()
      for await (const chunk of out.body) res.write(chunk)
      res.end()
    } catch (e) {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: String(e?.message ?? e), type: 'api_error' } }))
    }
  })
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const port = Number(process.env.PORT || 3426)
  const host = process.env.HOST || '127.0.0.1'
  const options = {}
  if (process.env.QUICK_AGENT_PATH) options.agentPath = process.env.QUICK_AGENT_PATH
  if (process.env.QUICK_AGENT_ZIP) options.agentZip = process.env.QUICK_AGENT_ZIP
  if (process.env.QUICK_USER_DATA_DIR) options.userDataDir = process.env.QUICK_USER_DATA_DIR
  if (process.env.QUICK_CACHE_DIR) options.cacheDir = process.env.QUICK_CACHE_DIR
  if (process.env.QUICK_OUTPOST_PORT) options.port = Number(process.env.QUICK_OUTPOST_PORT)
  if (process.env.QUICK_BUILD_STAGE) options.buildStage = process.env.QUICK_BUILD_STAGE
  const flag = (name) => !/^(0|false|off|no)$/i.test(process.env[name] ?? '')
  if (process.env.QUICK_COMPACT_TOOL_SPECS_ON_REUSE) options.compactToolSpecsOnReuse = flag('QUICK_COMPACT_TOOL_SPECS_ON_REUSE')
  if (process.env.QUICK_NORMALIZE_REUSE_HASH) options.normalizeReuseHash = flag('QUICK_NORMALIZE_REUSE_HASH')
  const reuse = !/^(0|false|off|no)$/i.test(process.env.QUICK_SESSION_REUSE ?? '')
  const sessions = reuse
    ? createSessionStore({
        ttlMs: Number(process.env.QUICK_SESSION_TTL_MS) > 0 ? Number(process.env.QUICK_SESSION_TTL_MS) : SESSION_DEFAULTS.ttlMs,
        max: Number(process.env.QUICK_SESSION_MAX) > 0 ? Number(process.env.QUICK_SESSION_MAX) : SESSION_DEFAULTS.max,
      })
    : undefined
  const outpostMgr = createOutpostManager({ ...options, log: (l) => console.error('[outpost]', l) })
  const server = createProxyServer({ options: { ...options, identity: 'aws-quick-proxy' }, token: process.env.PROXY_TOKEN || '', outpostMgr, sessions })
  server.listen(port, host, () => {
    console.error(`aws-quick proxy listening on http://${host}:${port}/v1`)
    // Warm the outpost and mint a session in the background so the first chat
    // turn doesn't pay spawn + health + token latency. QUICK_WARMUP=0 disables.
    if (!/^(0|false|off|no)$/i.test(process.env.QUICK_WARMUP ?? '')) {
      outpostMgr.ensure()
        .then(() => outpostMgr.get().session())
        .then(() => console.error('[outpost] warm: session ready'))
        .catch((e) => console.error('[outpost] warm failed:', String(e?.message ?? e).slice(0, 200)))
    }
  })
}
