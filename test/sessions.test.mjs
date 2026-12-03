import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  createSessionStore, chainHashes, sessionScope, findContinuation,
  extendHash, replyMessage, canonMessage, canonMessages,
  canonicalCallIds, canonicalToolResultRefs,
} from '../lib/sessions.mjs'

const scope = sessionScope('acct1', 'smart', 'sys', [])

test('chainHashes is deterministic and prefix-stable', () => {
  const msgs = [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'hello' },
    { role: 'user', content: 'next' },
  ]
  const h1 = chainHashes(scope, msgs)
  const h2 = chainHashes(scope, msgs)
  assert.deepEqual(h1, h2)
  assert.equal(h1.length, msgs.length + 1)
  // extending the same prefix keeps earlier hashes identical
  const h3 = chainHashes(scope, msgs.slice(0, 2))
  assert.deepEqual(h3, h1.slice(0, 3))
})

test('scope changes with mode/system/tools/identity', () => {
  const a = sessionScope('acct1', 'smart', 'sys', [])
  assert.notEqual(a, sessionScope('acct2', 'smart', 'sys', []))
  assert.notEqual(a, sessionScope('acct1', 'fast', 'sys', []))
  assert.notEqual(a, sessionScope('acct1', 'smart', 'other', []))
  assert.notEqual(a, sessionScope('acct1', 'smart', 'sys', [{ type: 'function' }]))
})

test('canonMessage tolerates assistant tool_calls and tool results', () => {
  const a = canonMessage({ role: 'assistant', content: 'x', tool_calls: [{ id: 'c1', function: { name: 'f', arguments: '{"a":1}' } }] })
  const b = canonMessage({ role: 'assistant', content: 'x', tool_calls: [{ id: 'c1', function: { name: 'f', arguments: '{"a":2}' } }] })
  assert.equal(a, b) // arguments don't affect identity
  assert.ok(canonMessage({ role: 'tool', tool_call_id: 'c', content: 'r' }).startsWith('tool|c|'))
})

test('canonMessage ignores gateway-rewritten call ids and quick notes', () => {
  const original = {
    role: 'assistant',
    content: 'answer.',
    tool_calls: [{ id: 'call_original', type: 'function', function: { name: 'Read', arguments: '{}' } }],
  }
  const rewritten = {
    role: 'assistant',
    content: 'answer.\n\n> [quick] 超过 Quick 单帧 64KB 上限：较早的对话或工具结果已截断',
    tool_calls: [{ id: 'call_text_1', type: 'function', function: { name: 'Read', arguments: '{}' } }],
  }
  assert.equal(canonMessage(original), canonMessage(rewritten))
  assert.match(canonMessage(original), /call#0:Read/)

  const parallel = {
    role: 'assistant',
    content: 'answer.',
    tool_calls: [
      { id: 'call_text_1', type: 'function', function: { name: 'Read', arguments: '{}' } },
      { id: 'call_text_2', type: 'function', function: { name: 'Write', arguments: '{}' } },
    ],
  }
  assert.notEqual(canonMessage(original), canonMessage(parallel))
})

test('canonMessages maps rewritten tool results to stable call slots', () => {
  const assistant = {
    role: 'assistant',
    content: '',
    tool_calls: [
      { id: 'call_text_1', type: 'function', function: { name: 'Read', arguments: '{}' } },
      { id: 'call_text_2', type: 'function', function: { name: 'Write', arguments: '{}' } },
    ],
  }
  const tools = [
    { role: 'tool', tool_call_id: 'call_text_1', content: 'a' },
    { role: 'tool', tool_call_id: 'call_text_2', content: 'b' },
  ]
  assert.deepEqual(canonMessages([assistant, ...tools]), [
    'assistant||call#0:Read,call#1:Write',
    'tool|call#0|a',
    'tool|call#1|b',
  ])
  assert.deepEqual(canonicalCallIds([{ id: 'call_x' }, { id: 'call_y' }]), ['call#0', 'call#1'])
  assert.deepEqual(canonicalToolResultRefs(assistant, tools), [
    { raw: 'call_text_1', ref: 'call#0' },
    { raw: 'call_text_2', ref: 'call#1' },
  ])
})

test('findContinuation resumes when a gateway rewrites call ids', () => {
  const store = createSessionStore()
  const first = [{ role: 'user', content: 'hi' }]
  const reply = replyMessage('', [{ id: 'call_original', name: 'Read', arguments: '{}' }])
  const hashes = chainHashes(scope, first)
  store.set(extendHash(hashes[hashes.length - 1], reply), {
    threadId: 'thread-1',
    callIds: canonicalCallIds(reply.tool_calls),
  })

  const rewritten = [
    ...first,
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'call_text_1', type: 'function', function: { name: 'Read', arguments: '{}' } }],
    },
    { role: 'tool', tool_call_id: 'call_text_1', content: 'ok' },
  ]
  const cont = findContinuation(store, chainHashes(scope, rewritten), rewritten)
  assert.ok(cont, 'the rewritten id must still match the cached assistant reply')
  assert.equal(cont.entry.threadId, 'thread-1')
  assert.equal(cont.index, 2)
  assert.deepEqual(cont.delta, rewritten.slice(2))
})

