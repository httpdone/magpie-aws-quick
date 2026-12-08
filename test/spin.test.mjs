import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { startFakeQuick } from './helpers/fake-quick.mjs'
import { handleChatCompletions, resetSpinLedger } from '../lib/handler.mjs'
import { SPIN_ABSORB_MAX } from '../lib/translate.mjs'

// A stuck conversation answers with the same short sentence, turn after turn,
// and the client's scheduler keeps asking. Three in a row is the trip.
const STUCK = 'Same block again, no new message from you.'
const script = () => [
  { type: 'text_delta', payload: { delta: STUCK } },
  { type: 'text_complete', payload: { text: STUCK, message_id: 'm1' } },
  { type: 'message_complete', payload: { text: STUCK, message_id: 'm1', tool_calls: [], kernel_thread_id: 'home', initiator: 'user' } },
  { type: 'turn_usage', payload: { input_tokens: 10, output_tokens: 9 } },
]

const CONTROL = '<codex_internal_context source="goal">\nContinue working toward the active thread goal.\n</codex_internal_context>'

let fake
let outpostMgr

before(async () => {
  fake = await startFakeQuick({ script })
  const outpost = {
    outpostId: async () => 'outpost-test-spin',
    session: async () => ({
      ws_host: fake.wsHost,
      id_token: 'test-token',
      actor_arn: 'arn:test',
      provider: 'social',
      aws_account_id: '123456789012',
      usable_until: Math.floor(Date.now() / 1000) + 600,
    }),
  }
  outpostMgr = { ensure: async () => outpost }
})

after(async () => { await fake?.close() })

const turn = (sessionKey) => handleChatCompletions({
  body: { model: 'smart', messages: [{ role: 'user', content: CONTROL }] },
  outpostMgr,
  options: { identity: 'spin-acct', sessionKey, log: () => {} },
})

test('the same short reply three turns running fails the next turn', async () => {
  resetSpinLedger()
  for (let i = 1; i <= 3; i++) {
    const res = await turn('sess-spin')
    assert.equal(res.status, 200, `turn ${i} should still answer`)
    const j = await res.json()
    assert.equal(j.choices[0].message.content, STUCK)
  }
  const res = await turn('sess-spin')
  assert.equal(res.status, 502)
  const body = await res.json()
  assert.match(body.error.message, /no progress/)
  assert.match(body.error.message, /3 turns in a row/)
  // Magpie retries a 502 against the same provider within milliseconds; that
  // retry must fail too, or the loop simply continues past it.
  const retry = await turn('sess-spin')
  assert.equal(retry.status, 502)
  assert.match((await retry.json()).error.message, /Refusing further turns/)
  assert.equal((await retry.json().catch(() => ({}))).error?.code ?? 'quick_no_progress', 'quick_no_progress')
})

test('a user-typed conversation is never failed for repeating itself', async () => {
  resetSpinLedger()
  const typed = () => handleChatCompletions({
    body: { model: 'smart', messages: [{ role: 'user', content: '继续' }] },
    outpostMgr,
    options: { identity: 'spin-acct', sessionKey: 'sess-typed', log: () => {} },
  })
  for (let i = 1; i <= 5; i++) {
    const res = await typed()
    assert.equal(res.status, 200)
  }
})

// The wording a stuck conversation uses the day after: longer than a "short
// reply", and reworded every time.
const STUCK_LONG = 'Same repeating scheduled trigger, no new content from Aaron. Holding my position unchanged.'
const STUCK_VARIANTS = [
  'Same repeating scheduled trigger, no new content from Aaron. Holding my position unchanged.',
  'Same repeating scheduled trigger again — no new content from Aaron, so I am holding my position unchanged.',
  'Nothing new arrived from Aaron in this scheduled trigger. Holding my position unchanged.',
]

function scripted(replyFor) {
  return async (payload, meta) => {
    const reply = replyFor(payload, meta)
    return [
      { type: 'text_delta', payload: { delta: reply } },
      { type: 'text_complete', payload: { text: reply, message_id: 'm1' } },
      { type: 'message_complete', payload: { text: reply, message_id: 'm1', tool_calls: [], kernel_thread_id: 'home', initiator: 'user' } },
      { type: 'turn_usage', payload: { input_tokens: 10, output_tokens: 9 } },
    ]
  }
}

async function boot(script) {
  const f = await startFakeQuick({ script })
  const mgr = {
    ensure: async () => ({
      outpostId: async () => 'outpost-test-spin2',
      session: async () => ({
        ws_host: f.wsHost, id_token: 't', actor_arn: 'arn:t', provider: 'social',
        aws_account_id: '1', usable_until: Math.floor(Date.now() / 1000) + 600,
      }),
    }),
  }
  return { f, mgr }
}

