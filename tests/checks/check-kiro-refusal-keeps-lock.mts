// A Kiro refusal before any content does not clear its account's request-rejected cooldown in the
// chat handler (refusedBeforeContent skips clearModelLock). The cooldown is written while the
// refusal is in flight, as the combo does when another request proves the account refuses what
// others answer; after the whole handler, the lock and the account's error are still there. A
// normal answer in the same position clears the lock, so the check sees the clearing path.
// Fake data only; fetch is a stand-in Kiro.
//
//   sh tests/checks/run.sh check-kiro-refusal-keeps-lock.mts
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
process.env.API_KEY_SECRET ||= "fake-check-secret-" + "0000000000000000";
const write = (line: string) => process.stdout.write(line + "\n");
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { crc32 } = await import("../../open-sse/executors/kiro/eventstream.ts");
const { createApiKey } = await import("../../src/lib/db/apiKeys.ts");
const { createProviderConnection, getProviderConnectionById, updateProviderConnection } =
  await import("../../src/lib/db/providers.ts");
const { getModelLockoutInfo, clearModelLock } =
  await import("../../open-sse/services/accountFallback.ts");
const { handleRequestRejectedFailure } =
  await import("../../open-sse/handlers/chatCore/requestRejectedFailure.ts");
const { __resetRequestRejectedStreaksForTests } =
  await import("../../open-sse/services/requestRejectedStreak.ts");
const { handleChat } = await import("../../src/sse/handlers/chat.ts");

const enc = new TextEncoder();
function frame(eventType: string, payload: unknown): Uint8Array {
  const headerBytes: number[] = [];
  for (const [name, value] of [
    [":event-type", eventType],
    [":message-type", "event"],
    [":content-type", "application/json"],
  ]) {
    const n = enc.encode(name);
    const v = enc.encode(value);
    headerBytes.push(n.length, ...n, 7, v.length >> 8, v.length & 0xff, ...v);
  }
  const body = enc.encode(JSON.stringify(payload));
  const total = 12 + headerBytes.length + body.length + 4;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, total);
  view.setUint32(4, headerBytes.length);
  view.setUint32(8, crc32(out.slice(0, 8)));
  out.set(headerBytes, 12);
  out.set(body, 12 + headerBytes.length);
  view.setUint32(total - 4, crc32(out.slice(0, total - 4)));
  return out;
}
const refusal = () => [
  frame("metadataEvent", {
    stopReason: "CONTENT_FILTERED",
    stopDetails: {
      // A refusal about the request carries a category; one with none means the model is
      // switched off on that account (check-kiro-model-unavailable.mts).
      refusal: {
        category: "CYBER",
        explanation: "The selected model cannot continue this conversation.",
      },
    },
  }),
  frame("contextUsageEvent", { contextUsagePercentage: 1 }),
];
const plain = () => [
  frame("assistantResponseEvent", { content: "hello" }),
  frame("metadataEvent", { stopReason: "END_TURN" }),
  frame("contextUsageEvent", { contextUsagePercentage: 1 }),
];
const stream = (frames: Uint8Array[]) =>
  new Response(
    new ReadableStream({
      start(c) {
        for (const f of frames) c.enqueue(f);
        c.close();
      },
    }),
    { status: 200, headers: { "content-type": "application/vnd.amazon.eventstream" } }
  );

const MODEL = "claude-sonnet-5";
const key = (await createApiKey("refusal-lock", "fake-machine-0001")) as { key: string };
const conn = (await createProviderConnection({
  provider: "kiro",
  authType: "oauth",
  name: "kiro-refusal-lock",
  accessToken: "fake-kiro-token-refusal-lock",
  refreshToken: null,
  expiresAt: new Date(Date.now() + 50 * 60 * 1000).toISOString(),
  providerSpecificData: { authMethod: "idc", region: "us-east-1" },
  testStatus: "active",
  isActive: true,
})) as { id: string };

let answer: () => Uint8Array[] = refusal;
let chatCalls = 0;
globalThis.fetch = (async (input: unknown) => {
  const url = String(input instanceof Request ? input.url : input);
  if (!url.includes("generateAssistantResponse")) {
    return new Response(JSON.stringify({ profiles: [] }), { status: 200 });
  }
  chatCalls++;
  // While this answer is in flight, the account's request-rejected cooldown is written.
  await handleRequestRejectedFailure({
    connectionId: conn.id,
    provider: "kiro",
    targetModel: MODEL,
    statusCode: 200,
    message: "Refused 3 requests in 10 minutes that another account answered",
  });
  return stream(answer());
}) as typeof fetch;

const fresh = async () => {
  clearModelLock("kiro", conn.id, MODEL);
  __resetRequestRejectedStreaksForTests();
  await updateProviderConnection(conn.id, {
    lastErrorType: null,
    lastError: null,
    lastErrorAt: null,
    errorCode: null,
    testStatus: "active",
  } as never);
};
const ask = async (streamed: boolean) => {
  const body = {
    model: `kiro/${MODEL}`,
    max_tokens: 50,
    stream: streamed,
    messages: [{ role: "user", content: "Say hello." }],
  };
  const request = new Request("http://localhost/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": key.key,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const res: Response = await handleChat(request, null, body);
  const text = await res.text();
  return {
    status: res.status,
    text,
    leaked: res.headers.get("x-trouteai-refused-before-content"),
  };
};

for (const streamed of [false, true]) {
  const label = streamed ? "stream" : "non-stream";
  await fresh();
  answer = refusal;
  const before = chatCalls;
  const r = await ask(streamed);
  const lock = getModelLockoutInfo("kiro", conn.id, MODEL) as { reason?: string } | null;
  const row = (await getProviderConnectionById(conn.id)) as Record<string, unknown> | null;
  check(
    `${label}: the refusal reaches the client as a refusal, from one Kiro call`,
    r.status === 200 && /refusal/.test(r.text) && chatCalls - before === 1,
    `${r.status} calls=${chatCalls - before}`
  );
  check(
    `${label}: the internal mark is not sent to the client`,
    r.leaked === null,
    String(r.leaked)
  );
  check(
    `${label}: a refusal in flight leaves the request_rejected lock in place`,
    lock?.reason === "request_rejected",
    JSON.stringify(lock)
  );
  check(
    `${label}: a refusal in flight leaves the account's error in place`,
    row?.lastErrorType === "request_rejected",
    String(row?.lastErrorType)
  );

  await fresh();
  answer = plain;
  const p = await ask(streamed);
  const after = getModelLockoutInfo("kiro", conn.id, MODEL);
  check(
    `${label} control: a normal answer in the same position clears the lock`,
    p.status === 200 && p.text.includes("hello") && !after,
    `${p.status} lock=${JSON.stringify(after)}`
  );
}

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
