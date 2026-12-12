// Service modules brought back with the full upstream set: the health-aware account picker,
// the Claude Code billing fingerprint (also re-exported by claudeCodeCompatible), the Claude Web
// cf_clearance refresh (the browser solver is replaced by its test token, so no browser starts
// and nothing leaves the machine), the compression replay bench and the risk-gate entry point.
// In-process, no server.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-services-restored.mts
process.on("warning", () => {});

import { createHash } from "node:crypto";

const { selectAccountP2C, selectAccount } = await import(
  "../../open-sse/services/accountSelector.ts"
);
const fp = await import("../../open-sse/services/claudeCodeFingerprint.ts");
const compatible = await import("../../open-sse/services/claudeCodeCompatible.ts");
const solver = await import("../../open-sse/services/claudeTurnstileSolver.ts");
const refresh = await import("../../open-sse/services/claudeWebAutoRefresh.ts");
const harness = await import("../../open-sse/services/compression/harness/index.ts");
const riskGate = await import("../../open-sse/services/compression/riskGate/index.ts");
const riskGateCore = await import("../../open-sse/services/compression/riskGate/riskGate.ts");
const riskGateStep = await import("../../open-sse/services/compression/riskGate/riskGateStep.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

// ── account picker ──────────────────────────────────────────────────────────
check("p2c: no accounts gives null", selectAccountP2C([]) === null && selectAccountP2C(null) === null);
const lone = { id: "lone" };
check("p2c: one account is returned as is", selectAccountP2C([lone]) === lone);
const healthy = { id: "healthy" };
const degraded = { id: "degraded", backoffLevel: 3, lastError: "429" };
let healthyWins = 0;
for (let i = 0; i < 50; i++) if (selectAccountP2C([degraded, healthy]) === healthy) healthyWins++;
check("p2c: of two, the healthier one always wins", healthyWins === 50, `${healthyWins}/50`);
const three = [{ id: "a" }, { id: "b" }, { id: "c" }];
let rrState: { lastIndex?: number } = {};
const order: string[] = [];
for (let i = 0; i < 4; i++) {
  const r = selectAccount(three, "round-robin", rrState);
  order.push(r.account.id);
  rrState = r.state;
}
check("round-robin cycles and wraps", order.join("") === "abca", order.join(""));
check("fill-first takes the first", selectAccount(three, "fill-first").account.id === "a");
check("an unknown strategy falls back to fill-first", selectAccount(three, "bogus").account.id === "a");
check("random picks one of the accounts", three.includes(selectAccount(three, "random").account));
check("p2c strategy picks one of the accounts", three.includes(selectAccount(three, "p2c").account));
const empty = selectAccount([], "round-robin", { lastIndex: 4 });
check("no accounts: null and the state unchanged", empty.account === null && empty.state.lastIndex === 4);

// ── Claude Code fingerprint ─────────────────────────────────────────────────
const msg = "Please review the attached diff carefully";
const expected = createHash("sha256")
  .update(`59cf53e54c78${msg[4]}${msg[7]}${msg[20]}2.1.0`)
  .digest("hex")
  .slice(0, 3);
check("fingerprint: 3 hex chars from salt, chars 4/7/20 and version", fp.computeFingerprint(msg, "2.1.0") === expected);
const shortExpected = createHash("sha256").update("59cf53e54c78000" + "2.1.0").digest("hex").slice(0, 3);
check("fingerprint: a short message pads the missing chars with 0", fp.computeFingerprint("hi", "2.1.0") === shortExpected);
check("fingerprint: claudeCodeCompatible re-exports the same function", compatible.computeFingerprint === fp.computeFingerprint);
check(
  "first user text: skips system and assistant turns, reads a string",
  fp.extractFirstUserMessageText([
    { role: "system", content: "sys" },
    { role: "assistant", content: "hello" },
    { role: "USER", content: "question" },
  ]) === "question"
);
check(
  "first user text: the first text block of an array",
  fp.extractFirstUserMessageText([
    { role: "user", content: [{ type: "image" }, { type: "text", text: "caption" }] },
  ]) === "caption"
);
check(
  "first user text: a first user turn without text gives empty (later turns are not read)",
  fp.extractFirstUserMessageText([
    { role: "user", content: [{ type: "image" }] },
    { role: "user", content: "later" },
  ]) === ""
);
check("first user text: no messages gives empty", fp.extractFirstUserMessageText(undefined) === "");

// ── Claude Web cf_clearance refresh ─────────────────────────────────────────
check("cookie: an empty cookie gets only the clearance", refresh.injectCfClearance("", "tok") === "cf_clearance=tok");
check(
  "cookie: an existing cookie keeps its parts and gets the clearance",
  refresh.injectCfClearance("sessionKey=abc ", "tok") === "sessionKey=abc; cf_clearance=tok"
);
check(
  "cookie: an old clearance is replaced in place",
  refresh.injectCfClearance("a=1; cf_clearance=old; b=2", "new") === "a=1; cf_clearance=new; b=2"
);
solver.clearCfClearanceCache();
check("cache: empty at first", refresh.getCacheInfo().hasCached === false);
solver.setCfClearanceTokenForTesting("test-clearance-token");
const refreshed = await refresh.refreshCookie("sessionKey=s1");
check(
  "refresh: the token is put into the cookie",
  refreshed.cfClearanceInjected && refreshed.cookie === "sessionKey=s1; cf_clearance=test-clearance-token"
);
const info = refresh.getCacheInfo();
check("cache: filled after a refresh, with time left", info.hasCached && (info.expiresIn ?? 0) > 50 * 60 * 1000, info.message);

let calls = 0;
const retried = await refresh.fetchWithAutoRefresh(async (cookie) => {
  calls++;
  if (calls === 1) throw new Error("HTTP 403 from upstream");
  return cookie;
}, "sessionKey=s2");
check(
  "fetch: a 403 refreshes the clearance once and retries",
  calls === 2 && retried.refreshed && retried.result.includes("cf_clearance=test-clearance-token"),
  `${calls} calls`
);
let otherCalls = 0;
let otherError = "";
try {
  await refresh.fetchWithAutoRefresh(async () => {
    otherCalls++;
    throw new Error("socket hang up");
  }, "x=1");
} catch (err) {
  otherError = (err as Error).message;
}
check("fetch: another error is passed on without a retry", otherCalls === 1 && otherError === "socket hang up");

const seen: string[] = [];
const middleware = refresh.createAutoRefreshMiddleware({ maxRetries: 2 });
const status = [403, 200];
const res = await middleware(
  async (_url, init) => {
    seen.push(init?.headers?.Cookie ?? "");
    return new Response("", { status: status.shift() });
  },
  "https://claude.ai/api/x",
  { headers: { Cookie: "sessionKey=s3" } }
);
check(
  "middleware: a 403 is retried with the refreshed cookie",
  res.status === 200 && seen.length === 2 && seen[1].includes("cf_clearance=test-clearance-token"),
  JSON.stringify(seen)
);
const passed = await middleware(async () => new Response("", { status: 500 }), "https://claude.ai/api/y", {
  headers: { Cookie: "c=1" },
});
check("middleware: a 500 comes back as it is", passed.status === 500);
solver.setCfClearanceTokenForTesting(null);
solver.clearCfClearanceCache();

// ── compression replay bench ────────────────────────────────────────────────
const transcript = harness.requestBodyToTranscript("t1", {
  messages: [
    { role: "system", content: "You are terse." },
    { role: "user", content: [{ type: "text", text: "Deploy service api-gateway on port 8443" }] },
    { role: 7, content: "   " },
  ],
});
check(
  "replay: a captured body becomes turns, a bad role becomes user",
  transcript.turns.length === 3 &&
    transcript.turns[1].content === "Deploy service api-gateway on port 8443" &&
    transcript.turns[2].role === "user"
);
check("replay: a body without messages has no turns", harness.requestBodyToTranscript("t2", "junk").turns.length === 0);
const corpus = harness.transcriptsToCorpus([transcript]);
check(
  "replay: blank turns are left out of the corpus, ids carry the turn index",
  corpus.length === 2 && corpus[1].id === "t1#1" && corpus[1].task === "t1",
  corpus.map((c) => c.id).join(",")
);
const report = await harness.replayTranscripts(
  harness.requestBodiesToTranscripts([{ id: "t1", body: { messages: [{ role: "user", content: "Port 8443 stays open" }] } }]),
  async (input) => input
);
check(
  "replay: an unchanged text keeps full retention and saves nothing",
  report.results.length === 1 && report.meanRetention === 1 && report.meanSavingsPercent === 0,
  JSON.stringify({ r: report.meanRetention, s: report.meanSavingsPercent })
);

// ── risk gate entry point ───────────────────────────────────────────────────
check(
  "risk gate: the entry point exports the gate's own functions",
  riskGate.detectRiskSpans === riskGateCore.detectRiskSpans &&
    riskGate.applyRiskMask === riskGateStep.applyRiskMask &&
    riskGate.restoreRiskBlocks === riskGateStep.restoreRiskBlocks
);

console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