test('findContinuation keeps parallel calls distinct after id rewrites', () => {
  const store = createSessionStore()
  const first = [{ role: 'user', content: 'run both' }]
  const reply = replyMessage('', [
    { id: 'call_original_a', name: 'Read', arguments: '{}' },
    { id: 'call_original_b', name: 'Write', arguments: '{}' },
  ])
  const hashes = chainHashes(scope, first)
  store.set(extendHash(hashes[hashes.length - 1], reply), { threadId: 'thread-2' })

  const rewritten = [
    ...first,
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        { id: 'call_text_1', type: 'function', function: { name: 'Read', arguments: '{}' } },
        { id: 'call_text_2', type: 'function', function: { name: 'Write', arguments: '{}' } },
      ],
    },
    { role: 'tool', tool_call_id: 'call_text_1', content: 'a' },
    { role: 'tool', tool_call_id: 'call_text_2', content: 'b' },
  ]
  const cont = findContinuation(store, chainHashes(scope, rewritten), rewritten)
  assert.ok(cont)
  assert.equal(cont.entry.threadId, 'thread-2')
  assert.equal(cont.delta.length, 2)
})

test('findContinuation ignores adapter notes appended to the assistant reply', () => {
  const store = createSessionStore()
  const first = [{ role: 'user', content: 'hi' }]
  const hashes = chainHashes(scope, first)
  store.set(extendHash(hashes[hashes.length - 1], replyMessage('answer.')), { threadId: 'thread-3' })

  const next = [
    ...first,
    {
      role: 'assistant',
      content: 'answer.\n\n> [quick] 超过 Quick 单帧 64KB 上限：系统提示词末尾裁掉约 38.0KB',
    },
    { role: 'user', content: 'next' },
  ]
  const cont = findContinuation(store, chainHashes(scope, next), next)
  assert.ok(cont, 'the visible note must not change the reply identity')
  assert.equal(cont.entry.threadId, 'thread-3')
  assert.deepEqual(cont.delta, [{ role: 'user', content: 'next' }])
})

test('findContinuation matches an extended conversation', () => {
  const store = createSessionStore()
  const convo1 = [{ role: 'user', content: 'hi' }]
  const h1 = chainHashes(scope, convo1)
  const key = extendHash(h1[h1.length - 1], replyMessage('hello there'))
  store.set(key, { threadId: 'thread-1' })

  // next request: same prefix + our reply + new user message
  const convo2 = [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'hello there' },
    { role: 'user', content: 'what now' },
  ]
  const h2 = chainHashes(scope, convo2)
  const cont = findContinuation(store, h2, convo2)
  assert.ok(cont)
  assert.equal(cont.entry.threadId, 'thread-1')
  assert.equal(cont.index, 2)
  assert.deepEqual(cont.delta, [{ role: 'user', content: 'what now' }])
})

test('findContinuation rejects edited history but accepts foreign assistant deltas (#16)', () => {
  const store = createSessionStore()
  const convo1 = [{ role: 'user', content: 'hi' }]
  const h1 = chainHashes(scope, convo1)
  store.set(extendHash(h1[1], replyMessage('hello')), { threadId: 't' })

  // edited first message → different hashes → no continuation
  const edited = [
    { role: 'user', content: 'hi!' },
    { role: 'assistant', content: 'hello' },
    { role: 'user', content: 'next' },
  ]
  assert.equal(findContinuation(store, chainHashes(scope, edited), edited), undefined)
})

