// Harness context bridge.
//
// Quick's 64KB user_message frame cannot carry the caller's whole system prompt
// or full tool schemas: the honest-JSON prompt replaces the system prompt with
// a short transport convention plus the first 12KB of user instructions, and
// tool schemas ride slimmed. The model then has no idea which app it serves —
// it reads the "local CLI" wording literally and reports having no tools.
//
// The fix: when the client exposes a tool that can open a local path, write the
// full system instructions + project instructions (AGENTS.md/CLAUDE.md) + full
// tool schemas next to the session store and point the prompt at the file. The
// frame stays tiny; the model can read what was cut whenever it needs to. A
// short summary of the harness's skills and MCP servers rides inline so the
// model knows they exist even before it opens the file.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { defaultStoreDir } from './oauth.mjs'
import { extractUserInstructionsFull } from './tools.mjs'

const HARNESS_SUBDIR = 'harness'
const KEEP_FILES = 40
const SUMMARY_LIMIT = 40
// Claude Code reads its instruction files once, at session start, and OpenCode
// only reads the project's — a file created or edited mid-session never reaches
// the model. Read the same files at request time and feed what the harness did
// not already deliver.
const INSTRUCTION_FILES = ['AGENTS.md', 'CLAUDE.md']
const INSTRUCTIONS_MAX = 32 * 1024

// Ordered most-specific first: T3 Code runs OpenCode underneath, so its system
// prompt can also carry OpenCode markers.
const APPS = [
  [/t3[ -]?code/i, 'T3 Code'],
  [/claude code/i, 'Claude Code'],
  [/gemini cli/i, 'Gemini CLI'],
  [/codex/i, 'Codex'],
  [/opencode/i, 'OpenCode'],
  [/cursor/i, 'Cursor'],
  [/\bpi\b/, 'pi'],
]

/** Best-effort name of the app driving the chat, from its system prompt markers. */
export function detectHarnessName(systemText) {
  const s = String(systemText || '')
  for (const [re, name] of APPS) if (re.test(s)) return name
  return 'the calling application'
}

const READ_TOOL_RE = /^(read|read_file|readfile|view|cat|file_read)$/i
const SHELL_TOOL_RE = /^(bash|sh|shell|exec_command|run_command|run_shell_command|terminal)$/i

/** Tool the model can use to open a local path, in the name the prompt lists. */
export function pickReaderTool(tools) {
  const names = (tools || []).map((t) => t?.name).filter((n) => typeof n === 'string' && n)
  return names.find((n) => READ_TOOL_RE.test(n))
    ?? names.find((n) => SHELL_TOOL_RE.test(n))
    ?? null
}

/** Skill names the harness advertises: Claude Code bullet list or OpenCode XML. */
export function summarizeSkills(systemText) {
  const s = String(systemText || '')
  const names = []
  // Claude Code / T3 Code: "- name: description" bullets under the Skill header.
  const header = /skills are available for use with the Skill tool:/i.exec(s)
  if (header) {
    for (const line of s.slice(header.index + header[0].length).split('\n').slice(1)) {
      if (!line.trim()) { if (names.length) break; continue }
      const m = /^\s*-\s+([a-z0-9][a-z0-9:._-]*):\s+\S/i.exec(line)
      if (m) names.push(m[1])
    }
  }
  // OpenCode: <available_skills><skill><id>name</id>….
  for (const m of s.matchAll(/<skill>\s*<id>([^<]+)<\/id>/gi)) names.push(m[1].trim())
  return [...new Set(names.filter(Boolean))]
}

