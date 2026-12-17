// A Kiro model that one account cannot use for a while, while the account still serves the other
// models: Kiro then refuses every request for that model before answering, with no refusal
// category ("content filtered"), or answers 402 "You have reached the limit for overages.". Before,
// the first reached the client as an empty answer (and the fallback model was asked on the same
// account, which refused too), the second held the whole account back until the month's end.
// Now that model is locked on that account only, with a reason and an end the dashboard shows,
// and the request goes to the next account; a refusal with a category (about the request) is
// handled as before. Fake data only; no network. Run from the repository root:
//   sh tests/checks/run.sh check-kiro-model-unavailable.mts
for (const level of ["log", "info", "debug"] as const) console[level] = () => {};
const { KiroExecutor } = await import("../../open-sse/executors/kiro.ts");
const { crc32 } = await import("../../open-sse/executors/kiro/eventstream.ts");
const { isModelLocked, getModelLockoutInfo } =
  await import("../../open-sse/services/accountFallback.ts");
const { kiroModelLockKind, resetKiroModelLockRepeats } =
  await import("../../open-sse/services/kiroModelLocks.ts");
const { markAccountUnavailable } = await import("../../src/sse/services/auth.ts");
const { createProviderConnection, getProviderConnections } =
  await import("../../src/lib/db/providers.ts");
const { readFileSync } = await import("node:fs");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
type Json = any;