test('a long, verbatim refusal trips: 85 characters is still a non-answer', async () => {
  resetSpinLedger()
  const { f, mgr } = await boot(scripted(() => STUCK_LONG))
  try {
    for (let i = 1; i <= 3; i++) {
      const res = await handleChatCompletions({ body: { model: 'smart', messages: [{ role: 'user', content: CONTROL }] }, outpostMgr: mgr, options: { identity: 'spin-long', sessionKey: 'sess-long', log: () => {} } })
      assert.equal(res.status, 200)
    }
    const res = await handleChatCompletions({ body: { model: 'smart', messages: [{ role: 'user', content: CONTROL }] }, outpostMgr: mgr, options: { identity: 'spin-long', sessionKey: 'sess-long', log: () => {} } })
    assert.equal(res.status, 502)
    assert.match((await res.json()).error.message, /same answer came back 3 turns/)
  } finally { await f.close() }
})

test('reworded refusals trip too — the answer has not changed, only its wording', async () => {
  resetSpinLedger()
  let n = 0
  const { f, mgr } = await boot(scripted(() => STUCK_VARIANTS[Math.min(n++, STUCK_VARIANTS.length - 1)]))
  try {
    for (let i = 1; i <= 3; i++) {
      const res = await handleChatCompletions({ body: { model: 'smart', messages: [{ role: 'user', content: CONTROL }] }, outpostMgr: mgr, options: { identity: 'spin-vary', sessionKey: 'sess-vary', log: () => {} } })
      assert.equal(res.status, 200)
    }
    const res = await handleChatCompletions({ body: { model: 'smart', messages: [{ role: 'user', content: CONTROL }] }, outpostMgr: mgr, options: { identity: 'spin-vary', sessionKey: 'sess-vary', log: () => {} } })
    assert.equal(res.status, 502)
  } finally { await f.close() }
})

test('the ledger works without any session header (Codex sends none)', async () => {
  resetSpinLedger()
  const { f, mgr } = await boot(scripted(() => STUCK_LONG))
  try {
    const call = () => handleChatCompletions({ body: { model: 'smart', messages: [{ role: 'user', content: CONTROL }, { role: 'user', content: CONTROL }] }, outpostMgr: mgr, options: { identity: 'spin-nosess', log: () => {} } })
    for (let i = 1; i <= 3; i++) assert.equal((await call()).status, 200)
    const res = await call()
    assert.equal(res.status, 502)
  } finally { await f.close() }
})

test('a scheduled turn with nothing new is answered from the last turn, at no cost', async () => {
  resetSpinLedger()
  let n = 0
  let upstreamCalls = 0
  const script = async () => {
    upstreamCalls++
    const reply = `Answer number ${++n}, which is nothing to do with the last one.`
    return [
      { type: 'text_delta', payload: { delta: reply } },
      { type: 'text_complete', payload: { text: reply, message_id: 'm1' } },
      { type: 'message_complete', payload: { text: reply, message_id: 'm1', tool_calls: [], kernel_thread_id: 'home', initiator: 'user' } },
      { type: 'turn_usage', payload: { input_tokens: 10, output_tokens: 9 } },
    ]
  }
  const { f, mgr } = await boot(script)
  try {
    const msgs = [
      { role: 'user', content: 'do the thing' },
      { role: 'assistant', content: 'done: nothing to report' },
      { role: 'user', content: CONTROL },
    ]
    const call = () => handleChatCompletions({ body: { model: 'smart', messages: msgs }, outpostMgr: mgr, options: { identity: 'spin-idle', sessionKey: 'sess-idle', log: () => {} } })
    let last = ''
    for (let i = 1; i <= 3; i++) {
      const res = await call()
      assert.equal(res.status, 200)
      last = (await res.json()).choices[0].message.content
    }
    const callsBefore = upstreamCalls
    const absorbed = await call()
    assert.equal(absorbed.status, 200)
    assert.equal((await absorbed.json()).choices[0].message.content, last)
    assert.equal(upstreamCalls, callsBefore, 'the absorbed turn must not call Quick')
    // …but a run that never ends still escalates, so a real loop is not hidden forever.
    let escalated = 0
    for (let i = 0; i < SPIN_ABSORB_MAX + 3; i++) {
      const res = await call()
      if (res.status === 502) { escalated = i + 1; break }
      await res.text()
    }
    assert.ok(escalated > 0, 'absorption must eventually give up')
  } finally { await f.close() }
})
