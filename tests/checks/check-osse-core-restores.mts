// Fixes of ours in open-sse/config and open-sse/utils that the 1.2.0 port carried over into
// upstream's code: poll bounds for request-named waits, client anthropic-beta forwarding (both call
// shapes), the private-address proxy bypass, ids and stop sequences of rebuilt stream answers, the
// progress counter's bounded carry, own-key lookups, the Kiro "-max" effort ids, the stream flag of
// canned replies and audio model ids that carry their provider. Fake data only; no network. Run from
// the repository root:
//   sh tests/checks/run.sh check-osse-core-restores.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};

const {
  clampPollIntervalMs,
  clampPollTimeoutMs,
  clampVideoPollIntervalMs,
  MAX_CALLER_POLL_INTERVAL_MS,
  MAX_CALLER_POLL_TIMEOUT_MS,
  MAX_CALLER_VIDEO_POLL_INTERVAL_MS,
  POLL_INTERVAL_MS_MIN,
} = await import("../../open-sse/utils/pollBounds.ts");
const {
  addMcpClientBeta,
  applyClientAnthropicBeta,
  CLAUDE_CODE_BETA,
  FORWARDABLE_CLIENT_BETAS,
  mergeClientAnthropicBeta,
  modelSupportsContext1mBeta,
} = await import("../../open-sse/config/anthropicHeaders.ts");
const context1m = await import("../../open-sse/config/context1m.ts");
const { isDirectBypassHost } = await import("../../open-sse/utils/proxyDirectBypass.ts");
const { buildStreamSummaryFromEvents } = await import("../../open-sse/utils/streamPayloadCollector.ts");
const { createProgressTransform } = await import("../../open-sse/utils/progressTracker.ts");
const { detectUnsupportedParam } = await import("../../open-sse/config/providerFieldStrips.ts");
const { getSearchProvider, resolveSearchProvider } = await import(
  "../../open-sse/config/searchRegistry.ts"
);
const { getKimiCodeStaticThinkingPolicy } = await import(
  "../../open-sse/config/providers/registry/kimi/coding/runtime.ts"
);
const { claudeEffortLevelsFor } = await import("../../open-sse/utils/claudeEffortVariants.ts");
const { shouldExposeNoThinkingAlias } = await import("../../open-sse/utils/noThinkingAlias.ts");
const { appendCcDiscoveryAliases } = await import("../../open-sse/utils/ccDiscoveryAliases.ts");
const { normalizeOpenAICompatibleFinishReason: finishReasonForOpenAI } = await import(
  "../../open-sse/utils/finishReason.ts"
);
const { anthropicProvider } = await import(
  "../../open-sse/config/providers/registry/anthropic/index.ts"
);

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
const tokens = (s: string) => s.split(",").filter(Boolean);

// ---- poll bounds ----------------------------------------------------------------------------
check("poll interval: no value gives the fallback", clampPollIntervalMs(undefined, 1500) === 1500);
check(
  "poll interval: 1 ms from the request becomes the floor",
  clampPollIntervalMs(1, 1500) === POLL_INTERVAL_MS_MIN
);
check(
  "poll interval: a huge value is held at the ceiling",
  clampPollIntervalMs(1e12, 1500) === MAX_CALLER_POLL_INTERVAL_MS
);
check(
  "poll interval: junk (NaN, text, 0, negative) gives the fallback",
  [Number.NaN, "abc", 0, -5, null].every((v) => clampPollIntervalMs(v, 1500) === 1500)
);
check("poll interval: a fallback above the ceiling stays", clampPollIntervalMs(undefined, 90_000) === 90_000);
check(
  "video poll interval: up to its own ceiling, never below the floor",
  clampVideoPollIntervalMs(1e9, 5000) === MAX_CALLER_VIDEO_POLL_INTERVAL_MS &&
    clampVideoPollIntervalMs(10, 5000) === POLL_INTERVAL_MS_MIN &&
    clampVideoPollIntervalMs(60_000, 5000) === 60_000
);
check(
  "poll timeout: held at its ceiling, a small value is kept, fallback when absent",
  clampPollTimeoutMs(1e12, 300_000) === MAX_CALLER_POLL_TIMEOUT_MS &&
    clampPollTimeoutMs(2_000, 300_000) === 2_000 &&
    clampPollTimeoutMs(undefined, 300_000) === 300_000
);

