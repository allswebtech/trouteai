// Codex: a request that names no session gets a prompt_cache_key per conversation instead of the
// account's workspace id, so conversations of one workspace no longer share one cache partition.
// Turns of one conversation share the key; another first question, account or model gets
// another; an explicit key, session or Anthropic metadata session still wins; a request with
// nothing to key on keeps the workspace id. No network.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-cache-codex-key.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};

const { resolveCodexPromptCacheKey, deriveCodexConversationCacheKey } =
  await import("../../open-sse/executors/codex/promptCacheKey.ts");
const { CodexExecutor } = await import("../../open-sse/executors/codex.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const creds = { connectionId: "conn-a", providerSpecificData: { workspaceId: "ws-1" } };
const msg = (role: string, text: string) => ({
  type: "message",
  role,
  content: [{ type: role === "assistant" ? "output_text" : "input_text", text }],
});
const turn1 = {
  model: "gpt-5.3-codex",
  instructions: "Be a careful coder.",
  input: [msg("developer", "Repo rules"), msg("user", "Fix the login bug")],
};
const turn2 = {
  ...turn1,
  input: [...turn1.input, msg("assistant", "Done"), msg("user", "Add a test")],
};

const k1 = resolveCodexPromptCacheKey(creds, turn1);
const k2 = resolveCodexPromptCacheKey(creds, turn2);
check(
  "a conversation without a session gets a UUID key",
  typeof k1 === "string" && V4.test(k1),
  String(k1)
);
check("not the workspace id", k1 !== "ws-1");
check("turns of one conversation share the key", k1 === k2);
check(
  "another first question gets another key",
  resolveCodexPromptCacheKey(creds, {
    ...turn1,
    input: [msg("developer", "Repo rules"), msg("user", "Write docs")],
  }) !== k1
);
check(
  "another account gets another key",
  resolveCodexPromptCacheKey(
    { connectionId: "conn-b", providerSpecificData: { workspaceId: "ws-1" } },
    turn1
  ) !== k1
);
check(
  "another model gets another key",
  resolveCodexPromptCacheKey(creds, { ...turn1, model: "gpt-5.5" }) !== k1
);
check(
  "other instructions give another key",
  resolveCodexPromptCacheKey(creds, { ...turn1, instructions: "Be terse." }) !== k1
);
const longA = "x".repeat(10_000) + "A";
const longB = "x".repeat(10_000) + "B";
check(
  "long first messages that differ only at the end get different keys",
  deriveCodexConversationCacheKey({ input: [msg("user", longA)] }, creds) !==
    deriveCodexConversationCacheKey({ input: [msg("user", longB)] }, creds)
);
const img = (url: string) => ({
  input: [
    {
      role: "user",
      content: [
        { type: "input_text", text: "What is this?" },
        { type: "input_image", image_url: url },
      ],
    },
  ],
});
check(
  "same text with another image gets another key",
  deriveCodexConversationCacheKey(img("data:a"), creds) !==
    deriveCodexConversationCacheKey(img("data:b"), creds)
);
check(
  "a plain string input is keyed",
  V4.test(String(deriveCodexConversationCacheKey({ input: "hello" }, creds)))
);
check(
  "Chat-style messages are keyed",
  V4.test(
    String(deriveCodexConversationCacheKey({ messages: [{ role: "user", content: "hi" }] }, creds))
  )
);
check(
  "the default chat instructions alone do not key a conversation",
  deriveCodexConversationCacheKey(
    { instructions: "You are a ChatGPT agent.", input: [] },
    creds
  ) === null
);

// Explicit identifiers win.
check(
  "prompt_cache_key wins",
  resolveCodexPromptCacheKey(creds, { ...turn1, prompt_cache_key: "pck-1" }) === "pck-1"
);
check(
  "session_id wins over derivation",
  resolveCodexPromptCacheKey(creds, { ...turn1, session_id: "sess-1" }) === "sess-1"
);
check(
  "conversation_id wins over derivation",
  resolveCodexPromptCacheKey(creds, { ...turn1, conversation_id: "conv-1" }) === "conv-1"
);
check(
  "metadata.session_id is used",
  resolveCodexPromptCacheKey(creds, { ...turn1, metadata: { session_id: "meta-1" } }) === "meta-1"
);
check(
  "JSON metadata.user_id session is used",
  resolveCodexPromptCacheKey(creds, {
    ...turn1,
    metadata: { user_id: JSON.stringify({ session_id: "meta-2", account_uuid: "a" }) },
  }) === "meta-2"
);
check(
  "an opaque user_id is not a session",
  resolveCodexPromptCacheKey(creds, { ...turn1, metadata: { user_id: "user_abc" } }) === k1
);
check(
  "an unsafe explicit key is ignored",
  resolveCodexPromptCacheKey(creds, { ...turn1, prompt_cache_key: "bad key with spaces" }) === k1
);

// Nothing to key on.
check(
  "an empty body keeps the workspace id",
  resolveCodexPromptCacheKey(creds, { input: [] }) === "ws-1"
);
check("no body and no workspace gives null", resolveCodexPromptCacheKey({}, null) === null);
check(
  "odd input does not throw",
  (() => {
    try {
      resolveCodexPromptCacheKey(creds, {
        input: [null, 5, { role: 7 }, { role: "user", content: [null, { image_url: { url: 3 } }] }],
      } as never);
      return true;
    } catch {
      return false;
    }
  })()
);

// Through the executor: the outbound body carries the derived key.
const executor = new CodexExecutor();
const preparedTurn1 = executor.withCodexClientIdentity({
  model: "gpt-5.3-codex",
  body: structuredClone(turn1),
  stream: true,
  credentials: creds,
} as never) as { body: unknown; credentials: Record<string, unknown> };
const out = (await executor.transformRequest(
  "gpt-5.3-codex",
  preparedTurn1.body,
  true,
  preparedTurn1.credentials as never
)) as Record<string, unknown>;
check(
  "the executor writes the key derived from the body as the client sent it",
  out.prompt_cache_key === k1,
  String(out.prompt_cache_key)
);
const outExplicit = (await executor.transformRequest(
  "gpt-5.3-codex",
  { ...structuredClone(turn1), prompt_cache_key: "client-key" },
  true,
  creds as never
)) as Record<string, unknown>;
check("the executor keeps a client key", outExplicit.prompt_cache_key === "client-key");

// The session headers and prompt_cache_key carry one id for a conversation, as the official
// client sends them, even when the transform changes what a derived key is built from (a tool
// request with no system prompt gets the neutral instructions; a hoisted system prompt moves back
// into input; Chat messages become input_text parts).
const { CODEX_CHAT_DEFAULT_INSTRUCTIONS } =
  await import("../../open-sse/config/codexInstructions.ts");
const tool = { type: "function", name: "read_file", parameters: { type: "object" } };
const throughExecute = async (body: Record<string, unknown>) => {
  const prepared = executor.withCodexClientIdentity({
    model: "gpt-5.3-codex",
    body,
    stream: true,
    credentials: creds,
  } as never) as { body: unknown; credentials: Record<string, unknown> };
  const outBody = (await executor.transformRequest(
    "gpt-5.3-codex",
    prepared.body,
    true,
    prepared.credentials as never
  )) as Record<string, unknown>;
  const headers = executor.buildHeaders(prepared.credentials as never, true) as Record<
    string,
    string
  >;
  return { outBody, headers };
};
for (const [name, body] of [
  [
    "a tool request with no system prompt",
    { model: "gpt-5.3-codex", input: [msg("user", "List files")], tools: [tool] },
  ],
  [
    "a translated request with a hoisted system prompt",
    { model: "gpt-5.3-codex", instructions: "Be brief.", input: [msg("user", "Hi")] },
  ],
  [
    "a Chat-style messages body",
    {
      model: "gpt-5.3-codex",
      messages: [
        { role: "system", content: "Repo rules" },
        { role: "user", content: "Fix it" },
      ],
    },
  ],
] as const) {
  const { outBody, headers } = await throughExecute(structuredClone(body) as never);
  check(
    `${name}: session_id header equals prompt_cache_key`,
    typeof headers.session_id === "string" && headers.session_id === outBody.prompt_cache_key,
    `${headers.session_id} / ${String(outBody.prompt_cache_key)}`
  );
}
{
  const t1 = await throughExecute(structuredClone(turn1));
  const t2 = await throughExecute(structuredClone(turn2));
  check(
    "turns of one conversation keep one session id through the executor",
    t1.headers.session_id === t2.headers.session_id &&
      t1.outBody.prompt_cache_key === t2.outBody.prompt_cache_key
  );
}

// A system prompt the Chat translation lifted into `instructions` goes back to the front of
// `input` as a developer message on the translated path, so it stays in the cached prefix.
{
  const sent = {
    model: "gpt-5.3-codex",
    instructions: "You are a helpful SQL assistant.",
    input: [msg("developer", "Second rule"), msg("user", "Count rows")],
  };
  const before = JSON.stringify(sent);
  const outT = (await executor.transformRequest(
    "gpt-5.3-codex",
    sent,
    true,
    creds as never
  )) as Record<string, unknown>;
  const items = outT.input as Array<Record<string, unknown>>;
  const first = items[0];
  check(
    "translated: the hoisted prompt leads input as a developer message",
    first?.role === "developer" &&
      JSON.stringify(first.content) ===
        JSON.stringify([{ type: "input_text", text: "You are a helpful SQL assistant." }])
  );
  check(
    "translated: later system/developer items keep their order",
    items[1]?.role === "developer" && items[2]?.role === "user" && items.length === 3
  );
  check(
    "translated: instructions become the neutral chat text",
    outT.instructions === CODEX_CHAT_DEFAULT_INSTRUCTIONS
  );
  check("translated: the caller's body is not changed", JSON.stringify(sent) === before);
  const again = (await executor.transformRequest(
    "gpt-5.3-codex",
    outT,
    true,
    creds as never
  )) as Record<string, unknown>;
  check(
    "translated: a second transform (retry) adds no second copy",
    (again.input as unknown[]).length === 3
  );
  const toolOut = (await executor.transformRequest(
    "gpt-5.3-codex",
    { ...structuredClone(sent), tools: [tool] },
    true,
    creds as never
  )) as Record<string, unknown>;
  check(
    "translated with tools: the prompt moves too and instructions are the neutral text",
    (toolOut.input as Array<Record<string, unknown>>)[0]?.role === "developer" &&
      toolOut.instructions === CODEX_CHAT_DEFAULT_INSTRUCTIONS
  );
}
{
  const outNone = (await executor.transformRequest(
    "gpt-5.3-codex",
    { model: "gpt-5.3-codex", input: [msg("user", "List files")], tools: [tool] },
    true,
    creds as never
  )) as Record<string, unknown>;
  check(
    "translated, no system prompt, tools: the neutral instructions, nothing is added to input",
    outNone.instructions === CODEX_CHAT_DEFAULT_INSTRUCTIONS &&
      (outNone.input as unknown[]).length === 1
  );
  const outBlank = (await executor.transformRequest(
    "gpt-5.3-codex",
    { model: "gpt-5.3-codex", instructions: "   ", input: [msg("user", "Hi")] },
    true,
    creds as never
  )) as Record<string, unknown>;
  check(
    "translated, blank instructions: nothing is moved",
    (outBlank.input as unknown[]).length === 1 &&
      outBlank.instructions === CODEX_CHAT_DEFAULT_INSTRUCTIONS
  );
  const outNoInput = (await executor.transformRequest(
    "gpt-5.3-codex",
    { model: "gpt-5.3-codex", instructions: "Only a system prompt" },
    true,
    creds as never
  )) as Record<string, unknown>;
  check(
    "translated, no input: the prompt becomes the only input item",
    Array.isArray(outNoInput.input) &&
      (outNoInput.input as Array<Record<string, unknown>>)[0]?.role === "developer"
  );
  const native = (await executor.transformRequest(
    "gpt-5.3-codex",
    {
      model: "gpt-5.3-codex",
      instructions: "Client instructions",
      input: [msg("user", "Hi")],
      _nativeCodexPassthrough: true,
    },
    true,
    creds as never
  )) as Record<string, unknown>;
  check(
    "native passthrough: instructions and input are left as sent",
    native.instructions === "Client instructions" && (native.input as unknown[]).length === 1
  );
}

// Claude Code's session header: two Claude Code sessions with the same opening get two cache
// partitions; one session keeps one; a key in the body still wins; any letter case is read.
{
  const withHeaders = async (clientHeaders: Record<string, string> | null) => {
    const prepared = executor.withCodexClientIdentity({
      model: "gpt-5.3-codex",
      body: structuredClone(turn1),
      stream: true,
      credentials: creds,
      clientHeaders,
    } as never) as { body: unknown; credentials: Record<string, unknown> };
    const outBody = (await executor.transformRequest(
      "gpt-5.3-codex",
      prepared.body,
      true,
      prepared.credentials as never
    )) as Record<string, unknown>;
    const headers = executor.buildHeaders(prepared.credentials as never, true) as Record<
      string,
      string
    >;
    return { key: outBody.prompt_cache_key, session: headers.session_id };
  };
  const a = await withHeaders({
    "x-claude-code-session-id": "11111111-1111-4111-8111-111111111111",
  });
  const a2 = await withHeaders({
    "X-Claude-Code-Session-Id": "11111111-1111-4111-8111-111111111111",
  });
  const b = await withHeaders({
    "x-claude-code-session-id": "22222222-2222-4222-8222-222222222222",
  });
  const none = await withHeaders(null);
  check(
    "Claude Code session header: two sessions, two cache keys",
    a.key === "11111111-1111-4111-8111-111111111111" &&
      b.key === "22222222-2222-4222-8222-222222222222",
    `${String(a.key)} / ${String(b.key)}`
  );
  check("Claude Code session header: any letter case, the same key", a2.key === a.key);
  check("Claude Code session header: session_id header follows", a.session === a.key);
  check(
    "without the header the derived key stays as before",
    none.key === resolveCodexPromptCacheKey(creds, turn1) && none.key !== a.key
  );
  check(
    "a key in the body still wins over the header",
    resolveCodexPromptCacheKey(
      creds,
      { ...turn1, prompt_cache_key: "client-key-1" },
      {
        "x-claude-code-session-id": "11111111-1111-4111-8111-111111111111",
      }
    ) === "client-key-1"
  );
  check(
    "an unsafe header value is ignored",
    resolveCodexPromptCacheKey(creds, turn1, { "x-claude-code-session-id": "a b\nc" }) ===
      resolveCodexPromptCacheKey(creds, turn1)
  );
}

const t0 = performance.now();
for (let i = 0; i < 2000; i++) resolveCodexPromptCacheKey(creds, turn2);
const per = (performance.now() - t0) / 2000;
check(`perf: one key ${per.toFixed(4)} ms`, per < 0.5);

process.stdout.write(failed === 0 ? "PASS  check-cache-codex-key\n" : `FAIL  ${failed} case(s)\n`);
process.exit(failed === 0 ? 0 : 1);
