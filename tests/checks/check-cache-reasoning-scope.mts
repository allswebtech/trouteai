// Reasoning replay cache:
// - DeepSeek v4 point releases (v4.1, v4-2, ...) and the Command Code provider need replay.
// - Tool-call reasoning is kept per owner (API key, plus session): a reused id such as call_0
//   never returns another key's or session's reasoning; without a scope the plain id works as
//   before.
// - A turn with no tool call is keyed on the transcript, so the next request's history finds it
//   (text parts or a plain string, with or without reasoning fields); another owner, another
//   history or no history finds nothing, and no key is written without a history.
// - The internal "summary unavailable" sentinel is never stored nor replayed.
// - An entry promoted from the database keeps the database expiry.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-cache-reasoning-scope.mts
process.on("warning", () => {});
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
delete process.env.REASONING_REPLAY_ENABLED;

const rc = await import("../../open-sse/services/reasoningCache.ts");
const { setReasoningCache, getReasoningCache } = await import("../../src/lib/db/reasoningCache.ts");
const { NON_ANTHROPIC_THINKING_PLACEHOLDER } =
  await import("../../open-sse/utils/reasoningPlaceholder.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

// ── Models and providers ──
const ds = (model: string) =>
  rc.isDeepSeekReasoningModel({ provider: "x", model, thinkingEnabled: true });
check("deepseek-v4-flash", ds("deepseek-v4-flash"));
check("deepseek-v4.1-flash", ds("deepseek-v4.1-flash"));
check("deepseek/v4.10-pro", ds("deepseek/v4.10-pro"));
check("deepseek-v4-2-pro", ds("deepseek-v4-2-pro"));
check("not deepseek-v40-flash", !ds("deepseek-v40-flash"));
check(
  "not without thinking",
  !rc.isDeepSeekReasoningModel({ provider: "x", model: "deepseek-v4.1-flash" })
);
check(
  "replay pattern takes v4.1 with -free",
  rc.requiresReasoningReplay({ provider: "other", model: "deepseek-v4.1-flash-free" })
);
check(
  "command-code does not ask for replay: its requests carry no reasoning",
  !rc.requiresReasoningReplay({ provider: "command-code", model: "anything" }) &&
    !rc.requiresReasoningReplay({ provider: "command-code", model: "claude-opus-5" })
);
check(
  "a DeepSeek v4 model through command-code still matches the model pattern",
  rc.requiresReasoningReplay({ provider: "command-code", model: "deepseek-v4.1-flash" })
);

// ── Scopes ──
check("no key, no session", rc.buildReasoningCacheScope(undefined, null) === "api-key:local");
const scopeA = rc.buildReasoningCacheScope("key-a", "sess-1");
const scopeA2 = rc.buildReasoningCacheScope("key-a", "sess-2");
const scopeB = rc.buildReasoningCacheScope("key-b", "sess-1");
check(
  "session is part of the scope",
  scopeA !== scopeA2 && scopeA !== rc.buildReasoningCacheScope("key-a", null)
);
check("blank session is no session", rc.buildReasoningCacheScope("k", "  ") === "api-key:k");

// ── Tool-call reasoning per owner ──
rc.clearReasoningCacheAll();
const answer = (reasoning: string) =>
  ({ role: "assistant", reasoning_content: reasoning, tool_calls: [{ id: "call_0" }] }) as never;
rc.cacheReasoningFromAssistantMessage(answer("A's thoughts"), "deepseek", "deepseek-v4-flash", {
  scope: scopeA,
});
check(
  "the owner gets its reasoning",
  rc.lookupReasoning(rc.buildToolCallCacheKey(scopeA, "call_0")) === "A's thoughts"
);
check(
  "another API key does not",
  rc.lookupReasoning(rc.buildToolCallCacheKey(scopeB, "call_0")) === null
);
check(
  "another session does not",
  rc.lookupReasoning(rc.buildToolCallCacheKey(scopeA2, "call_0")) === null
);
check("the bare id does not", rc.lookupReasoning("call_0") === null);
check("the raw id is not stored", getReasoningCache("call_0") === null);
rc.cacheReasoningFromAssistantMessage(answer("B's thoughts"), "deepseek", "deepseek-v4-flash", {
  scope: scopeB,
});
check(
  "a second owner's write leaves the first alone",
  rc.lookupReasoning(rc.buildToolCallCacheKey(scopeA, "call_0")) === "A's thoughts" &&
    rc.lookupReasoning(rc.buildToolCallCacheKey(scopeB, "call_0")) === "B's thoughts"
);
rc.cacheReasoningFromAssistantMessage(answer("legacy"), "deepseek", "deepseek-v4-flash");
check("without a scope the plain id works as before", rc.lookupReasoning("call_0") === "legacy");
check("no scope gives the plain id", rc.buildToolCallCacheKey(null, "call_9") === "call_9");
check("an empty id stays empty", rc.buildToolCallCacheKey(scopeA, "") === "");

// ── Turns with no tool call ──
rc.clearReasoningCacheAll();
const history = [
  { role: "system", content: "be brief" },
  { role: "user", content: "hello" },
];
const plain = { role: "assistant", content: "hi there", reasoning_content: "greet back" };
const written = rc.cacheReasoningFromAssistantMessage(
  plain as never,
  "deepseek",
  "deepseek-v4-flash",
  {
    scope: scopeA,
    historyMessages: history as never,
  }
);
check("a plain turn is written", written === 1);
const nextRequest = [
  ...history,
  { role: "assistant", content: [{ type: "text", text: "hi there" }] },
  { role: "user", content: "and now?" },
];
const keyNext = rc.buildAssistantMessageCacheKey(scopeA, nextRequest as never, 2);
check(
  "the next request's history finds it (text parts)",
  rc.lookupReasoning(keyNext) === "greet back"
);
const asString = [...history, { role: "assistant", content: "hi there", reasoning_content: "" }];
check(
  "a plain string with an empty reasoning field finds it too",
  rc.lookupReasoning(rc.buildAssistantMessageCacheKey(scopeA, asString as never, 2)) ===
    "greet back"
);
check(
  "output_text parts find it",
  rc.lookupReasoning(
    rc.buildAssistantMessageCacheKey(
      scopeA,
      [
        ...history,
        {
          role: "assistant",
          content: [
            { type: "output_text", text: "hi " },
            { type: "output_text", text: "there" },
          ],
        },
      ] as never,
      2
    )
  ) === "greet back"
);
check(
  "another owner finds nothing",
  rc.lookupReasoning(rc.buildAssistantMessageCacheKey(scopeB, nextRequest as never, 2)) === null
);
const otherHistory = [
  { role: "system", content: "be brief" },
  { role: "user", content: "HELLO" },
  nextRequest[2],
];
check(
  "another history finds nothing",
  rc.lookupReasoning(rc.buildAssistantMessageCacheKey(scopeA, otherHistory as never, 2)) === null
);
check(
  "a user turn has no key",
  rc.buildAssistantMessageCacheKey(scopeA, nextRequest as never, 1) === ""
);
check(
  "an index past the end has no key",
  rc.buildAssistantMessageCacheKey(scopeA, nextRequest as never, 9) === ""
);
check(
  "a negative index has no key",
  rc.buildAssistantMessageCacheKey(scopeA, nextRequest as never, -1) === ""
);
check("no scope has no key", rc.buildAssistantMessageCacheKey("", nextRequest as never, 2) === "");
check(
  "no history writes nothing",
  rc.cacheReasoningFromAssistantMessage(plain as never, "deepseek", "m", {
    scope: scopeA,
    historyMessages: [],
  }) === 0
);
check(
  "no scope writes nothing for a plain turn",
  rc.cacheReasoningFromAssistantMessage(plain as never, "deepseek", "m", {
    historyMessages: history as never,
  }) === 0
);
check(
  "the old request-id context writes nothing (it never matched)",
  rc.cacheReasoningFromAssistantMessage(plain as never, "deepseek", "m", {
    requestId: "r1",
    messageIndex: 0,
  }) === 0
);

// Keyer: the same keys in one pass, and in any order.
const long: Array<Record<string, unknown>> = [];
for (let i = 0; i < 400; i++) {
  long.push({ role: "user", content: `question ${i} ${"x".repeat(200)}` });
  long.push({
    role: "assistant",
    content: `answer ${i}`,
    tool_calls:
      i % 3 ? undefined : [{ type: "function", function: { name: "f", arguments: "{}" } }],
  });
}
const keyer = rc.createAssistantMessageCacheKeyer(scopeA, long as never);
let same = true;
for (const i of [1, 3, 799, 401, 5]) {
  if (keyer(i) !== rc.buildAssistantMessageCacheKey(scopeA, long as never, i)) same = false;
}
check("the keyer gives the same keys in any order", same);
const t0 = performance.now();
const k2 = rc.createAssistantMessageCacheKeyer(scopeA, long as never);
for (let i = 1; i < long.length; i += 2) k2(i);
const ms = performance.now() - t0;
check("every key of an 800-message history in one pass is fast", ms < 200, `${ms.toFixed(1)} ms`);

// ── The sentinel ──
rc.clearReasoningCacheAll();
rc.cacheReasoning("call_p", "deepseek", "m", NON_ANTHROPIC_THINKING_PLACEHOLDER);
check(
  "the sentinel is not stored",
  getReasoningCache("call_p") === null && rc.lookupReasoning("call_p") === null
);
check(
  "nor through an assistant message",
  rc.cacheReasoningFromAssistantMessage(
    {
      role: "assistant",
      reasoning_content: ` ${NON_ANTHROPIC_THINKING_PLACEHOLDER} `,
      tool_calls: [{ id: "call_q" }],
    } as never,
    "deepseek",
    "m"
  ) === 0
);
setReasoningCache("call_db_p", "deepseek", "m", NON_ANTHROPIC_THINKING_PLACEHOLDER, 60_000);
check("a stored sentinel is not replayed", rc.lookupReasoning("call_db_p") === null);

// ── Promoted entries keep the database expiry ──
rc.clearReasoningCacheAll();
setReasoningCache("call_short", "deepseek", "m", "short lived", 1_000);
check("a database entry is promoted", rc.lookupReasoning("call_short") === "short lived");
await new Promise((r) => setTimeout(r, 2_200));
check("and expires with its row, not two hours later", rc.lookupReasoning("call_short") === null);

// ── Plain-turn keys only for turns that are looked up ─────────────────────────────────────
// The transcript digest of a plain turn costs time in proportion to the conversation. It is taken
// only for a plain turn the replay pass will look up: none when every plain turn carries its own
// reasoning. A turn without reasoning (or with only the echoed placeholder) gets the key the write
// side builds.
{
  const { translateRequest } = await import("../../open-sse/translator/index.ts");
  const replay = (await import("../../open-sse/translator/index.ts")).__replayTest;
  const scope = "key-1:session-1";
  const convo = (n: number, size: number, withReasoning: (i: number) => unknown) => {
    const messages: Array<Record<string, unknown>> = [];
    for (let i = 0; i < n; i++) {
      messages.push({ role: "user", content: `question ${i} ${"q".repeat(size)}` });
      const reasoning = withReasoning(i);
      messages.push({
        role: "assistant",
        content: `answer ${i} ${"a".repeat(size)}`,
        ...(reasoning === undefined ? {} : { reasoning_content: reasoning }),
      });
    }
    messages.push({ role: "user", content: "next" });
    return messages;
  };
  const full = convo(4, 10, (i) => `thought ${i}`);
  const fullKeys = replay?.plainTurnKeys(full, scope, true);
  check(
    "every plain turn has its reasoning: no transcript key is taken",
    !!fullKeys && full.every((_m, i) => fullKeys(i) === ""),
    String(!!fullKeys)
  );
  const gap = convo(4, 10, (i) =>
    i === 1 ? undefined : i === 2 ? NON_ANTHROPIC_THINKING_PLACEHOLDER : `t${i}`
  );
  const gapKeys = replay?.plainTurnKeys(gap, scope, true);
  const keyed = gap
    .map((_m, i) => (gapKeys ? gapKeys(i) : ""))
    .map((k, i) => (k ? i : -1))
    .filter((i) => i >= 0);
  check(
    "only the turns without real reasoning get a key, the write side's key",
    JSON.stringify(keyed) === JSON.stringify([3, 5]) &&
      gapKeys?.(3) === rc.buildAssistantMessageCacheKey(scope, gap as never, 3) &&
      gapKeys?.(5) === rc.buildAssistantMessageCacheKey(scope, gap as never, 5),
    JSON.stringify(keyed)
  );
  // Cost on a long conversation where every turn carries its reasoning (DeepSeek, 400 messages).
  for (const size of [2048, 20480]) {
    const body = { model: "deepseek-v4-pro", messages: convo(200, size, (i) => `thought ${i}`) };
    const run = () =>
      translateRequest(
        "openai",
        "openai",
        "deepseek-v4-pro",
        structuredClone(body),
        false,
        null,
        "deepseek",
        null,
        {
          reasoningCacheScope: scope,
        } as never
      );
    run();
    const rounds = 10;
    const t0 = performance.now();
    for (let i = 0; i < rounds; i++) run();
    const ms = (performance.now() - t0) / rounds;
    check(
      `400 messages of ${size / 1024} KB, every turn with reasoning: ${ms.toFixed(2)} ms per request`,
      ms < 50
    );
  }
}

rc.clearReasoningCacheAll();
if (failed === 0) process.stdout.write("PASS  all reasoning scope checks\n");
process.exit(failed ? 1 : 0);