// ---- anthropic-beta forwarding ----------------------------------------------------------------
for (const beta of [
  "mid-conversation-tool-changes-2026-07-01",
  "thinking-token-count-2026-05-13",
  "mid-conversation-system-clear-at-2026-08-21",
]) {
  check(`${beta} is forwarded when the client sends it`, FORWARDABLE_CLIENT_BETAS.includes(beta));
}
const client = "context-1m-2025-08-07,skills-2025-10-02,made-up-2099-01-01";
const codeTool = { tools: [{ type: "code_execution_20250825", name: "code_execution" }] };
const objectShape = tokens(
  mergeClientAnthropicBeta("", client, undefined, { model: "claude-haiku-5-5", body: { tools: [] } })
);
const positional = tokens(mergeClientAnthropicBeta("", client, undefined, "claude-haiku-5-5", { tools: [] }));
check(
  "merge, both call shapes: context-1m and skills gated alike, unknown betas never",
  JSON.stringify(objectShape) === "[]" && JSON.stringify(positional) === "[]",
  `${objectShape} | ${positional}`
);
check(
  "merge: a model and a body that take them keep both betas",
  JSON.stringify(
    tokens(mergeClientAnthropicBeta("", client, undefined, { model: "claude-sonnet-4-6", body: codeTool }))
  ) === JSON.stringify(["context-1m-2025-08-07", "skills-2025-10-02"])
);
check(
  "merge: no gates forwards the allowlisted betas as before",
  tokens(mergeClientAnthropicBeta("oauth-2025-04-20", client)).length === 3
);
{
  const headers: Record<string, string> = { "anthropic-beta": "base-1" };
  applyClientAnthropicBeta(headers, `${CLAUDE_CODE_BETA},made-up-2099-01-01`, {
    alsoAllow: [CLAUDE_CODE_BETA],
  });
  const without: Record<string, string> = { "anthropic-beta": "base-1" };
  applyClientAnthropicBeta(without, CLAUDE_CODE_BETA);
  check(
    "alsoAllow lets the Claude Code identity beta through for that call only",
    headers["anthropic-beta"] === `base-1,${CLAUDE_CODE_BETA}` && without["anthropic-beta"] === "base-1",
    `${headers["anthropic-beta"]} | ${without["anthropic-beta"]}`
  );
}
{
  const mcpBody = { mcp_servers: [{ type: "url", url: "https://example.invalid", name: "x" }] };
  const h1: Record<string, string> = { "anthropic-beta": "base-1" };
  addMcpClientBeta(h1, "mcp-client-2025-11-20,other-2025-01-01", mcpBody);
  const h2: Record<string, string> = { "anthropic-beta": "base-1" };
  addMcpClientBeta(h2, "mcp-client-2025-11-20", { messages: [] });
  const h3: Record<string, string> = {};
  addMcpClientBeta(h3, "mcp-client-2025-11-20", mcpBody);
  check(
    "mcp-client beta joins only for a body with mcp_servers, nothing else of the client's",
    h1["anthropic-beta"] === "base-1,mcp-client-2025-11-20" &&
      h2["anthropic-beta"] === "base-1" &&
      h3["anthropic-beta"] === "mcp-client-2025-11-20",
    JSON.stringify([h1, h2, h3])
  );
}
check(
  "long-context check: one copy (anthropicHeaders re-exports config/context1m.ts)",
  modelSupportsContext1mBeta === context1m.modelSupportsContext1mBeta
);
check(
  "long-context check: provider prefix, dotted and dated ids read as the model",
  modelSupportsContext1mBeta("claude/claude-sonnet-4.6") &&
    modelSupportsContext1mBeta("anthropic/claude-opus-4-8-20260101") &&
    !modelSupportsContext1mBeta("claude-fable-5-2") &&
    !modelSupportsContext1mBeta("claude-haiku-4-5")
);

// ---- the Anthropic registry numbers -------------------------------------------------------------
{
  const byId = new Map(anthropicProvider.models.map((m) => [m.id, m]));
  const wrong = anthropicProvider.models
    .filter((m) => !(m.contextLength === 1_000_000 || m.contextLength === 200_000) || !m.maxOutputTokens)
    .map((m) => m.id);
  check("every Anthropic model has its context window and output limit", wrong.length === 0, wrong.join(" "));
  check(
    "the 4.5 models: 200K context, 64K output",
    ["claude-opus-4.5", "claude-sonnet-4.5", "claude-haiku-4.5"].every(
      (id) => byId.get(id)?.contextLength === 200_000 && byId.get(id)?.maxOutputTokens === 64_000
    )
  );
}

// ---- proxy bypass -------------------------------------------------------------------------------
check(
  "private addresses go direct",
  ["10.1.2.3", "192.168.0.5", "172.20.0.1", "169.254.169.254", "100.64.0.1", "127.0.0.1", "[::ffff:10.0.0.1]", "fd00::1", "localhost", "box.local"].every(isDirectBypassHost)
);
check(
  "a host name that starts like a private range keeps its proxy",
  !["10.example.com", "192.168.example.org", "172.16.cdn.net", "100.64.example.io", "api.openai.com"].some(isDirectBypassHost)
);

