// Harness context bridge.
//
// Quick's 64KB user_message frame cannot carry the caller's whole system prompt
// or full tool schemas: the honest-JSON prompt replaces the system prompt with
// a short transport convention plus the first 12KB of user instructions, and
// tool schemas ride slimmed. The model then has no idea which app it serves —
// it reads the "local CLI" wording literally and reports having no tools.
//
// The fix: when the client exposes a tool that can open a local path, write the
// full system instructions + full tool schemas next to the session store and
// point the prompt at the file in two lines. The frame stays tiny; the model can
// read what was cut whenever it needs to.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { defaultStoreDir } from './oauth.mjs'

const HARNESS_SUBDIR = 'harness'
const KEEP_FILES = 40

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

function harnessBody(app, systemText, tools) {
  const schemas = (tools || []).map((t) => ({ name: t?.name, description: t?.description, input_schema: t?.parameters }))
  return [
    `# ${app} — system instructions`,
    '',
    String(systemText || '').trim() || '(none)',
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
export function writeHarnessFile({ dir, app, systemText, tools }) {
  const body = harnessBody(app, systemText, tools)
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

/**
 * The two-line harness pointer that rides the honest prompt. Always names the
 * app; the file path rides only when it was written AND the client has a tool
 * that can open it (a dead path is worse than none).
 */
export function buildHarnessNote({ systemText, tools, dir, log }) {
  const app = detectHarnessName(systemText)
  const base = `Harness: this chat is served by ${app}; the "local CLI" and helper-command wording below is only how ${app} bridges its tools.`
  const reader = pickReaderTool(tools)
  if (!systemText || !reader) return base
  const file = writeHarnessFile({ dir, app, systemText, tools })
  if (!file) {
    log?.('[aws-quick] could not write the harness file; the prompt only names the app')
    return base
  }
  return `${base} ${app}'s full system instructions and tool schemas are in ${file} — read it with \`${reader}\` when you need to know which tools exist, or how this environment expects you to work.`
}
