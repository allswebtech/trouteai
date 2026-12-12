// Credential selection can answer with a verdict instead of an account: the model has no endpoint
// on the provider's accounts ({ modelUnavailable }), the account's exclusive lease is busy
// ({ leaseUnavailable }), every account needs reconnecting ({ allExpired }), a managed lease
// refusal or wait ({ leaseRequired }, { leaseFenceStale }, { leaseConnectionMismatch },
// { waitingForCapacity }), a lease claimed without the account's secrets, or the key's connection
// scope hid every account ({ blockedByKeyPolicy }). The /v1 routes that dispatch with the selected
// account (classify, segment, ocr, rerank, provider embeddings, session leases) refuse each
// verdict with its own answer instead of dispatching with it. In-process, a throwaway database,
// no network.
//   sh tests/checks/run.sh check-api-v1-unusable-selection.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
process.env.API_KEY_SECRET ||= "fake-check-secret-0000000000000000";
process.env.INITIAL_PASSWORD = "fake-initial-password-0000";

import { readFileSync } from "node:fs";

const {
  isSelectionVerdict,
  isUnusableSelection,
  selectionVerdictResponse,
  unusableSelectionResponse,
} = await import("../../src/app/api/v1/_shared/unusableSelection.ts");
const { createApiKey } = await import("../../src/lib/db/apiKeys.ts");
const { createProviderConnection } = await import("../../src/lib/db/providers.ts");
const leasesRoute = await import("../../src/app/api/v1/session-leases/route.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

let outbound = 0;
globalThis.fetch = (async () => {
  outbound++;
  throw new Error("no network in this check");
}) as typeof fetch;

// ── which results are verdicts ────────────────────────────────────────────────────────────────
const verdicts: [string, unknown, boolean][] = [
  ["model unavailable", { modelUnavailable: true }, true],
  ["lease busy", { leaseUnavailable: true, selectedConnectionId: "c", retryHintAtMs: 1 }, true],
  ["an account", { apiKey: "fake-key", connectionId: "c" }, false],
  ["an env account", { apiKey: "fake-key", accessToken: null, connectionId: "env" }, false],
  ["modelUnavailable false", { modelUnavailable: false, apiKey: "fake-key" }, false],
  ["leaseUnavailable as text", { leaseUnavailable: "true" }, false],
  ["all rate limited", { allRateLimited: true }, false],
  ["key scope blocked", { blockedByKeyPolicy: true, blockedCount: 1 }, false],
  ["null", null, false],
  ["undefined", undefined, false],
  ["a string", "modelUnavailable", false],
  ["a number", 1, false],
  ["an empty object", {}, false],
];
for (const [label, value, want] of verdicts) {
  check(`verdict test: ${label} -> ${want}`, isUnusableSelection(value) === want);
}

const body = async (res: Response) => JSON.parse(await res.text());

// ── the wider test the dispatching routes use ─────────────────────────────────────────────────
const anyVerdict: [string, unknown, boolean][] = [
  ["model unavailable", { modelUnavailable: true }, true],
  ["lease busy", { leaseUnavailable: true }, true],
  ["all expired", { allExpired: true, expiredCount: 2, expiredStatus: "expired" }, true],
  ["lease required", { leaseRequired: true }, true],
  ["lease fence stale", { leaseFenceStale: true }, true],
  ["lease connection mismatch", { leaseConnectionMismatch: true }, true],
  ["waiting for capacity", { waitingForCapacity: true, eligibleCount: 2, freeCount: 0 }, true],
  ["a lease without the account's secrets", { exclusiveLease: { generation: 1 } }, true],
  ["an account with its lease", { exclusiveLease: { generation: 1 }, apiKey: "fake-key" }, false],
  ["an OAuth account with its lease", { exclusiveLease: {}, accessToken: "fake-token" }, false],
  ["an account", { apiKey: "fake-key", connectionId: "c" }, false],
  ["the keyless account", { authType: "none", apiKey: null, connectionId: "noauth" }, false],
  ["all expired false", { allExpired: false, apiKey: "fake-key" }, false],
  ["a lease flag as text", { leaseRequired: "true" }, false],
  ["all rate limited (each route answers it)", { allRateLimited: true, retryAfter: "x" }, false],
  ["key scope blocked (each route answers it)", { blockedByKeyPolicy: true }, false],
  ["null", null, false],
  ["an empty object", {}, false],
];
for (const [label, value, want] of anyVerdict) {
  check(`any verdict: ${label} -> ${want}`, isSelectionVerdict(value) === want);
}
{
  const res = selectionVerdictResponse(
    { allExpired: true, expiredCount: 2, expiredStatus: "expired" },
    "jina-ai"
  );
  const text = await res.text();
  check(
    "all expired: 401 that says to reconnect",
    res.status === 401 && text.includes("reconnect"),
    `${res.status} ${text.slice(0, 120)}`
  );
}
{
  const res = selectionVerdictResponse(
    { allExpired: true, expiredCount: 1, expiredStatus: "credits_exhausted" },
    "jina-ai"
  );
  check("all out of credit: 402", res.status === 402, String(res.status));
}
for (const flag of ["leaseRequired", "leaseFenceStale", "leaseConnectionMismatch"] as const) {
  const res = selectionVerdictResponse({ [flag]: true }, "openai");
  const json = await body(res);
  const code = flag.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase();
  check(
    `${flag}: 409 ${code}`,
    res.status === 409 && json?.error?.code === code,
    `${res.status} ${json?.error?.code}`
  );
}
{
  const res = selectionVerdictResponse(
    { waitingForCapacity: true, eligibleCount: 2, freeCount: 0 },
    "openai"
  );
  const json = await body(res);
  check(
    "waiting for capacity: 429 LEASE_CAPACITY_UNAVAILABLE",
    res.status === 429 && json?.error?.code === "LEASE_CAPACITY_UNAVAILABLE",
    `${res.status} ${json?.error?.code}`
  );
}
{
  const res = selectionVerdictResponse({ modelUnavailable: true }, "openai");
  check("model unavailable through the wider answer: 404", res.status === 404, String(res.status));
}
{
  const res = selectionVerdictResponse({ exclusiveLease: { generation: 1 } }, "openai");
  check(
    "a lease without secrets is never sent upstream: an error answer",
    res.status >= 400,
    String(res.status)
  );
}

// ── the answers ───────────────────────────────────────────────────────────────────────────────
{
  const res = unusableSelectionResponse({ modelUnavailable: true });
  const json = await body(res);
  check("model unavailable: 404", res.status === 404, String(res.status));
  check("model unavailable: code model_not_found", json?.error?.code === "model_not_found");
}
{
  const res = unusableSelectionResponse({
    leaseUnavailable: true,
    retryHintAtMs: Date.now() + 30_000,
  });
  const json = await body(res);
  const retry = Number(res.headers.get("retry-after"));
  check("lease busy: 503", res.status === 503, String(res.status));
  check("lease busy: code antigravity_pool_busy", json?.error?.code === "antigravity_pool_busy");
  check("lease busy: Retry-After from the hint", retry >= 29 && retry <= 31, String(retry));
}
for (const [label, hint] of [
  ["in the past", Date.now() - 60_000],
  ["missing", undefined],
  ["not a number", Number.NaN],
  ["infinite", Number.POSITIVE_INFINITY],
] as const) {
  const res = unusableSelectionResponse({ leaseUnavailable: true, retryHintAtMs: hint });
  check(
    `lease busy, hint ${label}: Retry-After 1`,
    res.status === 503 && res.headers.get("retry-after") === "1",
    `${res.status} ${res.headers.get("retry-after")}`
  );
}
{
  const res = unusableSelectionResponse({ leaseUnavailable: true, retryHintAtMs: 0, width: 3 });
  check(
    "lease busy: a widened lease names its width",
    (await res.text()).includes("lease width 3")
  );
}

// ── every dispatching route refuses the verdict where it refuses the key-scope one ────────────
for (const path of [
  "src/app/api/v1/classify/route.ts",
  "src/app/api/v1/segment/route.ts",
  "src/app/api/v1/ocr/route.ts",
  "src/app/api/v1/rerank/route.ts",
  "src/app/api/v1/providers/[provider]/embeddings/route.ts",
]) {
  const src = readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
  const scope = src.split("isKeyScopeBlockedCredentials(credentials)").length - 1;
  const verdict = src.split("isSelectionVerdict(credentials)").length - 1;
  check(
    `${path}: every selection is tested for a verdict`,
    scope > 0 && verdict === scope,
    `${scope}/${verdict}`
  );
}

// A well-formed lease owner (LEASE_OWNER_PATTERN: "vlo_" and 43 url-safe characters).
const LEASE_OWNER = `vlo_${"a".repeat(43)}`;

// ── session leases: a key whose scope hides every account ─────────────────────────────────────
const connection = (await createProviderConnection({
  provider: "openai",
  authType: "apikey",
  name: "plain",
  apiKey: "fake-openai-key-0001",
  isActive: true,
})) as { id: string };
const hidden = (
  (await createApiKey("lease-hidden", "fake-machine-0001", ["lease:exclusive"], {
    allowedConnections: ["not-a-connection-of-this-instance"],
  })) as { key: string }
).key;
const acquire = (key: string, model = "openai/gpt-4o-mini") =>
  leasesRoute.POST(
    new Request("http://localhost/v1/session-leases", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${key}`,
        "X-TRouteAI-Lease-Owner": LEASE_OWNER,
      },
      body: JSON.stringify({ action: "acquire", model }),
    })
  );
{
  const res = await acquire(hidden);
  const json = await body(res);
  check(
    "session lease, scope hides every account: 409 LEASE_NO_ELIGIBLE_CONNECTION, no lease",
    res.status === 409 &&
      json?.error?.code === "LEASE_NO_ELIGIBLE_CONNECTION" &&
      /connection scope/.test(json?.error?.message ?? "") &&
      json?.generation === undefined,
    `${res.status} ${json?.error?.code} ${json?.error?.message}`
  );
  check(
    "session lease, scope hides every account: the answer names no account",
    !JSON.stringify(json).includes(connection.id)
  );
}
{
  const allowed = (
    (await createApiKey("lease-allowed", "fake-machine-0002", ["lease:exclusive"], {
      allowedConnections: [connection.id],
    })) as { key: string }
  ).key;
  const res = await acquire(allowed);
  const json = await body(res);
  check(
    "session lease, scope allows the account: the lease is granted",
    res.status === 200 && json?.generation === 1,
    `${res.status} ${json?.error?.code ?? json?.state}`
  );
}

check("no outbound call", outbound === 0, String(outbound));
if (failed) process.exit(1);
