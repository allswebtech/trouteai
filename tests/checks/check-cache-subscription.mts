// The prompt cache on a Claude subscription, turn after turn. Claude Code's own shape is sent
// three times through the subscription way: a conversation with thinking blocks and a tool loop
// (thinking, text, tool_use; then the tool_result), one turn more each time, with the moving
// cache mark on the newest user block. The service caches the prompt up to each cache mark
// (tools, then system, then messages, the marks themselves left out); every earlier mark's
// prefix must come back byte for byte in the next turn, and the client's earlier turns (also
// the text beside a signed thinking block) must reach the service as the client wrote them.
// In-process, fetch is replaced: no server, no network. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-cache-subscription.mts
import { POST as messagesPost } from "../../src/app/api/v1/messages/route.ts";
import { createProviderConnection } from "../../src/lib/db/providers.ts";
import { createApiKey } from "../../src/lib/db/apiKeys.ts";

// The /v1 routes check the client's key themselves (an in-process call has no authz proxy
// in front), so the requests carry a real key of the throwaway database.
process.env.API_KEY_SECRET ||= "fake-check-secret-0000000000000000";
const CLIENT_KEY = ((await createApiKey("check client", "check-machine")) as { key: string }).key;

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const withoutMark = (block: Record<string, unknown>) => {
  const { cache_control, ...rest } = block;
  return JSON.stringify(rest);
};

// The prompt as the service reads it, cut into segments; `mark` where a cache mark sits.
function segments(body: any): Array<{ text: string; mark: boolean }> {
  const out: Array<{ text: string; mark: boolean }> = [];
  for (const t of body.tools || []) out.push({ text: withoutMark(t), mark: !!t.cache_control });
  const system = typeof body.system === "string" ? [{ type: "text", text: body.system }] : body.system;
  for (const b of system || []) {
    // The billing line carries a per-request value by design; the service does not cache it.
    if (/^x-anthropic-billing-header:/.test(String(b.text || ""))) continue;
    out.push({ text: withoutMark(b), mark: !!b.cache_control });
  }
  for (const m of body.messages || []) {
    out.push({ text: `<${m.role}>`, mark: false });
    const content = typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content;
    for (const b of content || []) out.push({ text: withoutMark(b), mark: !!b.cache_control });
  }
  return out;
}

