// A semantic cache hit closes the pending entry of the request it answers, found by that request's
// id, and records it as completed with status 200:
// - two requests in flight for the same model and connection: the one served from the cache is
//   closed, the other one stays pending (closing by model and connection took the oldest one);
// - a request registered under the connection its credentials named, while the call itself carries
//   no connection id: its entry is still closed (it used to stay pending until the sweep);
// - a request with no connection at all: only its counter is taken back, as before;
// - no pending scope given (older callers): the old behaviour.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-cache-hit-pending.mts
process.on("warning", () => {});

const { checkSemanticCache } = await import("../../open-sse/handlers/chatCore/semanticCache.ts");
const { semanticCacheParams, semanticCacheConversation } =
  await import("../../open-sse/handlers/chatCore/semanticCacheStore.ts");
const lib = await import("../../src/lib/semanticCache.ts");
const usage = await import("../../src/lib/usage/usageHistory.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const MODEL = "m-hit";
const PROVIDER = "p-hit";
const body = { messages: [{ role: "user", content: "Name one colour." }], temperature: 0 };
const answer = {
  id: "stored",
  object: "chat.completion",
  model: MODEL,
  choices: [{ index: 0, message: { role: "assistant", content: "Red" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 5, completion_tokens: 1 },
};

let keyNo = 0;
const seed = (apiKeyId: string) => {
  const sig = lib.generateSignature(MODEL, semanticCacheConversation(body), 0, undefined, apiKeyId);
  lib.setCachedResponse(sig, MODEL, answer, 6);
};

const hit = (
  apiKeyId: string,
  connectionId: string | null,
  pendingScope?: { id: string | null; model: string; provider: string; connectionId: string | null }
) =>
  checkSemanticCache({
    semanticCacheEnabled: true,
    body,
    clientRawRequest: { headers: {} },
    model: MODEL,
    provider: PROVIDER,
    stream: false,
    reqLogger: { logConvertedResponse: () => {} },
    effectiveServiceTier: null,
    connectionId,
    startTime: Date.now(),
    log: null,
    persistAttemptLogs: () => {},
    apiKeyId,
    cacheParams: semanticCacheParams(body),
    ...(pendingScope !== undefined ? { pendingScope } : {}),
  });

const modelKey = `${MODEL} (${PROVIDER})`;
const pendingIds = (conn: string) =>
  (usage.getPendingRequests().details?.[conn]?.[modelKey] ?? []).map((d: { id: string }) => d.id);
const byModel = () => usage.getPendingRequests().byModel?.[modelKey] ?? 0;
const scopeOf = (id: string | null | undefined, conn: string | null) => ({
  id: id ?? null,
  model: MODEL,
  provider: PROVIDER,
  connectionId: conn,
});

// 1. Two in flight on one connection; the second one is served from the cache.
{
  usage.clearPendingRequests();
  const apiKeyId = `k${++keyNo}`;
  seed(apiKeyId);
  const first = usage.trackPendingRequest(MODEL, PROVIDER, "conn-A", true);
  const second = usage.trackPendingRequest(MODEL, PROVIDER, "conn-A", true);
  const res = await hit(apiKeyId, "conn-A", scopeOf(second, "conn-A"));
  const left = pendingIds("conn-A");
  check("the hit is served", !!res && res.response.status === 200);
  check(
    "the request served from the cache is closed, the other stays pending",
    left.length === 1 && left[0] === first,
    JSON.stringify(left)
  );
  check("the counter drops by one", byModel() === 1, String(byModel()));
}

// 2. Registered under the credentials' connection, the call itself has none.
{
  usage.clearPendingRequests();
  const apiKeyId = `k${++keyNo}`;
  seed(apiKeyId);
  const id = usage.trackPendingRequest(MODEL, PROVIDER, "conn-B", true);
  await hit(apiKeyId, null, scopeOf(id, "conn-B"));
  check(
    "an entry registered under the credentials' connection is closed",
    pendingIds("conn-B").length === 0 && byModel() === 0,
    `${pendingIds("conn-B").length} pending, counter ${byModel()}`
  );
}

// 3. No connection at all: the counter only.
{
  usage.clearPendingRequests();
  const apiKeyId = `k${++keyNo}`;
  seed(apiKeyId);
  usage.trackPendingRequest(MODEL, PROVIDER, null, true);
  check("a request without a connection is counted", byModel() === 1);
  await hit(apiKeyId, null, scopeOf("not-registered", null));
  check("its counter is taken back", byModel() === 0, String(byModel()));
}

// 4. No scope given: the old behaviour (oldest entry of the connection).
{
  usage.clearPendingRequests();
  const apiKeyId = `k${++keyNo}`;
  seed(apiKeyId);
  usage.trackPendingRequest(MODEL, PROVIDER, "conn-C", true);
  await hit(apiKeyId, "conn-C");
  check("without a scope the entry is still closed", pendingIds("conn-C").length === 0);
}

// 5. A miss leaves the pending entry alone.
{
  usage.clearPendingRequests();
  const id = usage.trackPendingRequest(MODEL, PROVIDER, "conn-D", true);
  const res = await hit(`k${++keyNo}-miss`, "conn-D", scopeOf(id, "conn-D"));
  check("a miss returns null and leaves the entry pending", res === null && pendingIds("conn-D").length === 1);
}

console.log(failed ? `\n${failed} check(s) FAILED` : "\nAll checks passed");
process.exit(failed ? 1 : 0);