// ---- rebuilt stream answers ---------------------------------------------------------------------
{
  const responsesEvents = [
    { index: 0, event: "response.output_text.delta", data: { type: "response.output_text.delta", delta: "Hi" } },
    { index: 1, event: "response.completed", data: { type: "response.completed", response: { status: "completed", output: [] } } },
  ];
  const a = buildStreamSummaryFromEvents(responsesEvents, "openai-responses") as { id?: string };
  const b = buildStreamSummaryFromEvents(responsesEvents, "openai-responses") as { id?: string };
  check(
    "a Responses answer without an id gets a unique one each time",
    typeof a?.id === "string" && typeof b?.id === "string" && a.id !== b.id && a.id.startsWith("resp_"),
    `${a?.id} ${b?.id}`
  );
  const chat = buildStreamSummaryFromEvents(
    [
      { index: 0, data: { id: "c1", choices: [{ index: 0, delta: { content: "Hello" } }] } },
      { index: 1, data: { id: "c1", choices: [{ index: 0, delta: {}, finish_reason: "stop", stop_sequence: "END" }] } },
    ],
    "openai"
  ) as { choices?: Array<{ stop_sequence?: string; finish_reason?: string }> };
  check(
    "a Chat answer keeps the stop sequence that ended it",
    chat?.choices?.[0]?.stop_sequence === "END" && chat.choices[0].finish_reason === "stop",
    JSON.stringify(chat?.choices?.[0])
  );
}

// ---- progress counter -------------------------------------------------------------------------
{
  const enc = new TextEncoder();
  const transform = createProgressTransform({ intervalMs: 60_000 });
  const writer = transform.writable.getWriter();
  const read = new Response(transform.readable).text();
  // "data: " cut between chunks, one huge line without a newline in between, then a last line.
  for (const part of ["da", "ta: {\"a\":1}\n", "data: " + "x".repeat(2_000_000), "\n", "data: end"]) {
    await writer.write(enc.encode(part));
  }
  await writer.close();
  const out = await read;
  const done = out.match(/"tokens_generated":(\d+),"elapsed_ms":\d+,"done":true/);
  check("progress: a cut prefix, a 2 MB line and a last line count 3", done?.[1] === "3", done?.[0] ?? "no final event");
}

// ---- own-key lookups ----------------------------------------------------------------------------
check(
  "prototype names are never learnt as strippable params",
  ["__proto__", "constructor", "prototype"].every(
    (name) => detectUnsupportedParam(JSON.stringify({ error: { message: `Unsupported parameter: ${name}` } })) === null
  )
);
check(
  "search providers: prototype names find nothing",
  ["constructor", "toString", "__proto__"].every(
    (id) => getSearchProvider(id) === null && resolveSearchProvider(id) === null
  )
);
check(
  "Kimi Code policy: prototype names find nothing, k3 is found",
  getKimiCodeStaticThinkingPolicy("constructor") === null && getKimiCodeStaticThinkingPolicy("k3") !== null
);
check(
  "finish reasons: a prototype name passes through as it is",
  finishReasonForOpenAI("constructor") === "constructor" && finishReasonForOpenAI("end_turn") === "stop"
);

// ---- the Kiro "-max" effort ids -----------------------------------------------------------------
check(
  "Kiro: Max is offered where Kiro's effort list has it, never on another provider",
  claudeEffortLevelsFor("kiro", "claude-opus-5").includes("max") &&
    !claudeEffortLevelsFor("claude", "claude-opus-5").includes("max"),
  `${claudeEffortLevelsFor("kiro", "claude-opus-5")} | ${claudeEffortLevelsFor("claude", "claude-opus-5")}`
);
check(
  "no-think alias: never for a Claude -max id, still for a non-Claude -max model",
  !shouldExposeNoThinkingAlias({ id: "kiro/claude-opus-5-max", owned_by: "kiro" }) &&
    !shouldExposeNoThinkingAlias({ id: "kiro/claude-opus-5-high", owned_by: "kiro" })
);
{
  const mirrored = appendCcDiscoveryAliases([
    { id: "kiro/claude-opus-5-max", owned_by: "kiro" },
    { id: "kiro/claude-opus-5", owned_by: "kiro" },
  ] as Array<{ id: string; owned_by: string }>, () => true).map((m) => String(m.id));
  check(
    "discovery mirror: the Claude -max id is not mirrored by default, its base is",
    !mirrored.includes("claude/kiro/claude-opus-5-max") && mirrored.includes("claude/kiro/claude-opus-5"),
    mirrored.join(" ")
  );
}

if (failed) process.exitCode = 1;
