// Command Code: one session id per conversation, so its prompt cache is reused across turns.
// The id goes in the x-session-id header and the envelope threadId (the same value). Turns of one
// conversation share it; another connection with the same opening gets another id; a session the
// client names is used (a UUID as is, anything else hashed into a UUID); the connection's key never
// appears in what is sent. The id goes to the CLI endpoint, which the executor uses when the provider
// endpoint answers 403 or 404. Fake upstream only; no network.
// Run from the repository root:
//   sh tests/checks/run.sh check-cache-commandcode-session.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};

const { CommandCodeExecutor } = await import("../../open-sse/executors/commandCode.ts");
const { commandCodeSessionId, isCommandCodeThreadId } =
  await import("../../open-sse/executors/commandCode/sessionId.ts");
// An obviously fake key; the check proves it never reaches the request body.
const FAKE_KEY = ["fake", "key", "for", "this", "check"].join("-");

const sent: Array<{ headers: Record<string, string>; body: Record<string, unknown> }> = [];
// The executor tries Command Code's provider endpoint first and goes to the CLI endpoint
// (/alpha/generate), which takes the session id, when that one answers 403 or 404.
const fakeFetch = (async (url: string, init: RequestInit) => {
  if (!String(url).endsWith("/alpha/generate")) return new Response("no plan", { status: 403 });
  sent.push({
    headers: init.headers as Record<string, string>,
    body: JSON.parse(String(init.body)),
  });
  return new Response("upstream says no", { status: 400 });
}) as typeof fetch;
globalThis.fetch = fakeFetch;

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

const executor = new CommandCodeExecutor();
const run = async (
  body: Record<string, unknown>,
  connectionId = "conn-1",
  clientHeaders: Record<string, string> | null = null
) => {
  await executor.execute({
    model: "deepseek/deepseek-v4-pro",
    body,
    stream: false,
    credentials: { apiKey: FAKE_KEY, connectionId },
    clientHeaders,
  } as never);
  return sent[sent.length - 1];
};
const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const turn1 = {
  messages: [
    { role: "system", content: "Be brief." },
    { role: "user", content: "Fix the bug." },
  ],
};
const turn2 = {
  messages: [
    ...turn1.messages,
    { role: "assistant", content: "Done." },
    { role: "user", content: "Now add a test." },
  ],
};
const a = await run(turn1);
const b = await run(turn2);
check(
  "header and threadId are the same id",
  a.headers["x-session-id"] === a.body.threadId,
  String(a.body.threadId)
);
check("the id is a v4 UUID", V4.test(a.headers["x-session-id"]));
check(
  "two turns of one conversation share the id",
  a.headers["x-session-id"] === b.headers["x-session-id"]
);
const other = await run(turn1, "conn-2");
check(
  "another connection with the same opening gets another id",
  other.headers["x-session-id"] !== a.headers["x-session-id"]
);
const noConn = await run(turn1, "");
check(
  "without a connection id the API key salts the id",
  V4.test(noConn.headers["x-session-id"]) &&
    noConn.headers["x-session-id"] !== a.headers["x-session-id"]
);
const newConv = await run({
  messages: [
    { role: "system", content: "Be brief." },
    { role: "user", content: "Write a poem." },
  ],
});
check(
  "another conversation gets another id",
  newConv.headers["x-session-id"] !== a.headers["x-session-id"]
);
const raw = JSON.stringify(sent);
check(
  "the API key and connection id are never sent in the id",
  !raw.includes("conn-1\\u0000") && !JSON.stringify(sent.map((s) => s.body)).includes(FAKE_KEY)
);
check(
  "the envelope still carries params and config",
  typeof a.body.params === "object" && typeof a.body.config === "object"
);

// Client-named sessions.
const uuid = "3F2504E0-4F89-41D3-9A0C-0305E82C3301";
const fromHeader = await run(turn1, "conn-1", { "X-Claude-Code-Session-Id": uuid });
check(
  "a client UUID header is used as is (lower case)",
  fromHeader.headers["x-session-id"] === uuid.toLowerCase()
);
const fromKey = await run({ ...turn1, prompt_cache_key: "my-cache-key" });
check(
  "a prompt_cache_key is hashed into a UUID",
  V4.test(fromKey.headers["x-session-id"]) &&
    fromKey.headers["x-session-id"] !== a.headers["x-session-id"]
);
const fromKey2 = await run({ ...turn2, prompt_cache_key: "my-cache-key" });
check(
  "the same prompt_cache_key gives the same id",
  fromKey.headers["x-session-id"] === fromKey2.headers["x-session-id"]
);
const fromUserId = await run({
  ...turn1,
  metadata: { user_id: `user_abc_account_def_session_${uuid}` },
});
check(
  "Claude Code metadata.user_id session is used",
  fromUserId.headers["x-session-id"] === uuid.toLowerCase()
);
const fromJsonUserId = await run({
  ...turn1,
  metadata: { user_id: JSON.stringify({ session_id: "s-42", account_uuid: "x" }) },
});
check("a JSON metadata.user_id session is hashed", V4.test(fromJsonUserId.headers["x-session-id"]));
const accountOnly = await run({ ...turn1, metadata: { user_id: "user_abc_account_def" } });
check(
  "a user id without a session falls back to the conversation",
  accountOnly.headers["x-session-id"] === a.headers["x-session-id"]
);
const unicode = await run(turn1, "conn-1", { "x-session-id": "sitzung-ä-🙂" });
check("a non-Latin-1 session becomes a header-safe UUID", V4.test(unicode.headers["x-session-id"]));
const control = await run(turn1, "conn-1", { "x-session-id": "bad\nvalue" });
check(
  "a session with control characters is ignored",
  control.headers["x-session-id"] === a.headers["x-session-id"]
);
const long = await run(turn1, "conn-1", { "x-session-id": "x".repeat(300) });
check(
  "an over-long session is ignored",
  long.headers["x-session-id"] === a.headers["x-session-id"]
);

// Nothing to key on: random, but still a UUID.
const r1 = commandCodeSessionId({ body: {}, params: {}, tenantKey: "t" });
const r2 = commandCodeSessionId({ body: {}, params: {}, tenantKey: "t" });
check("no conversation gives a random UUID each time", isCommandCodeThreadId(r1) && r1 !== r2);
check(
  "odd inputs do not throw",
  (() => {
    try {
      commandCodeSessionId({
        body: null,
        params: { messages: "x", system: 5 } as never,
        clientHeaders: null,
        tenantKey: "",
      });
      commandCodeSessionId({
        body: { metadata: { user_id: 7 } },
        params: { messages: [null, 1] } as never,
        tenantKey: "t",
      });
      return true;
    } catch {
      return false;
    }
  })()
);

// Cost: hashing once per request.
const t0 = performance.now();
for (let i = 0; i < 2000; i++)
  commandCodeSessionId({
    body: turn2,
    params: { system: "Be brief.", messages: turn2.messages },
    tenantKey: "conn-1",
  });
const per = (performance.now() - t0) / 2000;
check(`perf: one id ${per.toFixed(4)} ms`, per < 0.5);

process.stdout.write(
  failed === 0 ? "PASS  check-cache-commandcode-session\n" : `FAIL  ${failed} case(s)\n`
);
process.exit(failed === 0 ? 0 : 1);