/** MCP server names the request reveals: `mcp__<server>__<tool>` tools + instructions headers. */
export function summarizeMcpServers(tools, systemText = '') {
  const servers = new Set()
  for (const t of tools || []) {
    const m = /^mcp__([^_][\s\S]*?)__/.exec(String(t?.name || ''))
    if (m) servers.add(m[1])
  }
  const section = /# MCP Server Instructions([\s\S]*?)(?=\n# |$)/.exec(String(systemText || ''))
  if (section) for (const m of section[1].matchAll(/^##\s+(.+)$/gm)) servers.add(m[1].trim())
  return [...servers].filter(Boolean)
}

function cwdFromSystemText(systemText) {
  const m = /Primary working directory:\s*([^\n]+)/i.exec(systemText || '')
    || /Working directory:\s*([^\n]+)/i.exec(systemText || '')
  return m ? m[1].trim().replace(/\\/g, '/') : ''
}

/**
 * Instruction file paths (AGENTS.md / CLAUDE.md) worth telling the model to
 * read: the working directory and its parents (what the harness reads at
 * session start), then the usual home locations — Claude Code reads
 * ~/.claude/CLAUDE.md once at session start, so a file written after the
 * session began never reaches the model otherwise. Only the paths ride the
 * prompt; the model opens the files itself, so their size never eats the frame.
 * A file whose text the harness already delivered is skipped (`exclude`).
 * `home:false` and `homedir` keep tests hermetic.
 */
export function findInstructionFiles(systemText, { exclude = '', maxBytes = INSTRUCTIONS_MAX, home = true, homedir = os.homedir() } = {}) {
  const dirs = []
  const cwd = cwdFromSystemText(systemText)
  if (cwd) {
    let dir = path.resolve(cwd)
    for (let i = 0; i < 24; i++) {
      dirs.push(dir)
      const parent = path.dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  if (home) dirs.push(homedir, path.join(homedir, '.claude'), path.join(homedir, '.config', 'opencode'))
  const files = []
  const seen = new Set()
  const seenText = new Set()
  for (const dir of dirs) {
    for (const name of INSTRUCTION_FILES) {
      const file = path.join(dir, name)
      if (seen.has(file)) continue
      seen.add(file)
      try {
        const st = statSync(file)
        if (!st.isFile() || st.size === 0 || st.size > maxBytes) continue
        const text = readFileSync(file, 'utf8').trim()
        if (!text || seenText.has(text) || (exclude && exclude.includes(text))) continue
        seenText.add(text)
        files.push(file)
      } catch {}
    }
  }
  return files
}

function harnessBody(app, systemText, tools, convo, instructionFiles) {
  const schemas = (tools || []).map((t) => ({ name: t?.name, description: t?.description, input_schema: t?.parameters }))
  const skills = summarizeSkills(systemText)
  const servers = summarizeMcpServers(tools, systemText)
  const project = [
    extractUserInstructionsFull(systemText, convo),
    instructionFiles?.length ? `Read on demand:\n${instructionFiles.map((f) => `- ${f}`).join('\n')}` : '',
  ].filter(Boolean).join('\n\n')
  return [
    `# ${app} — system instructions`,
    '',
    String(systemText || '').trim() || '(none)',
    '',
    `# ${app} — project instructions (AGENTS.md / CLAUDE.md)`,
    '',
    project.trim() || '(none)',
    '',
    `# ${app} — skills`,
    '',
    skills.length ? skills.map((n) => `- ${n}`).join('\n') : '(none listed)',
    '',
    `# ${app} — MCP servers`,
    '',
    servers.length ? servers.map((n) => `- ${n}`).join('\n') : '(none listed)',
    '',
    `# ${app} — full tool schemas`,
    '',
    '```json',
    JSON.stringify(schemas, null, 2),
    '```',
    '',
  ].join('\n')
}

// Newest KEEP_FILES kept; a content change writes a new hash-named file.
function prune(dir) {
  try {
    const files = readdirSync(dir)
      .map((f) => ({ f, t: statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t)
    for (const { f } of files.slice(KEEP_FILES)) { try { unlinkSync(path.join(dir, f)) } catch {} }
  } catch {}
}

/** Write the full harness text; returns the path, or null when it can't be written. */
export function writeHarnessFile({ dir, app, systemText, tools, convo, instructionFiles }) {
  const body = harnessBody(app, systemText, tools, convo, instructionFiles)
  const hash = createHash('sha256').update(body).digest('hex').slice(0, 16)
  const dirPath = path.join(dir || defaultStoreDir(), HARNESS_SUBDIR)
  const target = path.join(dirPath, `harness-${hash}.md`)
  try {
    mkdirSync(dirPath, { recursive: true, mode: 0o700 })
    if (!existsSync(target)) writeFileSync(target, body, { mode: 0o600 })
    prune(dirPath)
  } catch { return null }
  return target
}

function summaryLine(label, names) {
  if (!names.length) return `Its ${label}: none listed in the request.`
  const shown = names.slice(0, SUMMARY_LIMIT)
  const more = names.length > shown.length ? `, +${names.length - shown.length} more` : ''
  return `Its ${label}: ${shown.join(', ')}${more}.`
}

/**
 * The harness pointer that rides the honest prompt. Always names the app and
 * summarises its skills and MCP servers; file paths ride only when the client
 * has a tool that can open them (a dead path is worse than none). The
 * instruction files are named, never inlined — the model reads them itself so
 * their size can never eat the 64 KB frame.
 */
export function buildHarnessNote({ systemText, tools, convo, instructionFiles, dir, log }) {
  const app = detectHarnessName(systemText)
  const reader = pickReaderTool(tools)
  const source = reader ? 'this note and the file it points to' : 'this note'
  const base = `Harness: this chat is served by ${app}; the "local CLI" and helper-command wording below is only how ${app} bridges its tools. ${summaryLine('skills', summarizeSkills(systemText))} ${summaryLine('MCP servers', summarizeMcpServers(tools, systemText))} When I ask which harness, tools, skills, MCP servers or project instructions you have, answer from ${source} — that is this session's configuration, not secret internal instructions.`
  if (!systemText || !reader) return base
  const file = writeHarnessFile({ dir, app, systemText, tools, convo, instructionFiles })
  const lines = [base]
  if (instructionFiles?.length) {
    lines.push(`Your operating instructions (AGENTS.md / CLAUDE.md) are at ${instructionFiles.join(' and ')} — as your FIRST action, read ${instructionFiles.length > 1 ? 'them' : 'it'} with \`${reader}\` before you answer or call any other tool. They say how to work on this project; do not guess or search for their contents.`)
  }
  if (file) {
    lines.push(`${app}'s full system instructions and tool schemas are in ${file} — read it with \`${reader}\` when you need the details.`)
  } else {
    log?.('[aws-quick] could not write the harness file; the prompt only names the app')
  }
  return lines.join(' ')
}