const enc = new TextEncoder();
function frame(eventType: string, payload: unknown, headers?: string[][]): Uint8Array {
  const headerBytes: number[] = [];
  for (const [name, value] of headers || [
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
const concat = (parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};
// A body delivered in pieces of `size` bytes, so frames are split across network chunks.
function chunked(bytes: Uint8Array, size: number): ReadableStream<Uint8Array> {
  let o = 0;
  return new ReadableStream({
    pull(c) {
      if (o >= bytes.length) return c.close();
      c.enqueue(bytes.subarray(o, o + size));
      o += size;
    },
  });
}

const offRefusal = (withDetails: boolean) =>
  concat([
    frame(
      "metadataEvent",
      withDetails
        ? {
            stopReason: "CONTENT_FILTERED",
            stopDetails: {
              refusal: {
                explanation:
                  "The selected model cannot continue this conversation. Please select a different model.",
              },
            },
          }
        : { stopReason: "CONTENT_FILTERED" }
    ),
    frame("contextUsageEvent", { contextUsagePercentage: 1 }),
  ]);
const cyber = concat([
  frame("metadataEvent", {
    stopReason: "CONTENT_FILTERED",
    stopDetails: {
      refusal: { category: "CYBER", explanation: "Please select a different model." },
    },
  }),
  frame("contextUsageEvent", { contextUsagePercentage: 1 }),
]);

const realFetch = globalThis.fetch;
async function run(model: string, answers: Uint8Array[]) {
  let calls = 0;
  globalThis.fetch = (async () => {
    const bytes = answers[Math.min(calls++, answers.length - 1)];
    return new Response(chunked(bytes, 41), { status: 200 });
  }) as never;
  try {
    const result = await new KiroExecutor().execute({
      model,
      body: { model, messages: [{ role: "user", content: "hello" }], stream: true },
      stream: true,
      credentials: {
        accessToken: "t",
        connectionId: "conn-a",
        providerSpecificData: {
          profileArn: "arn:aws:codewhisperer:us-east-1:1:profile/X",
          authMethod: "builder-id",
        },
      },
      log: { warn: () => {}, info: () => {}, debug: () => {} },
    } as never);
    const text = await result.response.text();
    return { status: result.response.status, text, calls };
  } finally {
    globalThis.fetch = realFetch;
  }
}

// 1. The executor: a refusal with no category before any content is "model off on this account"
for (const withDetails of [false, true]) {
  const r = await run("claude-opus-5.5", [offRefusal(withDetails), offRefusal(withDetails)]);
  let body: Json = {};
  try {
    body = JSON.parse(r.text);
  } catch {}
  check(
    `no category${withDetails ? " (explanation only)" : ""}: an error for another account, not an empty answer`,
    r.status === 429 && body?.reason === "KIRO_MODEL_UNAVAILABLE",
    `${r.status} ${r.text.slice(0, 120)}`
  );
  check(
    `no category${withDetails ? " (explanation only)" : ""}: the fallback model is not asked on this account`,
    r.calls === 1,
    String(r.calls)
  );
}
{
  const r = await run("claude-sonnet-5.5", [cyber, cyber]);
  check(
    "a refusal with a category (about the request) is still a refusal answer",
    r.status === 200 && /refusal|content_filter/.test(r.text),
    `${r.status}`
  );
}

// 2. What each failure means
check(
  "the executor's code means model off",
  kiroModelLockKind(429, "Kiro has switched", { code: "KIRO_MODEL_UNAVAILABLE" }) === "off"
);
check(
  "402 limit for overages means the model's limit on this account",
  kiroModelLockKind(402, "[402]: You have reached the limit for overages.") === "limit"
);
check(
  "402 plain monthly limit is not a model lock (the account is held as before)",
  kiroModelLockKind(402, "You have reached the limit.") === null
);
check("a 500 high load is not a model lock", kiroModelLockKind(500, "high load") === null);

// 3. The account: only that model is locked, the request goes on, the account is not held
const conn: Json = await createProviderConnection({
  provider: "kiro",
  authType: "oauth",
  name: "kiro-a",
  accessToken: "t",
  isActive: true,
});
const other: Json = await createProviderConnection({
  provider: "kiro",
  authType: "oauth",
  name: "kiro-b",
  accessToken: "t2",
  isActive: true,
});
resetKiroModelLockRepeats();
{
  const res: Json = await markAccountUnavailable(
    conn.id,
    429,
    "Kiro has switched this model off on this account for now.",
    "kiro",
    "claude-opus-5.5",
    null,
    { structuredError: { code: "KIRO_MODEL_UNAVAILABLE" } }
  );
  check("model off: the request goes to another account", res.shouldFallback === true);
  check("model off: no account cooldown", !res.cooldownMs, String(res.cooldownMs));
  check(
    "model off: that model is locked on that account",
    isModelLocked("kiro", conn.id, "claude-opus-5.5")
  );
  check(
    "model off: the other models of that account are not",
    !isModelLocked("kiro", conn.id, "claude-sonnet-5.5") &&
      !isModelLocked("kiro", conn.id, "claude-haiku-5.5")
  );
  check(
    "model off: the same model on another account is not",
    !isModelLocked("kiro", other.id, "claude-opus-5.5")
  );
  const info: Json = getModelLockoutInfo("kiro", conn.id, "claude-opus-5.5");
  check(
    "model off: reason and about 10 minutes",
    info?.reason === "kiro_model_unavailable" &&
      info.remainingMs > 9 * 60_000 &&
      info.remainingMs <= 10 * 60_000,
    JSON.stringify(info)
  );
  await markAccountUnavailable(conn.id, 429, "x", "kiro", "claude-opus-5.5", null, {
    structuredError: { code: "KIRO_MODEL_UNAVAILABLE" },
  });
  const again: Json = getModelLockoutInfo("kiro", conn.id, "claude-opus-5.5");
  check(
    "model off again: a longer cooldown (30 minutes)",
    again?.remainingMs > 29 * 60_000 && again.remainingMs <= 30 * 60_000,
    JSON.stringify(again)
  );
}
{
  const res: Json = await markAccountUnavailable(
    other.id,
    402,
    "[402]: You have reached the limit for overages.",
    "kiro",
    "claude-opus-5.5",
    null,
    {}
  );
  check("overage limit: the request goes to another account", res.shouldFallback === true);
  const info: Json = getModelLockoutInfo("kiro", other.id, "claude-opus-5.5");
  check(
    "overage limit: that model on that account, reason, about an hour",
    info?.reason === "kiro_model_limit" && info.remainingMs > 59 * 60_000,
    JSON.stringify(info)
  );
  check(
    "overage limit: the account's other models are not locked",
    !isModelLocked("kiro", other.id, "claude-sonnet-5.5")
  );
  const rows: Json[] = (await getProviderConnections({ provider: "kiro" })) as Json[];
  const row = rows.find((r) => r.id === other.id);
  check(
    "overage limit: the account is not held back until the month's end",
    !row?.rateLimitedUntil || Date.parse(row.rateLimitedUntil) <= Date.now(),
    String(row?.rateLimitedUntil)
  );
}

// 4. One request can never lock a model on every account: after three accounts in a few minutes
// a further refusal with no category is passed on as the refusal it is
{
  const { mayTreatKiroRefusalAsModelOff, lockKiroModel } =
    await import("../../open-sse/services/kiroModelLocks.ts");
  resetKiroModelLockRepeats();
  const m = "claude-opus-4.8";
  check("burst: the first account may be locked", mayTreatKiroRefusalAsModelOff("k1", m));
  lockKiroModel("k1", m, "off");
  lockKiroModel("k2", m, "off");
  check("burst: a third account may be locked", mayTreatKiroRefusalAsModelOff("k3", m));
  lockKiroModel("k3", m, "off");
  check("burst: a fourth account is not", !mayTreatKiroRefusalAsModelOff("k4", m));
  check(
    "burst: another model is not affected",
    mayTreatKiroRefusalAsModelOff("k4", "claude-opus-5.5")
  );
  check(
    "burst: after the window it may again",
    mayTreatKiroRefusalAsModelOff("k4", m, Date.now() + 6 * 60_000)
  );
}

// 5. The dashboard: the lock says what and until when
{
  const route = readFileSync("src/app/api/resilience/connections/route.ts", "utf8");
  check("the Resilience API gives each lock its end", /until:/.test(route));
  const en = JSON.parse(readFileSync("src/i18n/messages/en.json", "utf8"));
  const texts = JSON.stringify(en);
  check(
    "the dashboard names both reasons in English",
    /Model unavailable on this account/.test(texts) && /limit reached on this account/i.test(texts)
  );
}

if (failed) process.exitCode = 1;
