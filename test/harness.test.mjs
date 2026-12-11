import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { startFakeQuick } from './helpers/fake-quick.mjs'
import { handleChatCompletions } from '../lib/handler.mjs'
import { detectHarnessName, pickReaderTool, summarizeSkills, summarizeMcpServers, readProjectInstructions } from '../lib/harness.mjs'

let fake
let outpostMgr
let storeDir

before(async () => {
  storeDir = mkdtempSync(path.join(tmpdir(), 'harness-test-'))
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
  rmSync(storeDir, { recursive: true, force: true })
})

const fnTool = (name) => ({
  type: 'function',
  function: { name, description: `${name} tool`, parameters: { type: 'object', properties: { file_path: { type: 'string' } } } },
})

const systemText = 'You are Claude Code, Anthropic\'s official CLI.\nSENTINEL_INSTRUCTIONS\nPrimary working directory: /tmp/proj'

test('detectHarnessName: most specific marker wins (T3 Code over OpenCode)', () => {
  assert.equal(detectHarnessName(systemText), 'Claude Code')
  assert.equal(detectHarnessName('You are opencode, an AI assistant.\n<context key="t3-code">'), 'T3 Code')
  assert.equal(detectHarnessName('plain client'), 'the calling application')
})

test('pickReaderTool: prefers a read tool, falls back to a shell, else null', () => {
  assert.equal(pickReaderTool([{ name: 'Grep' }, { name: 'Read' }, { name: 'Bash' }]), 'Read')
  assert.equal(pickReaderTool([{ name: 'exec_command' }]), 'exec_command')
  assert.equal(pickReaderTool([{ name: 'WebSearch' }]), null)
})

test('honest prompt names the harness and points at the full text on disk', async () => {
  const res = await handleChatCompletions({
    body: {
      model: 'smart',
      tools: [fnTool('Read')],
      messages: [{ role: 'system', content: systemText }, { role: 'user', content: 'hi' }],
    },
    outpostMgr,
    options: { identity: 'harness-acct', log: () => {}, sessionDir: storeDir },
  })
  assert.equal(res.status, 200)
  await res.json()
  const p = fake.state.userMessages.at(-1).payload
  assert.match(p.custom_prompt, /Harness: this chat is served by Claude Code/)
  const m = /are in (\S+\.md) — read it with `Read`/.exec(p.custom_prompt)
  assert.ok(m, 'points at a readable harness file')
  const file = m[1]
  assert.ok(file.startsWith(path.join(storeDir, 'harness')), 'written under the store dir')
  assert.ok(existsSync(file), 'harness file exists')
  const body = readFileSync(file, 'utf8')
  assert.ok(body.includes('SENTINEL_INSTRUCTIONS'), 'full system instructions kept')
  assert.ok(body.includes('"Read"'), 'full tool schemas kept')
})

test('a second turn with the same content reuses the same file', async () => {
  const call = () => handleChatCompletions({
    body: {
      model: 'smart',
      tools: [fnTool('Read')],
      messages: [{ role: 'system', content: systemText }, { role: 'user', content: 'again' }],
    },
    outpostMgr,
    options: { identity: 'harness-reuse-acct', log: () => {}, sessionDir: storeDir },
  })
  await (await call()).json()
  const first = /are in (\S+\.md) —/.exec(fake.state.userMessages.at(-1).payload.custom_prompt)[1]
  await (await call()).json()
  const second = /are in (\S+\.md) —/.exec(fake.state.userMessages.at(-1).payload.custom_prompt)[1]
  assert.equal(first, second)
})

test('harnessFiles:false leaves the harness out of the prompt', async () => {
  const res = await handleChatCompletions({
    body: {
      model: 'smart',
      tools: [fnTool('Read')],
      messages: [{ role: 'system', content: systemText }, { role: 'user', content: 'hi' }],
    },
    outpostMgr,
    options: { identity: 'harness-off-acct', log: () => {}, sessionDir: storeDir, harnessFiles: false },
  })
  await res.json()
  assert.ok(!fake.state.userMessages.at(-1).payload.custom_prompt.includes('Harness:'))
})

test('summarizeSkills: Claude bullet list and OpenCode XML both parse', () => {
  const claude = 'The following skills are available for use with the Skill tool:\n\n- build-gtk: Builds graph tools.\n- unity-cli: Controls Unity Editors.\n\nToday'
  assert.deepEqual(summarizeSkills(claude), ['build-gtk', 'unity-cli'])
  const opencode = '<available_skills>\n  <skill>\n    <id>agent-reach</id>\n    <name>agent-reach</name>\n  </skill>\n</available_skills>'
  assert.deepEqual(summarizeSkills(opencode), ['agent-reach'])
})

