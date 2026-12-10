// Codex: the reasoning object reaches the Codex backend with only the fields it takes (effort,
// summary, context), `enabled: false` turns reasoning off unless an effort was chosen, a native
// Codex client's request goes on as it sent it (no placeholder instructions, no summary or
// include it did not ask for), and translated clients get neutral instructions, never the Codex
// CLI persona. Offline. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-handoff-executors-services-codex.mts
const write = (line: string) => process.stdout.write(`${line}\n`);
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};

const { CodexExecutor } = await import("../../open-sse/executors/codex.ts");
const { CODEX_CHAT_DEFAULT_INSTRUCTIONS } =
  await import("../../open-sse/config/codexInstructions.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

type Json = Record<string, any>;
const creds = { accessToken: "not-a-real-token", providerSpecificData: {} };
const input = [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }];
const run = (body: Json, c: Json = creds) =>
  new CodexExecutor().transformRequest(
    String(body.model || "gpt-5.5"),
    structuredClone(body),
    true,
    c as never
  ) as Json;
const keys = (v: unknown) =>
  Object.keys((v as Json) || {})
    .sort()
    .join(",");

// ---- the reasoning object ------------------------------------------------------------------
{
  const extra = run({
    model: "gpt-5.5",
    input,
    reasoning: {
      effort: "high",
      enabled: true,
      max_tokens: 2000,
      exclude: false,
      summary: "detailed",
    },
  });
  check(
    "reasoning: enabled, max_tokens and exclude are dropped",
    keys(extra.reasoning) === "effort,summary" &&
      extra.reasoning.effort === "high" &&
      extra.reasoning.summary === "detailed",
    JSON.stringify(extra.reasoning)
  );
  const context = run({
    model: "gpt-5.5",
    input,
    reasoning: { effort: "low", context: "all_turns" },
  });
  check("reasoning: context is kept", context.reasoning?.context === "all_turns");
  const off = run({ model: "gpt-5.5", input, reasoning: { enabled: false } });
  check(
    "reasoning: enabled false turns it off (effort none, no summary)",
    off.reasoning?.effort === "none" && keys(off.reasoning) === "effort",
    JSON.stringify(off.reasoning)
  );
  const offButChosen = run({
    model: "gpt-5.5",
    input,
    reasoning: { enabled: false },
    reasoning_effort: "high",
  });
  check(
    "reasoning: an effort the client chose wins over enabled false",
    offButChosen.reasoning?.effort === "high",
    JSON.stringify(offButChosen.reasoning)
  );
  const suffix = run({ model: "gpt-5.5-xhigh", input, reasoning: { enabled: false } });
  check("reasoning: a model suffix wins over enabled false", suffix.reasoning?.effort === "xhigh");
  const defaulted = run(
    { model: "gpt-5.5", input, reasoning: { enabled: false } },
    { ...creds, providerSpecificData: { requestDefaults: { reasoningEffort: "high" } } }
  );
  check(
    "reasoning: enabled false wins over the connection default",
    defaulted.reasoning?.effort === "none",
    JSON.stringify(defaulted.reasoning)
  );
  const native = run({
    model: "gpt-5.5",
    input,
    _nativeCodexPassthrough: true,
    reasoning: { effort: "medium", max_tokens: 10, exclude: true },
  });
  check(
    "reasoning: a native client's extra fields are dropped too",
    keys(native.reasoning) === "effort",
    JSON.stringify(native.reasoning)
  );
}

// ---- native Codex client: the request goes on as it was sent -------------------------------
{
  const bare = run({ model: "gpt-5.5", input, _nativeCodexPassthrough: true });
  check(
    "native: no instructions sent, none added",
    !("instructions" in bare),
    String(bare.instructions)
  );
  const own = run({
    model: "gpt-5.5",
    input,
    instructions: "Client rules",
    _nativeCodexPassthrough: true,
  });
  check("native: the client's instructions stay", own.instructions === "Client rules");
  const effort = run({
    model: "gpt-5.5",
    input,
    reasoning: { effort: "high" },
    _nativeCodexPassthrough: true,
  });
  check(
    "native: no summary or include the client did not ask for",
    keys(effort.reasoning) === "effort" && effort.include === undefined,
    JSON.stringify({ reasoning: effort.reasoning, include: effort.include })
  );
  const asked = run({
    model: "gpt-5.5",
    input,
    reasoning: { effort: "high", summary: "auto" },
    include: ["reasoning.encrypted_content"],
    _nativeCodexPassthrough: true,
  });
  check(
    "native: a summary and include it asked for stay",
    asked.reasoning?.summary === "auto" &&
      JSON.stringify(asked.include) === JSON.stringify(["reasoning.encrypted_content"])
  );
}

// ---- translated clients: neutral instructions, summaries on ---------------------------------
{
  const tool = { type: "function", name: "run", parameters: { type: "object" } };
  const withTools = run({ model: "gpt-5.5", input, tools: [tool] });
  check(
    "translated with tools: neutral instructions, not the Codex CLI persona",
    withTools.instructions === CODEX_CHAT_DEFAULT_INSTRUCTIONS,
    String(withTools.instructions).slice(0, 60)
  );
  const chat = run({ model: "gpt-5.5", input });
  check(
    "translated without tools: neutral instructions",
    chat.instructions === CODEX_CHAT_DEFAULT_INSTRUCTIONS
  );
  const effort = run({ model: "gpt-5.5", input, reasoning: { effort: "high" } });
  check(
    "translated: the reasoning summary and encrypted content are asked for",
    effort.reasoning?.summary === "auto" && effort.include?.includes("reasoning.encrypted_content")
  );
}

// ---- parallel_tool_calls ----------------------------------------------------------------------
// A Chat client's explicit choice reaches the Responses body and the Codex backend; the false that
// Responses Lite requires survives the translated path's field list.
{
  const { openaiToOpenAIResponsesRequest } =
    await import("../../open-sse/translator/request/openai-responses/toResponses.ts");
  for (const value of [true, false]) {
    const responses = openaiToOpenAIResponsesRequest(
      "gpt-5.5",
      { model: "gpt-5.5", messages: [{ role: "user", content: "hi" }], parallel_tool_calls: value },
      true,
      {}
    ) as Json;
    check(
      `Chat -> Responses: parallel_tool_calls ${value} is kept`,
      responses.parallel_tool_calls === value,
      String(responses.parallel_tool_calls)
    );
    const out = run({ model: "gpt-5.5", input, parallel_tool_calls: value });
    check(
      `Codex translated path: parallel_tool_calls ${value} reaches the backend`,
      out.parallel_tool_calls === value,
      String(out.parallel_tool_calls)
    );
  }
  const plain = openaiToOpenAIResponsesRequest(
    "gpt-5.5",
    { model: "gpt-5.5", messages: [{ role: "user", content: "hi" }] },
    true,
    {}
  ) as Json;
  check("Chat -> Responses: no choice, no field", !("parallel_tool_calls" in plain));
  const bogus = openaiToOpenAIResponsesRequest(
    "gpt-5.5",
    { model: "gpt-5.5", messages: [{ role: "user", content: "hi" }], parallel_tool_calls: "no" },
    true,
    {}
  ) as Json;
  check(
    "Chat -> Responses: a non-boolean value is not passed on",
    !("parallel_tool_calls" in bogus)
  );
}

write(failed === 0 ? "PASS  check-handoff-executors-services-codex" : `FAIL  ${failed} case(s)`);
process.exit(failed === 0 ? 0 : 1);
