import test from 'node:test'
import assert from 'node:assert/strict'
import { hostControlKinds, liftHostControl } from '../lib/translate.mjs'

const GOAL = '<codex_internal_context source="goal">\nContinue working toward the active thread goal.\n</codex_internal_context>'
const HB = '<heartbeat_instructions>## Heartbeats\n\nOrient yourself, be proactive.\n</heartbeat_instructions>\n<heartbeat>\n  <automation_id>arun-2</automation_id>\n  <saved_task>继续推进 node20 迁移</saved_task>\n</heartbeat>'

test('recognises pure host-control messages', () => {
  assert.deepEqual(hostControlKinds(GOAL), ['codex_internal_context'])
  assert.deepEqual(hostControlKinds(HB), ['heartbeat_instructions', 'heartbeat'])
  assert.deepEqual(hostControlKinds('<turn_aborted>\nThe previous turn was interrupted.\n</turn_aborted>'), ['turn_aborted'])
})

test('leaves user text alone', () => {
  assert.equal(hostControlKinds('帮我把 build target 改成 node20'), null)
  assert.equal(hostControlKinds(`${GOAL}\n帮我跑一下测试`), null)
  assert.equal(hostControlKinds('<system-reminder>hi</system-reminder>'), null)
  assert.equal(hostControlKinds(''), null)
})

test('lifts the trailing control turn out of the user channel', () => {
  const msgs = [
    { role: 'user', content: '帮我把 build target 改成 node20' },
    { role: 'assistant', content: '好的，我先看 package.json。' },
    { role: 'user', content: GOAL },
    { role: 'user', content: HB },
  ]
  const { messages, controls } = liftHostControl(msgs)
  assert.equal(controls.length, 2)
  assert.match(controls[0].body, /Continue working toward the active thread goal/)
  assert.doesNotMatch(controls[0].body, /<codex_internal_context/)
  assert.match(controls[1].body, /arun-2/)
  assert.match(messages.at(-1).content, /scheduled this turn: heartbeat_instructions, heartbeat/)
  // history before the trailing run is untouched
  assert.equal(messages[0].content, '帮我把 build target 改成 node20')
  assert.equal(msgs.at(-1).content, HB)
})

test('a real user message in the same turn disables lifting', () => {
  const msgs = [{ role: 'user', content: `${GOAL}\n顺便跑一下测试` }]
  const { messages, controls } = liftHostControl(msgs)
  assert.equal(controls.length, 0)
  assert.equal(messages[0].content, msgs[0].content)
})

test('the relay note names the tool that holds a missing goal objective', async () => {
  const { hostControlNote } = await import('../lib/translate.mjs')
  const controls = [{ kinds: ['codex_internal_context'], body: '[codex_internal_context source="goal"]\nContinue working toward the active thread goal.' }]
  const withGoal = hostControlNote(controls, [{ name: 'get_goal' }, { name: 'exec_command' }])
  assert.match(withGoal, /call get_goal to read it/)
  assert.match(withGoal, /Continue working toward the active thread goal/)
  const withoutGoal = hostControlNote(controls, [{ name: 'exec_command' }])
  assert.doesNotMatch(withoutGoal, /call .* to read it/)
  assert.equal(hostControlNote([], [{ name: 'get_goal' }]), '')
})
