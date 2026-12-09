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
const out = (await executor.transformRequest(
  "gpt-5.3-codex",
  structuredClone(turn1),
  true,
  creds as never
)) as Record<string, unknown>;
check(
  "the executor writes the derived key",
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

const t0 = performance.now();
for (let i = 0; i < 2000; i++) resolveCodexPromptCacheKey(creds, turn2);
const per = (performance.now() - t0) / 2000;
check(`perf: one key ${per.toFixed(4)} ms`, per < 0.5);

process.stdout.write(failed === 0 ? "PASS  check-cache-codex-key\n" : `FAIL  ${failed} case(s)\n`);
process.exit(failed === 0 ? 0 : 1);