test('summarizeMcpServers: mcp__ tools and instruction headers', () => {
  const tools = [{ name: 'mcp__t3-code__ci_logs' }, { name: 'mcp__magpie__web-search__web_fetch' }, { name: 'Read' }]
  assert.deepEqual(summarizeMcpServers(tools), ['t3-code', 'magpie'])
  assert.deepEqual(summarizeMcpServers([], '# MCP Server Instructions\n\n## linear\n## magpie\n'), ['linear', 'magpie'])
})

test('prompt summarises skills + MCP servers; file keeps project instructions', async () => {
  const system = `${systemText}\nThe following skills are available for use with the Skill tool:\n\n- probe-skill: does probe things.\n\n# MCP Server Instructions\n\nThe following MCP servers have provided instructions:\n\n## probe-mcp\n`
  const res = await handleChatCompletions({
    body: {
      model: 'smart',
      tools: [fnTool('Read'), fnTool('mcp__probe-mcp__do_thing')],
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: '<system-reminder>\nContents of /tmp/CLAUDE.md (project instructions):\n\nPROJECT_SENTINEL_42\n</system-reminder>\n\nhi' },
      ],
    },
    outpostMgr,
    options: { identity: 'harness-summary-acct', log: () => {}, sessionDir: storeDir },
  })
  assert.equal(res.status, 200)
  await res.json()
  const p = fake.state.userMessages.at(-1).payload.custom_prompt
  assert.match(p, /Its skills: probe-skill\./)
  assert.match(p, /Its MCP servers: probe-mcp\./)
  const file = /are in (\S+\.md) — read it with `Read`/.exec(p)[1]
  const body = readFileSync(file, 'utf8')
  assert.ok(body.includes('PROJECT_SENTINEL_42'), 'project instructions written to the harness file')
  assert.ok(body.includes('probe-skill'), 'skills listed in the harness file')
})

test('readProjectInstructions: reads AGENTS.md/CLAUDE.md from the working directory', () => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'proj-instr-'))
  try {
    writeFileSync(path.join(cwd, 'AGENTS.md'), 'PROJECT_RULE_ALPHA\n')
    writeFileSync(path.join(cwd, 'CLAUDE.md'), 'PROJECT_RULE_BETA\n')
    const text = readProjectInstructions(`You are Claude Code.\nPrimary working directory: ${cwd}`)
    assert.match(text, /PROJECT_RULE_ALPHA/)
    assert.match(text, /PROJECT_RULE_BETA/)
    assert.equal(readProjectInstructions(`Primary working directory: ${cwd}`, { exclude: 'PROJECT_RULE_ALPHA' }).includes('PROJECT_RULE_ALPHA'), false, 'delivered text is not duplicated')
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('harness not delivering AGENTS.md: the prompt carries the file read from disk', async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'proj-live-'))
  try {
    writeFileSync(path.join(cwd, 'AGENTS.md'), 'DISK_SENTINEL_314\n')
    const res = await handleChatCompletions({
      body: {
        model: 'smart',
        tools: [fnTool('Read')],
        messages: [
          { role: 'system', content: `You are Claude Code, Anthropic's official CLI.\nPrimary working directory: ${cwd}` },
          { role: 'user', content: 'hi' },
        ],
      },
      outpostMgr,
      options: { identity: 'harness-disk-acct', log: () => {}, sessionDir: storeDir },
    })
    assert.equal(res.status, 200)
    await res.json()
    const p = fake.state.userMessages.at(-1).payload.custom_prompt
    assert.ok(p.includes('DISK_SENTINEL_314'), 'disk instructions ride the prompt when the harness sends none')
    const file = /are in (\S+\.md) — read it with `Read`/.exec(p)[1]
    assert.ok(readFileSync(file, 'utf8').includes('DISK_SENTINEL_314'), 'and the harness file')
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('no readable client tool: the prompt still names the app, without a file path', async () => {
  const res = await handleChatCompletions({
    body: {
      model: 'smart',
      tools: [fnTool('WebSearch')],
      messages: [{ role: 'system', content: systemText }, { role: 'user', content: 'hi' }],
    },
    outpostMgr,
    options: { identity: 'harness-noreader-acct', log: () => {}, sessionDir: storeDir },
  })
  await res.json()
  const p = fake.state.userMessages.at(-1).payload
  assert.match(p.custom_prompt, /Harness: this chat is served by Claude Code/)
  assert.ok(!p.custom_prompt.includes('harness-'), 'no dead path when nothing can read it')
})
