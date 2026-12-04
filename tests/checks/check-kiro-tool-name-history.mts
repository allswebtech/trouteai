// Kiro takes tool names of at most 64 characters: a longer one is shortened in the tool list
// (sanitizeKiroTools) and comes back to the client whole. The next turn's history then carries
// the whole name again, and must reach Kiro as the tool list of the same payload names that tool,
// or the model sees a call to a tool that is not in its list (measured on the real service: the
// request is accepted, but the model doubts the tool's result). For a Claude client on the direct
// path, an OpenAI-format client, and a Claude client with TROUTEAI_KIRO_CLAUDE_DIRECT=0; and for a
// history that already holds the shortened name (a session whose client got it back, as before
// 1.1.5). Fake data only; no network. Run from the repository root:
//   sh tests/checks/run.sh check-kiro-tool-name-history.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { initTranslators, translateRequest } = await import("../../open-sse/translator/index.ts");
const { sanitizeKiroTools, kiroToolName } = await import("../../open-sse/utils/kiroSanitizer.ts");
await initTranslators();

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
type Json = Record<string, any>;
const CREDS = { providerSpecificData: { profileArn: "arn:aws:codewhisperer:us-east-1:000000000000:profile/TEST" } };
const M = "claude-sonnet-5";
const LONG = "mcp__a_project_tracker_server__create_or_update_the_issue_with_labels_and_more";
const SHORT = kiroToolName(LONG);
const SCHEMA = { type: "object", properties: { title: { type: "string" } }, required: ["title"] };

/** Turn 2's Kiro payload as chatCore sends it (tool list cleaned and shortened). */
function payload(source: "claude" | "openai", body: Json, switchOff = false): Json {
  if (switchOff) process.env.TROUTEAI_KIRO_CLAUDE_DIRECT = "0";
  else delete process.env.TROUTEAI_KIRO_CLAUDE_DIRECT;
  try {
    const p = translateRequest(source, "kiro", M, structuredClone(body), true, CREDS, "kiro");
    const ctx = p.conversationState.currentMessage.userInputMessage.userInputMessageContext;
    if (ctx?.tools) ctx.tools = sanitizeKiroTools(ctx.tools).tools;
    return JSON.parse(JSON.stringify(p));
  } finally {
    delete process.env.TROUTEAI_KIRO_CLAUDE_DIRECT;
  }
}
const claudeBody = (historyName: string): Json => ({
  model: M,
  max_tokens: 1000,
  tools: [{ name: LONG, description: "Create an issue", input_schema: SCHEMA }],
  messages: [
    { role: "user", content: "open an issue" },
    { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: historyName, input: { title: "bug" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "issue 7 created" }] },
    { role: "assistant", content: "Created issue 7." },
    { role: "user", content: "now close it" },
  ],
});
const openaiBody = (historyName: string): Json => ({
  model: M,
  tools: [{ type: "function", function: { name: LONG, description: "Create an issue", parameters: SCHEMA } }],
  messages: [
    { role: "user", content: "open an issue" },
    { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: historyName, arguments: '{"title":"bug"}' } }] },
    { role: "tool", tool_call_id: "call_1", content: "issue 7 created" },
    { role: "assistant", content: "Created issue 7." },
    { role: "user", content: "now close it" },
  ],
});

for (const [kind, historyName] of [["the whole name", LONG], ["the shortened name (an older session)", SHORT]] as const) {
  const cases: Array<[string, Json]> = [
    ["Claude client, direct path", payload("claude", claudeBody(historyName))],
    ["OpenAI-format client", payload("openai", openaiBody(historyName))],
    ["Claude client, switch off", payload("claude", claudeBody(historyName), true)],
  ];
  for (const [name, p] of cases) {
    const list = (p.conversationState.currentMessage.userInputMessage.userInputMessageContext?.tools || []).map((t: Json) => t.toolSpecification.name);
    const used = p.conversationState.history.flatMap((h: Json) => (h.assistantResponseMessage?.toolUses || []).map((u: Json) => u.name));
    check(
      `${name}, history with ${kind}: every tool use in the history is named as in the tool list`,
      used.length === 1 && used.every((n: string) => list.includes(n)) && list.every((n: string) => n.length <= 64),
      `list ${list.join(",")} | history ${used.join(",")}`
    );
  }
}

process.stdout.write(failed ? `${failed} failed\n` : "all passed\n");
process.exit(failed ? 1 : 0);
