// Claude providers: the beta flags (fast mode for `speed`, no Claude Code identity on a plain API
// key, the opt-in that lets a Claude subscription show summarized thinking), the thinking
// temperature rule, the final-assistant whitespace trim on every Claude-format provider, the
// system sentinel helper's home, and the CCH token of the billing line (checked against bodies
// the real client sent to a loopback listener). Fake keys, offline (fetch is replaced).
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-handoff-executors-services-claude.mts
const write = (line: string) => process.stdout.write(`${line}\n`);
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};

const { selectBetaFlags, stripClaudeSystemPrefixBlocks: fromIdentity } =
  await import("../../open-sse/executors/claudeIdentity.ts");
const { stripClaudeSystemPrefixBlocks: fromBase } =
  await import("../../open-sse/executors/base.ts");
const { ANTHROPIC_BETA_API_KEY, ANTHROPIC_BETA_FULL, ANTHROPIC_BETA_CLAUDE_OAUTH } =
  await import("../../open-sse/config/anthropicHeaders.ts");
const { DefaultExecutor } = await import("../../open-sse/executors/default.ts");
const { enforceThinkingTemperature } =
  await import("../../open-sse/services/claudeCodeConstraints.ts");
const { stripRedactThinkingBetaForVisibleThinking, isClaudeOAuthSummarizedThinkingUnredacted } =
  await import("../../open-sse/executors/base/redactThinkingBeta.ts");
