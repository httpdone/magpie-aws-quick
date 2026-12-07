// End-to-end: a conversation too large for one 60KB frame must reach the model
// with an archive pointer instead of a bare "N omitted" line.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { startFakeQuick } from './helpers/fake-quick.mjs'
import { handleChatCompletions } from '../lib/handler.mjs'

let fake
let outpostMgr
let clipRoot

before(async () => {
  clipRoot = mkdtempSync(path.join(tmpdir(), 'quick-clips-'))
  process.env.MAGPIE_QUICK_CLIP_DIR = clipRoot
  fake = await startFakeQuick({})
  const outpost = {
    outpostId: async () => 'outpost-test-1',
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

after(async () => {
  await fake?.close()
  delete process.env.MAGPIE_QUICK_CLIP_DIR
  rmSync(clipRoot, { recursive: true, force: true })
})

const history = () => ([
  { role: 'user', content: 'build a passing v19 and verify it before committing' },
  ...Array.from({ length: 15 }, (_, i) => ({ role: 'assistant', content: `step ${i}: ` + 'D'.repeat(4000) })),
  { role: 'user', content: 'continue' },
])

const tools = [{ type: 'function', function: { name: 'exec_command', description: 'run', parameters: { type: 'object', properties: { cmd: { type: 'string' } } } } }]

test('an over-budget transcript carries the archive note and leaves a file', async () => {
  fake.state.userMessages.length = 0
  const res = await handleChatCompletions({
    body: { model: 'smart', messages: history(), tools },
    outpostMgr,
    options: { toolConvention: 'json', identity: 'clip-test' },
  })
  await res.text()

  const sent = fake.state.userMessages[0].payload
  assert.ok(sent, 'a user_message must have been sent')
  assert.match(sent.text, /earlier message\(s\) omitted for transport size/)
  assert.match(sent.text, /Full text on disk: /)
  assert.match(sent.text, /not treat this conversation as new or misdirected/i)
  assert.equal(sent.text.includes('earlier message(s) omitted]'), false, 'bare marker must be replaced')

  const file = sent.text.match(/Full text on disk: (.+)/)[1].trim()
  assert.ok(existsSync(file), `archive file missing: ${file}`)
  const body = readFileSync(file, 'utf8')
  assert.match(body, /clipped conversation/)
  assert.ok(body.includes('D'.repeat(4000)), 'dropped turns are archived verbatim')
  assert.equal(sent.attachments, undefined, 'a shell tool makes the path enough — nothing is uploaded')
})

test('the frame stays inside the transport budget', async () => {
  fake.state.userMessages.length = 0
  const res = await handleChatCompletions({
    body: { model: 'smart', messages: history(), tools },
    outpostMgr,
    options: { toolConvention: 'json', identity: 'clip-test' },
  })
  await res.text()
  const sent = fake.state.userMessages[0].payload
  assert.ok(Buffer.byteLength(sent.text) < 60 * 1024, `frame is ${Buffer.byteLength(sent.text)} bytes`)
})

test('with client tools the prompt never offers "no device" as an excuse', async () => {
  fake.state.userMessages.length = 0
  // OAuth / Credential-Manager accounts are direct backends: no outpost, so
  // Quick's built-in device tools really cannot run — and that used to be
  // phrased as "this session has no connected device", which the model echoed
  // back as "I have no device, I cannot read that file".
  const directMgr = {
    ensure: async () => ({
      outpostId: async () => 'outpost-test-1',
      direct: true,
      session: async () => ({
        ws_host: fake.wsHost, id_token: 'test-token', actor_arn: 'arn:test',
        provider: 'social', aws_account_id: '123456789012',
        usable_until: Math.floor(Date.now() / 1000) + 600,
      }),
    }),
  }
  const res = await handleChatCompletions({
    body: { model: 'smart', messages: history(), tools },
    outpostMgr: directMgr,
    options: { toolConvention: 'json', identity: 'clip-test' },
  })
  await res.text()
  const sent = fake.state.userMessages[0].payload
  const prompt = `${sent.custom_prompt || ''}\n${sent.system_prompt || ''}`
  assert.doesNotMatch(prompt, /has no connected device/i)
  assert.match(prompt, /Never reply that you have no device/i)
  assert.match(sent.text, /Do not answer that you cannot reach it or that you have no device/i)
})
