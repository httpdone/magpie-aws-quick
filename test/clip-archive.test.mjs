// Clip archive — unit tests.
//
// The archive is opt-in (options.clipArchive): the dropped blocks are the
// user's own content, so writing them to disk has to be a choice.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  clipDir, clipBody, writeClip, pruneClips, renderIndex, renderNote, hasLocalReadTool,
  archiveOversizedBlock, NOTE_CAP, MAX_ATTACH_BYTES,
} from '../lib/archive.mjs'
import { renderTranscript, renderDelta } from '../lib/translate.mjs'

const block = (role, text, name) => ({ role, text, ...(name ? { name } : {}) })
const tmp = () => mkdtempSync(path.join(tmpdir(), 'quick-clip-'))

test('writeClip keeps the full text and prunes to the newest N files', () => {
  const dir = tmp()
  try {
    const dropped = [block('user', 'do v19'), block('tool', 'x'.repeat(4000), 'exec_command'), block('assistant', 'done')]
    const w = writeClip(dropped, { threadId: 'abc', dir, keep: 2 })
    assert.ok(w.file.endsWith('.md'))
    const body = readFileSync(w.file, 'utf8')
    assert.match(body, /clipped conversation/)
    assert.match(body, /thread: abc/)
    assert.match(body, /tool exec_command/)
    assert.equal(body.includes('x'.repeat(4000)), true, 'dropped tool output must survive at full length')
    assert.equal(w.bytes, Buffer.byteLength(w.content))

    writeClip(dropped, { threadId: 'abc', dir, keep: 2 })
    writeClip(dropped, { threadId: 'abc', dir, keep: 2 })
    assert.equal(readdirSync(clipDir(dir)).filter((f) => f.endsWith('.md')).length, 2)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('writeClip never overwrites an earlier clip of the same thread', () => {
  const dir = tmp()
  try {
    const at = new Date('2026-12-07T04:05:06Z')
    const a = writeClip([block('user', 'one')], { threadId: 'same', dir, at })
    const b = writeClip([block('user', 'two')], { threadId: 'same', dir, at })
    assert.notEqual(a.file, b.file)
    assert.match(readFileSync(a.file, 'utf8'), /one/)
    assert.match(readFileSync(b.file, 'utf8'), /two/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('renderIndex is newest-last, capped, and counts what it skipped', () => {
  const blocks = Array.from({ length: 60 }, (_, i) => block(i % 2 ? 'assistant' : 'user', `message number ${i} ${'y'.repeat(40)}`))
  const { text, shown, skipped } = renderIndex(blocks, { maxBytes: 600 })
  assert.ok(Buffer.byteLength(text) <= 700)
  assert.ok(shown > 0 && skipped > 0)
  assert.match(text, /message number 59/)
  assert.match(text, /older, in the file below/)
  assert.equal(text.includes('message number 0'), false)
})

test('renderNote stays inside the reserved budget and always carries the pointer', () => {
  const blocks = Array.from({ length: 200 }, (_, i) => block('tool', `result ${i} ${'z'.repeat(200)}`, 'exec_command'))
  const note = renderNote({ blocks, file: '/tmp/x/clip.md', remotePath: '/data/s3files/u/s/workspace/attached_files/clip.md' })
  assert.ok(Buffer.byteLength(note) <= NOTE_CAP, `note ${Buffer.byteLength(note)} > ${NOTE_CAP}`)
  assert.match(note, /200 earlier message\(s\) omitted/)
  assert.match(note, /\/tmp\/x\/clip\.md/)
  assert.match(note, /attached_files\/clip\.md/)
  assert.match(note, /not discarded/)
  assert.match(note, /misdirected/)
})

test('renderNote keeps working when nothing could be written', () => {
  const note = renderNote({ blocks: [block('user', 'hi')], file: '', remotePath: '' })
  assert.match(note, /1 earlier message\(s\) omitted/)
  assert.doesNotMatch(note, /Full text on disk/)
})

test('hasLocalReadTool sees a shell or reader in the tool list', () => {
  assert.equal(hasLocalReadTool([{ type: 'function', function: { name: 'exec_command' } }]), true)
  assert.equal(hasLocalReadTool([{ function: { name: 'read_file' } }]), true)
  assert.equal(hasLocalReadTool([{ function: { name: 'mcp__fs__cat' } }]), true)
  // Writing tools do not imply the model can read anything back.
  assert.equal(hasLocalReadTool([{ function: { name: 'apply_patch' } }]), false)
  assert.equal(hasLocalReadTool([{ function: { name: 'web_search' } }, { function: { name: 'weather' } }]), false)
  assert.equal(hasLocalReadTool([]), false)
  assert.equal(hasLocalReadTool(undefined), false)
})

test('renderTranscript reports the dropped blocks verbatim, not the shrunk copies', () => {
  const big = 'A'.repeat(20000)
  const messages = [
    { role: 'user', content: 'start the v19 build' },
    { role: 'tool', name: 'exec_command', content: big },
    ...Array.from({ length: 8 }, (_, i) => ({ role: 'assistant', content: `step ${i} ` + 'B'.repeat(1500) })),
    { role: 'user', content: 'continue' },
  ]
  const stats = {}
  const text = renderTranscript(messages, '', { maxBytes: 5000, stats, collectDropped: true })
  assert.ok(stats.droppedBlocks?.length, 'a tight budget must report dropped blocks')
  assert.ok(stats.historyTrimmed)
  assert.match(text, /\d+ earlier message\(s\) omitted/)
  for (const b of stats.droppedBlocks) {
    assert.ok(['user', 'assistant', 'tool'].includes(b.role))
    assert.equal(typeof b.text, 'string')
  }
  // The archive keeps the original tool output, not fitBlocks' squeeze.
  assert.ok(stats.droppedBlocks.some((b) => b.role === 'tool' && b.text.length === 20000), 'raw tool text must be kept')
})

test('renderTranscript keeps the dropped blocks out of the way unless asked', () => {
  const messages = [
    { role: 'user', content: 'start' },
    ...Array.from({ length: 8 }, (_, i) => ({ role: 'assistant', content: `step ${i} ` + 'B'.repeat(1500) })),
    { role: 'user', content: 'continue' },
  ]
  const stats = {}
  renderTranscript(messages, '', { maxBytes: 5000, stats })
  assert.equal(stats.droppedBlocks, undefined, 'the default path must not carry the raw dropped text')
  assert.ok(stats.historyTrimmed)
})

test('renderTranscript reports nothing when the whole transcript fits', () => {
  const stats = {}
  renderTranscript([{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }, { role: 'user', content: 'again' }], '', { maxBytes: 60000, stats, collectDropped: true })
  assert.equal(stats.droppedBlocks, undefined)
})

test('clipBody labels the header with counts and sizes', () => {
  const out = clipBody([block('user', 'x'.repeat(2048)), block('tool', 'y', 'Read')], { threadId: 't1', at: new Date('2026-12-07T00:00:00Z') })
  assert.match(out, /dropped: 2 message\(s\), 2\.0KB/)
  assert.match(out, /tool Read/)
  assert.ok(out.length > 2048)
})

test('attachment ceiling is the protocol one', () => {
  assert.equal(MAX_ATTACH_BYTES, 3 * 1024 * 1024)
})

test('the note names the helper it wants used', () => {
  const note = renderNote({
    blocks: [block('user', 'hi')],
    file: '/tmp/clip.md',
    tools: ['exec_command', 'read_file'],
  })
  assert.match(note, /`exec_command` or `read_file`/)
  assert.match(note, /sed -n '1,400p' \/tmp\/clip\.md/)
  assert.match(note, /cannot reach it/)
  // Never longer than the reserve the handler withholds.
  assert.ok(Buffer.byteLength(note) <= NOTE_CAP)
})

test('renderNote shows the archive path with forward slashes', () => {
  const note = renderNote({ blocks: [block('assistant', 'x')], file: 'C:\\Users\\me\\threads\\t.md', tools: ['Read'] })
  assert.ok(note.includes('Full text on disk: C:/Users/me/threads/t.md'))
  assert.ok(!note.includes('\\'), 'no backslash may reach a JSON tool request')
})

// --- single oversized block archiving (archiveOversizedBlock + the `archive` option) ---

test('archiveOversizedBlock writes the full text and returns a head+tail preview within cap', () => {
  const dir = tmp()
  try {
    const big = 'H'.repeat(5000) + 'MIDDLE' + 'T'.repeat(5000)
    const out = archiveOversizedBlock(big, { cap: 800, kind: 'tool', threadId: 'abc', dir, tools: ['exec_command'] })
    assert.ok(Buffer.byteLength(out) <= 800, `preview ${Buffer.byteLength(out)} > 800`)
    assert.match(out, /archived verbatim: 10006B/)
    const file = out.match(/Full text on disk: (\S+)/)[1]
    assert.ok(existsSync(file))
    const body = readFileSync(file, 'utf8')
    assert.ok(body.includes(big), 'the full oversized text must be archived verbatim')
    assert.ok(out.startsWith('H'.repeat(10)), 'the preview keeps the head')
    assert.ok(out.endsWith('T'.repeat(10)), 'the preview keeps the tail')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('archiveOversizedBlock dedupes identical content via the caller-supplied cache', () => {
  const dir = tmp()
  try {
    const cache = new Map()
    const big = 'Q'.repeat(9000)
    const a = archiveOversizedBlock(big, { cap: 500, threadId: 't', dir, cache })
    const b = archiveOversizedBlock(big, { cap: 500, threadId: 't', dir, cache })
    const fileA = a.match(/Full text on disk: (\S+)/)[1]
    const fileB = b.match(/Full text on disk: (\S+)/)[1]
    assert.equal(fileA, fileB, 'the same content must not be written twice')
    assert.equal(readdirSync(clipDir(dir)).filter((f) => f.endsWith('.md')).length, 1)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('archiveOversizedBlock still fits a cap too small for the pointer, by falling back to a plain head cut', () => {
  const dir = tmp()
  try {
    const out = archiveOversizedBlock('Z'.repeat(5000), { cap: 100, threadId: 't', dir })
    assert.ok(Buffer.byteLength(out) <= 100)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('archiveOversizedBlock accepts raw tool-definition objects and names the reader tool, never "[object Object]"', () => {
  const dir = tmp()
  try {
    const toolObjs = [
      { type: 'function', function: { name: 'exec_command', description: 'run a shell command' } },
      { type: 'function', function: { name: 'write_file', description: 'write a file' } },
    ]
    const out = archiveOversizedBlock('Q'.repeat(5000), { cap: 800, kind: 'tool', threadId: 't-objtools', dir, tools: toolObjs, cache: new Map() })
    assert.ok(!out.includes('[object Object]'), 'raw tool-definition objects must not be stringified directly')
    assert.match(out, /`exec_command`/, 'the note must name the reader tool by its actual name')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('archiveOversizedBlock still names the tool when `tools` is already a plain name list', () => {
  const dir = tmp()
  try {
    const out = archiveOversizedBlock('Q'.repeat(5000), { cap: 800, kind: 'tool', threadId: 't-strtools', dir, tools: ['read_file'], cache: new Map() })
    assert.match(out, /`read_file`/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('archiveOversizedBlock never splits a surrogate pair at the preview boundary (no U+FFFD, stays within cap)', () => {
  const dir = tmp()
  try {
    // U+1D11E (MUSICAL SYMBOL G CLEF) is a surrogate pair in UTF-16 and
    // 4 bytes in UTF-8 — a cut between the two halves would produce a lone surrogate.
    const big = '\u{1D11E}'.repeat(5000)
    for (const cap of [200, 377, 512, 900, 1500, 3001]) {
      const out = archiveOversizedBlock(big, { cap, kind: 'tool', threadId: 't-surrogate', dir, tools: ['exec_command'], cache: new Map() })
      assert.ok(Buffer.byteLength(out) <= cap, `preview ${Buffer.byteLength(out)} > cap ${cap}`)
      assert.equal(Buffer.from(out, 'utf8').toString('utf8'), out, `cap ${cap} produced a lone surrogate`)
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('renderTranscript archives a single oversized FRESH tool result instead of hard-truncating it, when archive is enabled', () => {
  const dir = tmp()
  try {
    const big = 'A'.repeat(30000)
    const messages = [
      { role: 'user', content: 'start' },
      { role: 'assistant', content: 'calling the tool' },
      { role: 'tool', name: 'exec_command', content: big },
      { role: 'user', content: 'continue' },
    ]
    const stats = {}
    const text = renderTranscript(messages, '', { stats, archive: { threadId: 't1', dir, tools: ['exec_command'], cache: new Map() } })
    assert.match(text, /archived verbatim/)
    assert.match(text, /Full text on disk: /)
    const file = text.match(/Full text on disk: (\S+)/)[1]
    assert.ok(readFileSync(file, 'utf8').includes(big), 'the full tool result must be on disk')
    assert.ok(stats.historyTrimmed)
    assert.match(text, /A{10,}/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('renderTranscript leaves a STALE oversized tool result alone (squeezed, not archived)', () => {
  const dir = tmp()
  try {
    const big = 'S'.repeat(30000)
    const messages = [
      { role: 'user', content: 'start' },
      { role: 'tool', name: 'exec_command', content: big },
      { role: 'assistant', content: 'done with that one' },
      { role: 'user', content: 'continue' },
    ]
    const text = renderTranscript(messages, '', { stats: {}, archive: { threadId: 't1', dir, tools: ['exec_command'], cache: new Map() } })
    assert.doesNotMatch(text, /archived verbatim/, 'a stale tool result keeps the ordinary squeeze, not the archive')
    const threadsDir = path.join(dir, 'threads')
    assert.equal(existsSync(threadsDir) ? readdirSync(threadsDir).length : 0, 0)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('renderTranscript archives a single oversized user turn, when archive is enabled', () => {
  const dir = tmp()
  try {
    const big = 'U'.repeat(30000)
    const messages = [{ role: 'user', content: 'start' }, { role: 'assistant', content: 'ok' }, { role: 'user', content: big }]
    const text = renderTranscript(messages, '', { maxBytes: 40000, stats: {}, archive: { threadId: 't2', dir, tools: ['read_file'], cache: new Map() } })
    assert.match(text, /archived verbatim/)
    const file = text.match(/Full text on disk: (\S+)/)[1]
    assert.ok(readFileSync(file, 'utf8').includes(big))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('renderDelta archives a single oversized tool result the same way', () => {
  const dir = tmp()
  try {
    const big = 'D'.repeat(30000)
    const delta = [{ role: 'assistant', content: 'calling it' }, { role: 'tool', name: 'exec_command', content: big }, { role: 'user', content: 'continue' }]
    const text = renderDelta(delta, { stats: {}, archive: { threadId: 't3', dir, tools: ['exec_command'], cache: new Map() } })
    assert.match(text, /archived verbatim/)
    const file = text.match(/Full text on disk: (\S+)/)[1]
    assert.ok(readFileSync(file, 'utf8').includes(big))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('renderDelta archives a single oversized user message the same way', () => {
  const dir = tmp()
  try {
    const big = 'M'.repeat(30000)
    const delta = [{ role: 'user', content: big }]
    const text = renderDelta(delta, { maxBytes: 40000, stats: {}, archive: { threadId: 't4', dir, tools: ['read_file'], cache: new Map() } })
    assert.match(text, /archived verbatim/)
    const file = text.match(/Full text on disk: (\S+)/)[1]
    assert.ok(readFileSync(file, 'utf8').includes(big))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('renderTranscript and renderDelta behave exactly as before when archive is omitted', () => {
  const big = 'N'.repeat(30000)
  const messages = [{ role: 'user', content: 'start' }, { role: 'assistant', content: 'calling it' }, { role: 'tool', name: 'exec_command', content: big }, { role: 'user', content: 'continue' }]
  const text = renderTranscript(messages, '', { stats: {} })
  assert.doesNotMatch(text, /archived verbatim/)
  assert.doesNotMatch(text, /Full text on disk/)
  const deltaText = renderDelta([{ role: 'user', content: big }], { stats: {} })
  assert.doesNotMatch(deltaText, /archived verbatim/)
})
