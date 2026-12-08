// Live check on `smart`: when the frame clips, does the model use the archive
// pointer (call the tool to read the file) instead of answering "I can't reach
// it" or "this is a new conversation"?
//
//   node test/live-clip-smart.mjs
//
// Needs the local proxy running with the archive on:
//   QUICK_CLIP_ARCHIVE=1 node bin/serve.mjs
// and a signed-in Amazon Quick account.

const BASE = process.env.QW_PROXY ?? "http://127.0.0.1:3426"
const TOKEN = process.env.PROXY_TOKEN ?? ""
const MODEL = process.env.QW_MODEL ?? "smart"

const TOOLS = [{
  type: "function",
  function: {
    name: "exec_command",
    description: "Run a shell command on the user's machine and return its output.",
    parameters: {
      type: "object",
      properties: { cmd: { type: "string", description: "the command to run" } },
      required: ["cmd"],
    },
  },
}]

/** A history big enough to overflow one 60KB frame. */
function history(marker) {
  return [
    { role: "user", content: "Start a long investigation and remember the token." },
    ...Array.from({ length: 14 }, (_, i) => ({
      role: "assistant",
      content: `step ${i}: ${"D".repeat(4000)}`,
    })),
    { role: "user", content: `The token is ${marker}. Keep it for the final answer.` },
  ]
}

async function chat(messages) {
  const res = await fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ model: MODEL, messages, tools: TOOLS }),
  })
  return res.json()
}

// A unique marker per run: the proxy reuses a Quick thread when the transcript
// hashes to one it already answered, and a reused thread carries no clipped
// transcript (only the delta) — so the same marker twice would test nothing.
const marker = `ARCHIVE-MARKER-${Date.now().toString(36).toUpperCase()}`
const messages = history(marker)

console.log(`# live clip check on model=${MODEL}`)
const first = await chat(messages)
const msg = first.choices?.[0]?.message ?? {}
console.log("finish_reason:", first.choices?.[0]?.finish_reason)
console.log("content:", JSON.stringify(msg.content ?? "").slice(0, 400))
console.log("tool_calls:", JSON.stringify(msg.tool_calls ?? []).slice(0, 400))

const call = msg.tool_calls?.[0]
if (!call) {
  console.log("\nRESULT: the model did not ask for the archive — it answered instead.")
  process.exit(2)
}

console.log("\n# executing the tool the model asked for:", call.function.name, call.function.arguments)
const cmd = JSON.parse(call.function.arguments || "{}").cmd || ""
const { execSync } = await import("node:child_process")
let out = ""
try {
  out = execSync(cmd, { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 })
} catch (e) {
  out = `ERROR: ${e.message}\n${e.stdout || ""}`
}
console.log("tool output (first 300 chars):", JSON.stringify(out.slice(0, 300)))

messages.push({ role: "assistant", content: null, tool_calls: [call] })
messages.push({ role: "tool", tool_call_id: call.id, name: call.function.name, content: out })

const second = await chat(messages)
const msg2 = second.choices?.[0]?.message ?? {}
console.log("\nfinish_reason:", second.choices?.[0]?.finish_reason)
console.log("final content:", JSON.stringify(msg2.content ?? "").slice(0, 600))

const sawMarker = String(msg2.content ?? "").includes(marker)
const refused = /cannot reach|no device|new conversation|misdirected|do not have access/i.test(
  String(msg2.content ?? "") + String(msg?.content ?? ""),
)
console.log(`\nRESULT: archive content used=${sawMarker} refusal=${refused}`)
process.exit(sawMarker && !refused ? 0 : 1)
