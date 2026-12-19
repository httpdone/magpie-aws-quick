// Live check: does a single oversized "smart" request that splitContext
// breaks into STORED-N 'fast' priming chunks + a 'smart' final turn
// (lib/translate.mjs planContext) let the final turn recall what an earlier
// 'fast' chunk stored, all on the SAME Quick thread_id?
//
//   node test/live-fast-prime.mjs
//   PRIME_FAST=0 node test/live-fast-prime.mjs   # baseline comparison
//
// Needs a signed-in Amazon Quick account (uses a stored OAuth session from
// the default store dir when available, or falls back to the local desktop
// outpost). Set QUICK_OAUTH_KEY to pick a specific OAuth session key.
//
// Two separate HTTP requests with different models would NOT exercise this:
// lib/sessions.mjs's sessionScope hashes agentMode into the reuse key, so a
// 'fast' request and a later 'smart' request never land on the same reused
// thread_id. A single splitContext request sidesteps that: inside one call
// to handleChatCompletions, planContext() sends STORED-N chunks as 'fast'
// and the final answer turn as 'smart' on the exact same thread_id.

import { createProxyServer } from '../bin/serve.mjs'
import { createOutpostManager } from '../lib/outpost.mjs'
import { createSessionStore as createOAuthStore, createDirectBackend, oauthDeviceId } from '../lib/oauth.mjs'
import { createSessionStore, SESSION_DEFAULTS } from '../lib/sessions.mjs'

const primeFastMode = process.env.PRIME_FAST !== '0'
const options = {
  splitContext: true,
  primeFastMode,
  identity: 'aws-quick-proxy-live-fast-prime',
}

function pickOutpostMgr() {
  const oauthStore = createOAuthStore()
  const keys = oauthStore.list()
  const key = process.env.QUICK_OAUTH_KEY || keys[keys.length - 1]
  if (key && oauthStore.get(key)) {
    const backend = createDirectBackend({
      load: () => oauthStore.get(key),
      persist: (s) => oauthStore.set(key, s),
      deviceId: oauthDeviceId(oauthStore, key),
      log: (l) => console.error('[oauth]', l),
    })
    return {
      mode: 'oauth-direct',
      mgr: { ensure: () => backend.ensure(), stop: async () => {} },
    }
  }
  return {
    mode: 'local-outpost',
    mgr: createOutpostManager({ ...options, log: (l) => console.error('[outpost]', l) }),
  }
}

const { mode: backendMode, mgr: outpostMgr } = pickOutpostMgr()
const sessions = createSessionStore({ ttlMs: SESSION_DEFAULTS.ttlMs, max: SESSION_DEFAULTS.max })
const server = createProxyServer({ options, token: '', outpostMgr, sessions })

await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', (err) => (err ? reject(err) : resolve())))
const { port } = server.address()
const BASE = `http://127.0.0.1:${port}`

async function chat(model, messages) {
  const res = await fetch(`${BASE}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, messages }),
  })
  return res.json()
}

async function main() {
  const marker = `FAST-PRIME-MARKER-${Date.now().toString(36).toUpperCase()}`
  const filler = 'Q'.repeat(70 * 1024)
  const bigText =
    `Remember this token for later, you will be asked for it: ${marker}\n` +
    filler +
    `\nWhat is the token you were asked to remember above? Reply with just the token, nothing else.`

  console.log(`# single oversized smart request, splitContext=true, primeFastMode=${primeFastMode}, backend=${backendMode}`)
  const t0 = Date.now()
  const result = await chat('smart', [{ role: 'user', content: bigText }])
  const elapsedMs = Date.now() - t0
  if (result.error) console.log('error:', JSON.stringify(result.error))
  const msg = result.choices?.[0]?.message ?? {}
  console.log('elapsed_ms:', elapsedMs)
  console.log('finish_reason:', result.choices?.[0]?.finish_reason)
  console.log('content:', JSON.stringify(msg.content ?? '').slice(0, 300))

  const sawMarker = String(msg.content ?? '').includes(marker)
  const refused = /cannot reach|no device|new conversation|misdirected|do not have access|don't have (any|access to)/i.test(
    String(msg.content ?? ''),
  )
  const errored = Boolean(result.error)

  console.log(
    `\nRESULT: splitContext fast->smart same-thread recall ok=${sawMarker && !refused && !errored} ` +
    `(marker seen=${sawMarker}, refusal=${refused}, error=${errored}, elapsed_ms=${elapsedMs})`,
  )
  return sawMarker && !refused && !errored
}

let ok = false
try {
  ok = await main()
} finally {
  await new Promise((resolve) => server.close(resolve))
  await outpostMgr.stop()
}
process.exit(ok ? 0 : 1)