const { signRequestBody } = await import("../../open-sse/services/claudeCodeCCH.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const tokens = (header: string) => new Set(header.split(",").map((v) => v.trim()));
const FAST = "fast-mode-2026-02-01";
const REDACT = "redact-thinking-2026-02-12";
const CC = "claude-code-20250219";
const OAUTH = "oauth-2025-04-20";

// ---- fast mode: the beta goes with a `speed` field, never without one ------------------------
{
  const agent = {
    model: "claude-opus-4-8",
    system: [{ type: "text", text: "s" }],
    tools: [{ name: "t", input_schema: { type: "object" } }],
    messages: [{ role: "user", content: "hi" }],
  };
  for (const speed of ["fast", "standard", 0, false]) {
    check(
      `fast mode: speed ${JSON.stringify(speed)} adds the beta`,
      tokens(selectBetaFlags({ ...agent, speed })).has(FAST)
    );
  }
  check("fast mode: no speed, no beta", !tokens(selectBetaFlags(agent)).has(FAST));
  check(
    "fast mode: speed null, no beta",
    !tokens(selectBetaFlags({ ...agent, speed: null })).has(FAST)
  );
  check(
    "fast mode: a client with its own beta list still gets it (the field needs it)",
    tokens(selectBetaFlags({ ...agent, speed: "fast" }, null, "effort-2025-11-24")).has(FAST)
  );
  check(
    "fast mode: a bare body (no tools, no system) gets it too",
    tokens(selectBetaFlags({ messages: [], speed: "fast" })).has(FAST)
  );
  check("fast mode: no body", !tokens(selectBetaFlags(null)).has(FAST));
}

// ---- plain API key: no Claude Code identity beta --------------------------------------------
{
  const apiKey = tokens(ANTHROPIC_BETA_API_KEY);
  check("API key betas: no Claude Code identity", !apiKey.has(CC));
  check("API key betas: no OAuth beta", !apiKey.has(OAUTH));
  check(
    "API key betas: the working betas stay",
    ["interleaved-thinking-2025-05-14", "context-management-2025-06-27", "effort-2025-11-24"].every(
      (b) => apiKey.has(b)
    )
  );
  for (const [name, set] of [
    ["full", ANTHROPIC_BETA_FULL],
    ["subscription", ANTHROPIC_BETA_CLAUDE_OAUTH],
  ] as const) {
    check(
      `${name} betas keep Claude Code and OAuth`,
      tokens(set).has(CC) && tokens(set).has(OAUTH)
    );
  }
  for (const stream of [true, false]) {
    const headers = new DefaultExecutor("anthropic").buildHeaders(
      { apiKey: "sk-ant-api03-fake-key-0000" } as never,
      stream
    ) as Record<string, string>;
    const beta = Object.entries(headers).find(([k]) => k.toLowerCase() === "anthropic-beta")?.[1];
    check(
      `anthropic provider headers (stream ${stream}): no Claude Code identity`,
      typeof beta === "string" && !tokens(beta).has(CC) && !tokens(beta).has(OAUTH),
      beta
    );
  }
}

{
  const betaOf = (provider: string, clientBeta?: string) => {
    const headers = new DefaultExecutor(provider).buildHeaders(
      { apiKey: "sk-ant-api03-fake-key-0000" } as never,
      true,
      clientBeta ? { "anthropic-beta": clientBeta } : null,
      "claude-sonnet-4-6"
    ) as Record<string, string>;
    return tokens(
      Object.entries(headers).find(([k]) => k.toLowerCase() === "anthropic-beta")?.[1] ?? ""
    );
  };
  check(
    "anthropic provider: Claude Code's own identity beta still goes on",
    betaOf("anthropic", `${CC},effort-2025-11-24`).has(CC)
  );
  check(
    "anthropic provider: a client without it gets none",
    !betaOf("anthropic", "effort-2025-11-24").has(CC)
  );
  check(
    "anthropic provider: the client's OAuth beta is never forwarded",
    !betaOf("anthropic", `${CC},${OAUTH}`).has(OAUTH)
  );
  check(
    "Claude-format relay: the identity beta is not forwarded there",
    !betaOf("anthropic-compatible-test", `${CC},effort-2025-11-24`).has(CC)
  );
}

// ---- thinking temperature: only a sampling value the body carries is pinned ------------------
{
  const run = (body: Record<string, unknown>) => {
    enforceThinkingTemperature(body);
    return body;
  };
  const none = run({ thinking: { type: "enabled", budget_tokens: 2048 } });
  check("temperature: none sent, none added", !("temperature" in none) && !("top_p" in none));
  const adaptive = run({ thinking: { type: "adaptive" } });
  check("temperature: adaptive, none sent, none added", !("temperature" in adaptive));
  const set = run({ thinking: { type: "enabled" }, temperature: 0.4 });
  check("temperature: a sent value becomes 1", set.temperature === 1);
  const topP = run({ thinking: { type: "adaptive" }, top_p: 0.9 });
  check(
    "temperature: a lone top_p pins 1 and drops top_p",
    topP.temperature === 1 && !("top_p" in topP)
  );
  const both = run({ thinking: { type: "enabled" }, temperature: 0.2, top_p: 0.5 });
  check("temperature: both sent, 1 and no top_p", both.temperature === 1 && !("top_p" in both));
  const off = run({ thinking: { type: "disabled" }, temperature: 0.3, top_p: 0.5 });
  check("temperature: thinking off leaves both", off.temperature === 0.3 && off.top_p === 0.5);
  const noThinking = run({ temperature: 0.3 });
  check("temperature: no thinking leaves it", noThinking.temperature === 0.3);
}

// ---- the sentinel helper lives with the identity code; base.ts re-exports the same one -------
check("sentinel helper: base.ts re-exports claudeIdentity's", fromBase === fromIdentity);
{
  const S = "You are Claude Code, Anthropic's official CLI for Claude.";
  const blocks: Array<Record<string, unknown>> = [
    { type: "text", text: "x-anthropic-billing-header: cc_version=1; cch=00000;" },
    { type: "text", text: `${S}\n\nClient rules` },
  ];
  fromIdentity(blocks, S);
  check(
    "sentinel helper: the billing line goes, the client's text stays",
    blocks.length === 1 && blocks[0].text === "Client rules"
  );
}

// ---- summarized thinking on a Claude subscription: opt-in only ------------------------------
{
  const FLAG = "TROUTEAI_CLAUDE_OAUTH_SUMMARIZED_THINKING_UNREDACTED";
  const summarized = {
    messages: [{ role: "user", content: "hi" }],
    thinking: { type: "adaptive", display: "summarized" },
  };
  delete process.env[FLAG];
  check("opt-in off by default", isClaudeOAuthSummarizedThinkingUnredacted() === false);
  check(
    "subscription: redact beta kept by default (wire fingerprint)",
    tokens(selectBetaFlags(summarized)).has(REDACT)
  );
  const oauthHeaders = { "anthropic-beta": `${OAUTH},${REDACT}` };
  check(
    "subscription: the dispatch strip leaves it alone by default",
    !stripRedactThinkingBetaForVisibleThinking({ ...oauthHeaders }, summarized, null, {
      claudeOAuth: true,
    })
  );
  for (const value of ["true", "1", "yes", " TRUE "]) {
    process.env[FLAG] = value;
    check(`opt-in ${JSON.stringify(value)} is on`, isClaudeOAuthSummarizedThinkingUnredacted());
  }
  for (const value of ["false", "0", "", "off"]) {
    process.env[FLAG] = value;
    check(`opt-in ${JSON.stringify(value)} is off`, !isClaudeOAuthSummarizedThinkingUnredacted());
  }
  process.env[FLAG] = "true";
  check(
    "subscription, opt-in: summarized thinking drops the redact beta",
    !tokens(selectBetaFlags(summarized)).has(REDACT) &&
      tokens(selectBetaFlags(summarized)).has("interleaved-thinking-2025-05-14")
  );
  check(
    "subscription, opt-in: a body without summarized thinking keeps it",
    tokens(selectBetaFlags({ messages: [], thinking: { type: "adaptive" } })).has(REDACT)
  );
  check(
    "subscription, opt-in: a client that negotiated redact keeps it",
    tokens(selectBetaFlags(summarized, null, `interleaved-thinking-2025-05-14,${REDACT}`)).has(
      REDACT
    )
  );
  const stripped = { ...oauthHeaders };
  check(
    "subscription, opt-in: the dispatch strip removes it",
    stripRedactThinkingBetaForVisibleThinking(stripped, summarized, null, { claudeOAuth: true }) &&
      stripped["anthropic-beta"] === OAUTH
  );
  delete process.env[FLAG];
}

// ---- final assistant whitespace on a Claude-format relay ------------------------------------
{
  const realFetch = globalThis.fetch;
  const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
  globalThis.fetch = (async (input: unknown, init: { body?: string } = {}) => {
    const url = String(input instanceof Request ? input.url : input);
    sent.push({ url, body: JSON.parse(String(init.body || "{}")) });
    return new Response(JSON.stringify({ id: "m", type: "message", content: [] }), {
      headers: { "content-type": "application/json" },
    });
  }) as never;
  try {
    const run = async (provider: string, messages: unknown[]) => {
      sent.length = 0;
      await new DefaultExecutor(provider).execute({
        model: "claude-sonnet-4-6",
        body: { model: "claude-sonnet-4-6", max_tokens: 64, messages },
        stream: false,
        credentials: {
          apiKey: "sk-fake-relay-key-0000",
          providerSpecificData: { baseUrl: "https://relay.example.invalid/v1" },
        },
      } as never);
      return sent[sent.length - 1]?.body?.messages as Array<Record<string, unknown>> | undefined;
    };
    const tail = [
      { role: "user", content: "Write a haiku" },
      { role: "assistant", content: [{ type: "text", text: "Autumn moon \n\n" }] },
    ];
    const relay = await run("anthropic-compatible-test", structuredClone(tail));
    const last = relay?.[relay.length - 1];
    check(
      "relay: the final assistant text loses its trailing whitespace",
      (last?.content as Array<Record<string, unknown>>)?.[0]?.text === "Autumn moon",
      JSON.stringify(last)
    );
    const onlySpace = await run("anthropic-compatible-test", [
      { role: "user", content: "Go on" },
      { role: "assistant", content: "  \n" },
    ]);
    check(
      "relay: a final assistant turn of only whitespace is dropped",
      onlySpace?.length === 1 && onlySpace[0].role === "user",
      JSON.stringify(onlySpace)
    );
    const userLast = await run("anthropic-compatible-test", [
      { role: "assistant", content: "Earlier answer  " },
      { role: "user", content: "next  " },
    ]);
    check(
      "relay: a user-last body is sent as it is",
      userLast?.[0]?.content === "Earlier answer  " && userLast?.[1]?.content === "next  "
    );
    const openai = await run("openai-compatible-test", structuredClone(tail));
    const openaiLast = openai?.[openai.length - 1];
    check(
      "OpenAI-format relay: not touched",
      JSON.stringify(openaiLast?.content).includes("Autumn moon \\n\\n"),
      JSON.stringify(openaiLast)
    );
  } finally {
    globalThis.fetch = realFetch;
  }
}

// ---- CCH: the token the real client computes ------------------------------------------------
{
  const DEVICE = "ab".repeat(32);
  // Bodies Claude Code 2.1.322 sent to a loopback listener (fake key, synthetic device id),
  // each with the client's own cch= token. The second has `model` and `max_tokens` keys inside a
  // tool schema: the client hashes the body with every `model` string emptied and every numeric
  // `max_tokens` member removed, at any depth.
  const PLAIN = String.raw`{"model":"claude-opus-5-5","messages":[{"role":"user","content":[{"type":"text","text":"hi","cache_control":{"type":"ephemeral"}}]},{"role":"system","content":[],"output_config":{"effort":"medium"}}],"system":[{"type":"text","text":"x-anthropic-billing-header: cc_version=2.1.322.aaf; cc_entrypoint=sdk-cli; cch=3d519; cc_prompt_id=839dae24-83e9-43d9-95f6-22c39cb91d3c; cc_turn_origin=sdk; cc_prompt_index=0; cc_turn_index=1;"},{"type":"text","text":"You are a Claude agent, built on Anthropic's Claude Agent SDK.","cache_control":{"type":"ephemeral"}},{"type":"text","text":"x","cache_control":{"type":"ephemeral"}}],"tools":[],"metadata":{"user_id":"{\"device_id\":\"${DEVICE}\",\"account_uuid\":\"\",\"session_id\":\"00000000-0000-4000-8000-000000000001\"}"},"max_tokens":128000,"thinking":{"type":"adaptive","display":"omitted"},"context_management":{"edits":[{"type":"clear_thinking_20251015","keep":"all"}]},"output_config":{"effort":"medium"},"diagnostics":{"previous_message_id":null},"stream":true}`;
  const NESTED = String.raw`{"model":"claude-opus-5-5","messages":[{"role":"user","content":[{"type":"text","text":"hi","cache_control":{"type":"ephemeral"}}]},{"role":"system","content":[],"output_config":{"effort":"medium"}}],"system":[{"type":"text","text":"x-anthropic-billing-header: cc_version=2.1.322.aaf; cc_entrypoint=sdk-cli; cch=02d92; cc_prompt_id=10c2169b-60c9-4b4d-9ce6-e84d8dbb56a4; cc_turn_origin=sdk; cc_prompt_index=0; cc_turn_index=1;"},{"type":"text","text":"You are a Claude agent, built on Anthropic's Claude Agent SDK.","cache_control":{"type":"ephemeral"}},{"type":"text","text":"x","cache_control":{"type":"ephemeral"}}],"tools":[{"name":"StructuredOutput","description":"return the final response as structured JSON","input_schema":{"type":"object","properties":{"a":{"type":"string"}},"default":{"z":1,"max_tokens":5},"examples":[{"max_tokens":7},{"model":"a\"b","z":2},{"max_tokens":8,"model":"m"},{"x":"model","model":{"k":1}}]}}],"metadata":{"user_id":"{\"device_id\":\"${DEVICE}\",\"account_uuid\":\"\",\"session_id\":\"00000000-0000-4000-8000-000000000001\"}"},"max_tokens":128000,"thinking":{"type":"adaptive","display":"omitted"},"context_management":{"edits":[{"type":"clear_thinking_20251015","keep":"all"}]},"output_config":{"effort":"medium"},"diagnostics":{"previous_message_id":null},"stream":true}`;
  const unsigned = (body: string) => body.replace(/cch=[0-9a-f]{5};/, "cch=00000;");

  check(
    "cch: the captured body signs to the client's token",
    (await signRequestBody(unsigned(PLAIN))) === PLAIN
  );
  check(
    "cch: model and max_tokens inside a tool schema are left out like the client does",
    (await signRequestBody(unsigned(NESTED))) === NESTED
  );
  const edited = unsigned(PLAIN)
    .replace('"model":"claude-opus-5-5"', '"model":"claude-sonnet-5"')
    .replace('"max_tokens":128000', '"max_tokens":1');
  const signedEdited = await signRequestBody(edited);
  check(
    "cch: another model or max_tokens gives the same token",
    signedEdited.includes("cch=3d519;") &&
      signedEdited.includes('"model":"claude-sonnet-5"') &&
      signedEdited.includes('"max_tokens":1,')
  );
  const otherText = await signRequestBody(unsigned(PLAIN).replace('"text":"hi"', '"text":"ho"'));
  check("cch: other content gives another token", !otherText.includes("cch=3d519;"));
  check(
    "cch: the wire body keeps model and max_tokens (only the hash input drops them)",
    signedEdited.length === edited.length
  );

  // A body with a billing line costs two extra passes over it; measured on a 1 MB body.
  const big = unsigned(PLAIN).replace('"text":"hi"', `"text":"${"y".repeat(1_000_000)}"`);
  await signRequestBody(big);
  const t0 = performance.now();
  for (let i = 0; i < 5; i++) await signRequestBody(big);
  const per = (performance.now() - t0) / 5;
  check(`cch: a 1 MB body signs in ${per.toFixed(2)} ms`, per < 50);
}

write(failed === 0 ? "PASS  check-handoff-executors-services-claude" : `FAIL  ${failed} case(s)`);
process.exit(failed === 0 ? 0 : 1);