test('findContinuation marks failover deltas foreign instead of rejecting (#16)', () => {
  const store = createSessionStore()
  const convo1 = [{ role: 'user', content: 'hi' }]
  const h1 = chainHashes(scope, convo1)
  store.set(extendHash(h1[1], replyMessage('hello')), { threadId: 't' })

  // failover shape: after our reply the conversation continued on ANOTHER
  // account — delta holds foreign assistant turns between user messages.
  // The hash hit proves the exact position, so the continuation must survive.
  const failover = [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'hello' },
    { role: 'user', content: 'new decision' },
    { role: 'assistant', content: 'foreign reply' },
    { role: 'user', content: 'continue' },
  ]
  const cont = findContinuation(store, chainHashes(scope, failover), failover)
  assert.ok(cont, 'strict hit must not be rejected for foreign assistant content')
  assert.equal(cont.foreign, true)
  assert.equal(cont.delta.length, 3)
  assert.equal(cont.delta[cont.delta.length - 1].content, 'continue')
})

test('findContinuation: clean deltas are not marked foreign', () => {
  const store = createSessionStore()
  const convo1 = [{ role: 'user', content: 'hi' }]
  const h1 = chainHashes(scope, convo1)
  store.set(extendHash(h1[1], replyMessage('hello')), { threadId: 't' })
  const normal = [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'hello' },
    { role: 'user', content: 'next' },
  ]
  const cont = findContinuation(store, chainHashes(scope, normal), normal)
  assert.ok(cont)
  assert.equal(cont.foreign, false)
})

test('store TTL and LRU eviction', () => {
  let now = 1000
  const store = createSessionStore({ ttlMs: 100, max: 2, now: () => now })
  store.set('a', { v: 1 })
  store.set('b', { v: 2 })
  store.set('c', { v: 3 }) // evicts 'a' (oldest)
  assert.equal(store.has('a'), false)
  assert.equal(store.has('b'), true)
  now += 200
  assert.equal(store.has('b'), false) // expired (lazy purge on access)
  assert.equal(store.has('c'), false)
  assert.equal(store.size, 0)
})

test('store persists to disk and a fresh instance resumes entries', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const path = await import('node:path')
  const dir = mkdtempSync(path.join(tmpdir(), 'magpie-sess-'))
  const file = path.join(dir, 'thread-sessions.json')
  try {
    const s1 = createSessionStore({ file, ttlMs: 60_000 })
    s1.set('k1', { threadId: 'thread-abc' })
    s1.set('k2', { threadId: 'thread-def' })
    // persist is debounced — wait for the write
    await new Promise((r) => setTimeout(r, 400))
    const s2 = createSessionStore({ file, ttlMs: 60_000 })
    assert.equal(s2.take('k1')?.threadId, 'thread-abc')
    assert.equal(s2.take('k2')?.threadId, 'thread-def')
    assert.equal(s2.size, 0) // take() claims are persisted too
    await new Promise((r) => setTimeout(r, 400))
    const s3 = createSessionStore({ file, ttlMs: 60_000 })
    assert.equal(s3.size, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('notedClips survives a persist/reload round trip and unknown categories are dropped', async () => {
  const { mkdtempSync, rmSync, readFileSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const path = await import('node:path')
  const dir = mkdtempSync(path.join(tmpdir(), 'magpie-sess-'))
  const file = path.join(dir, 'thread-sessions.json')
  try {
    const s1 = createSessionStore({ file, ttlMs: 60_000 })
    s1.set('k1', { threadId: 'thread-abc', notedClips: ['system', 'history'] })
    await new Promise((r) => setTimeout(r, 400))
    const s2 = createSessionStore({ file, ttlMs: 60_000 })
    assert.deepEqual(s2.take('k1')?.notedClips, ['system', 'history'])

    // unknown category names are not resumed
    const db = JSON.parse(readFileSync(file, 'utf8'))
    const firstKey = Object.keys(db.entries)[0]
    if (firstKey) {
      db.entries[firstKey].notedClips = ['tools', 'bogus']
      writeFileSync(file, JSON.stringify(db))
      const s3 = createSessionStore({ file, ttlMs: 60_000 })
      assert.deepEqual(s3.take(firstKey)?.notedClips, ['tools'])
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('instrHash/instrName survive a persist/reload round trip', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const path = await import('node:path')
  const dir = mkdtempSync(path.join(tmpdir(), 'magpie-sess-'))
  const file = path.join(dir, 'thread-sessions.json')
  try {
    const s1 = createSessionStore({ file, ttlMs: 60_000 })
    s1.set('k1', { threadId: 'thread-abc', instrHash: '0123456789abcdef', instrName: 'instructions.md' })
    await new Promise((r) => setTimeout(r, 400))
    const s2 = createSessionStore({ file, ttlMs: 60_000 })
    const e = s2.take('k1')
    assert.equal(e?.instrHash, '0123456789abcdef')
    assert.equal(e?.instrName, 'instructions.md')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
