// Adobe Firefly video: the whole wait a request names (timeout_ms) stays inside the shared poll
// bound (open-sse/utils/pollBounds.ts, 30 minutes), as for the other media tasks. Before, a
// timeout_ms of 1e12 kept the request open and polled the owner's Adobe account every 3 s for as
// long as the job stayed pending. A clock moved forward by the fake upstream stands in for the
// minutes, so the check takes seconds. In-process; no server, no network. Run from the repository
// root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-firefly-video-wait.mts
process.on("warning", () => {});
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
const write = (line: string) => process.stdout.write(line + "\n");
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

// The Firefly session spaces live submits 12 s apart; each case here submits one job, and that
// gap would push the second case past its window. The poll bound under test is not touched.
process.env.ADOBE_FIREFLY_MIN_SUBMIT_GAP_MS = "0";
// The Firefly session id is keyed with the install key, which the server's start makes from
// API_KEY_SECRET; this check calls the handler directly, without that start.
process.env.API_KEY_SECRET ||= "fake-check-secret-0000000000000000";

const { handleAdobeFireflyVideoGeneration } =
  await import("../../open-sse/handlers/videoGeneration/adobeFireflyHandler.ts");

// The import chain patches globalThis.fetch (open-sse/utils/proxyFetch.ts). This check passes
// its own fetchImpl; any call to the global fetch is counted as an error and answered locally.
let strayCalls = 0;
const strayFetch = (async () => {
  strayCalls++;
  return new Response("{}", { status: 500 });
}) as typeof fetch;
globalThis.fetch = strayFetch;
if (globalThis.fetch !== strayFetch) {
  write("FAIL  the stray-call guard is not in place; no request sent");
  process.exit(1);
}

// A made-up Adobe user token in the shape the client expects, built at run time.
const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const userToken = [
  part({ alg: "RS256", typ: "JWT" }),
  part({ user_id: "alpha@AdobeID", type: "access_token", note: "made-up value for a check" }),
  "made" + "up".repeat(20),
].join(".");

const realNow = Date.now.bind(Date);
let offset = 0;
Date.now = () => realNow() + offset;

type Plan = { stepMs: number; doneAfter?: number };
// Only the case that runs now moves the clock: a wait left open by an earlier case (before the
// mend) keeps polling in the background and must not change the time of the next case.
let current = 0;
const run = (body: Record<string, unknown>, plan: Plan) => {
  let polls = 0;
  const caseNumber = ++current;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const method = (init?.method || "GET").toUpperCase();
    const json = (v: unknown) =>
      new Response(JSON.stringify(v), { status: 200, headers: { "content-type": "application/json" } });
    if (method === "POST") return json({ links: { result: { href: "https://video.test/jobs/result/job-1" } } });
    if (caseNumber !== current) return json({ status: "RUNNING" });
    polls++;
    offset += plan.stepMs;
    if (plan.doneAfter && polls >= plan.doneAfter) {
      return json({ status: "COMPLETED", outputs: [{ video: { presignedUrl: "https://video.test/out.mp4" } }] });
    }
    return json({ status: "RUNNING" });
  }) as typeof fetch;
  const result = handleAdobeFireflyVideoGeneration({
    model: "veo-3",
    provider: "adobe-firefly",
    body: { prompt: "a boat in the harbour", ...body },
    credentials: { accessToken: userToken },
    fetchImpl,
  }) as Promise<{ success: boolean; status?: number; data?: { data: Array<{ url: string }> } }>;
  return { result, polls: () => polls };
};

const within = <T,>(ms: number, p: Promise<T>) =>
  Promise.race([p, new Promise<"open">((r) => setTimeout(() => r("open"), ms).unref())]);

// 1. A huge timeout_ms: the wait ends at the 30-minute bound (each poll moves the clock 31 min).
{
  offset = 0;
  const r = run({ timeout_ms: 1e12 }, { stepMs: 31 * 60_000 });
  const outcome = await within(9000, r.result);
  check(
    "timeout_ms=1e12 ends with a timeout once 30 minutes have passed",
    outcome !== "open" && !outcome.success && outcome.status === 504,
    outcome === "open" ? `still open after ${r.polls()} polls` : `status ${outcome.status}, ${r.polls()} polls`
  );
  check("timeout_ms=1e12 polls once, not on and on", r.polls() === 1, `${r.polls()} polls`);
}

// 2. A timeout under the bound is kept: 20 minutes, the clock moves 10 minutes per poll.
{
  offset = 0;
  const r = run({ timeout_ms: 20 * 60_000 }, { stepMs: 10 * 60_000 });
  const outcome = await within(12000, r.result);
  check(
    "timeout_ms of 20 minutes is kept (two polls, then a timeout)",
    outcome !== "open" && outcome.status === 504 && r.polls() === 2,
    outcome === "open" ? "still open" : `status ${outcome.status}, ${r.polls()} polls`
  );
}

// 3. The normal flow: no timeout_ms, the job is done on the first poll.
{
  offset = 0;
  const r = run({}, { stepMs: 1000, doneAfter: 1 });
  const outcome = await within(9000, r.result);
  check(
    "a job done on the first poll gives its video as before",
    outcome !== "open" && outcome.success && outcome.data?.data[0]?.url === "https://video.test/out.mp4",
    outcome === "open" ? "still open" : JSON.stringify(outcome).slice(0, 120)
  );
}

check("no request went to the global fetch", strayCalls === 0, `${strayCalls} stray calls`);
Date.now = realNow;
if (failed) process.exitCode = 1;
process.exit();
