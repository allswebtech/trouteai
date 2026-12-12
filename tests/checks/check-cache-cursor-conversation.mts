// Cursor gets one conversation id for the whole client conversation, so its prompt cache is kept
// across agentic turns (a random id per request sent each turn to some other backend):
// - turns of one conversation (same start, more turns added) get the same id;
// - a session the client names (header, body, metadata) keys the id; another session another id;
// - `conversation_id` in the body is sent unchanged, as before;
// - another connection, another first user turn or another system prompt give another id;
// - derived ids are v4 UUIDs and never carry the client's own identifier;
// - nothing to key on: a fresh random id per request, as before;
// - the id is what the executor writes into the request it sends.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-cache-cursor-conversation.mts
process.on("warning", () => {});
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};

const { resolveCursorWireConversationId: wireId } =
  await import("../../open-sse/executors/cursor/conversationId.ts");
const { CursorExecutor } = await import("../../open-sse/executors/cursor.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const turn1 = {
  model: "claude-4.5-sonnet",
  messages: [
    { role: "system", content: "You are a coding agent." },
    { role: "user", content: "Fix the failing test." },
  ],
  tools: [{ type: "function", function: { name: "read_file", parameters: { type: "object" } } }],
};
const turn2 = {
  ...turn1,
  messages: [
    ...turn1.messages,
    {
      role: "assistant",
      content: null,
      tool_calls: [
        { id: "c1", type: "function", function: { name: "read_file", arguments: "{}" } },
      ],
    },
    { role: "tool", tool_call_id: "c1", content: "file text" },
  ],
};

const a = wireId(turn1, null, "conn-1");
const b = wireId(turn2, null, "conn-1");
check("turns of one conversation share the id", a === b, a);
check("the id is a v4 UUID", V4.test(a));
check("another connection gets another id", wireId(turn1, null, "conn-2") !== a);
check(
  "another first user turn gets another id",
  wireId(
    { ...turn1, messages: [turn1.messages[0], { role: "user", content: "Other task." }] },
    null,
    "conn-1"
  ) !== a
);
check(
  "another system prompt gets another id",
  wireId(
    { ...turn1, messages: [{ role: "system", content: "Be terse." }, turn1.messages[1]] },
    null,
    "conn-1"
  ) !== a
);

const s1 = wireId(turn1, { "x-session-id": "client-session-123" }, "conn-1");
const s2 = wireId(turn2, { "X-Session-Id": "client-session-123" }, "conn-1");
const s3 = wireId(turn1, { "x-session-id": "client-session-456" }, "conn-1");
check("a named client session keys the id (any header case)", s1 === s2 && V4.test(s1));
check("another client session gets another id", s1 !== s3);
check("the client session is not sent as it is", !s1.includes("client-session"));
check(
  "a session in the body metadata keys the id",
  wireId({ ...turn1, metadata: { session_id: "meta-s" } }, null, "c") ===
    wireId({ ...turn2, metadata: { session_id: "meta-s" } }, null, "c")
);
check(
  "prompt_cache_key keys the id",
  wireId({ ...turn1, prompt_cache_key: "pck-1" }, null, "c") ===
    wireId({ ...turn2, prompt_cache_key: "pck-1" }, null, "c")
);
check(
  "conversation_id in the body is sent unchanged",
  wireId({ ...turn1, conversation_id: "given-id" }, null, "c") === "given-id"
);

const r1 = wireId({}, null, "c");
const r2 = wireId({}, null, "c");
check("nothing to key on: a random id each time", V4.test(r1) && r1 !== r2);
check("a missing body does not throw", V4.test(wireId(null, null, null)));
check(
  "an oversized session header is ignored",
  wireId(turn1, { "x-session-id": "x".repeat(5000) }, "conn-1") === a
);

// The executor writes the id into the request it sends.
const executor = new CursorExecutor() as unknown as {
  buildRequest: (m: string, b: unknown, id?: string) => Promise<{ body: Uint8Array }>;
};
const built = await executor.buildRequest("claude-4.5-sonnet", turn2, b);
check("the request carries the conversation id", Buffer.from(built.body).includes(Buffer.from(b)));
const fallback = await executor.buildRequest("claude-4.5-sonnet", {
  ...turn1,
  conversation_id: "given-id",
});
check(
  "without a wire id the body's id is used",
  Buffer.from(fallback.body).includes(Buffer.from("given-id"))
);

// Timed in this thread's CPU time (a slow or busy computer does not count), the fastest of five
// rounds.
const cpuMs = () => {
  const used = process.threadCpuUsage();
  return (used.user + used.system) / 1000;
};
let us = Infinity;
for (let round = 0; round < 5; round++) {
  const at = cpuMs();
  for (let i = 0; i < 5000; i++) wireId(turn2, { "user-agent": "x" }, "conn-1");
  us = Math.min(us, ((cpuMs() - at) / 5000) * 1000);
}
check("deriving the id stays cheap (under 50 us of CPU)", us < 50, `${us.toFixed(1)} us`);

process.stdout.write(failed ? `\n${failed} check(s) FAILED\n` : "\nAll checks passed\n");
process.exit(failed ? 1 : 0);