let sent: any[] = [];
globalThis.fetch = (async (input: unknown, init: { body?: string } = {}) => {
  const url = String(input instanceof Request ? input.url : input);
  if (!url.startsWith("https://api.anthropic.com/") || !/\/v1\/messages/.test(url)) {
    return new Response("{}", { status: 404 });
  }
  const body = JSON.parse(String(init.body || "{}"));
  sent.push(body);
  const ev = (type: string, data: object) =>
    `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  const usage = { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1 };
  const sse =
    ev("message_start", {
      message: { id: "msg_fake_c", type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage },
    }) +
    ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } }) +
    ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: "OK" } }) +
    ev("content_block_stop", { index: 0 }) +
    ev("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }) +
    ev("message_stop", {});
  return new Response(sse, { headers: { "content-type": "text/event-stream" } });
}) as never;

await createProviderConnection({
  provider: "claude",
  authType: "oauth",
  name: "subscription",
  email: "subscriber@example.invalid",
  accessToken: "sk-ant-oat01-fake-token-cache",
  refreshToken: "sk-ant-ort01-fake-refresh-cache",
  expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  providerSpecificData: { cliUserID: "e".repeat(64), accountUUID: "00000000-0000-4000-8000-0000000000bb" },
  isActive: true,
});

const SESSION = "22222222-2222-4222-8222-222222222222";
const headers = {
  accept: "application/json",
  "content-type": "application/json",
  "user-agent": "claude-cli/2.1.333 (external, cli)",
  "x-app": "cli",
  "anthropic-version": "2023-06-01",
  "anthropic-beta": "claude-code-20250219,interleaved-thinking-2025-05-14,context-management-2025-06-27,prompt-caching-scope-2026-01-05,effort-2025-11-24",
  "x-claude-code-session-id": SESSION,
  authorization: `Bearer ${CLIENT_KEY}`,
};

const tools = [
  { name: "Bash", description: "Runs a command; the cursor and copilot are words here.", input_schema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } },
  { name: "Read", description: "Reads a file.", input_schema: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] } },
];

function turn(steps: number) {
  const messages: any[] = [
    { role: "user", content: [{ type: "text", text: "<system-reminder>ctx</system-reminder>" }, { type: "text", text: "The patch was declined. Fix the cursor bug." }] },
  ];
  for (let n = 1; n <= steps; n++) {
    messages.push({
      role: "assistant",
      content: [
        { type: "thinking", thinking: `Step ${n}: look at the cursor.`, signature: `c2lnLWNhY2hlLX${n}` },
        { type: "text", text: `Reading the cursor code, step ${n}.` },
        { type: "tool_use", id: `toolu_c${n}`, name: n % 2 ? "Read" : "Bash", input: n % 2 ? { file_path: "src/editor.ts" } : { command: "npm test" } },
      ],
    });
    messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: `toolu_c${n}`, content: `output ${n}` }] });
  }
  const last = messages[messages.length - 1].content;
  last[last.length - 1] = { ...last[last.length - 1], cache_control: { type: "ephemeral" } };
  return {
    model: "claude/claude-opus-5-5",
    max_tokens: 64000,
    stream: true,
    system: [
      { type: "text", text: "x-anthropic-billing-header: cc_version=2.1.333.abc; cc_entrypoint=cli;" },
      { type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude.", cache_control: { type: "ephemeral" } },
      { type: "text", text: "Long rules about the editor.", cache_control: { type: "ephemeral" } },
    ],
    tools,
    messages,
    metadata: { user_id: JSON.stringify({ device_id: "c".repeat(64), account_uuid: "", session_id: SESSION }) },
    thinking: { type: "adaptive" },
    context_management: { edits: [{ type: "clear_thinking_20251015", keep: "all" }] },
    output_config: { effort: "high" },
  };
}

const noMarks = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(noMarks);
  if (v && typeof v === "object") {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as object)) if (k !== "cache_control") o[k] = noMarks(x);
    return o;
  }
  return v;
};

let prev: any = null;
for (let steps = 0; steps <= 2; steps++) {
  sent = [];
  const body = turn(steps);
  const res = await messagesPost(
    new Request("http://localhost/v1/messages", { method: "POST", headers, body: JSON.stringify(body) }),
    {}
  );
  await res.text();
  const up = sent[0];
  if (!up) {
    check(`turn ${steps + 1}: reaches the service`, false, String(res.status));
    continue;
  }
  check(
    `turn ${steps + 1}: the client's messages reach the service as written (marks aside)`,
    JSON.stringify(noMarks(body.messages)) === JSON.stringify(noMarks(up.messages))
  );
  check(
    `turn ${steps + 1}: there is a cache mark in the messages`,
    (up.messages || []).some(
      (m: any) => Array.isArray(m.content) && m.content.some((b: any) => b?.cache_control)
    )
  );
  if (prev) {
    const a = segments(prev);
    const b = segments(up);
    const broken: number[] = [];
    let prefixA = "";
    let prefixB = "";
    for (let i = 0; i < a.length; i++) {
      prefixA += a[i].text + "\n";
      prefixB += (b[i]?.text ?? "") + "\n";
      if (a[i].mark && prefixA !== prefixB) broken.push(i);
    }
    check(
      `turn ${steps + 1}: the prompt before every cache mark of turn ${steps} comes back byte for byte`,
      broken.length === 0 && a.some((s) => s.mark),
      broken.length ? `mark at segment ${broken.join(",")}` : ""
    );
  }
  prev = up;
}

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
