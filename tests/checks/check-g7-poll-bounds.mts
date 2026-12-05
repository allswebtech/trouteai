// Waits a request names for an upstream media task (poll_interval_ms, timeout_ms, poll_timeout_ms)
// stay inside fixed bounds (open-sse/utils/pollBounds.ts): a huge interval must not turn the poll
// into a tight loop of requests (a timer above 2^31-1 ms fires at once). In-process, fake upstream.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-g7-poll-bounds.mts
process.on("warning", () => {});
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
const write = (line: string) => process.stdout.write(line + "\n");
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

let polls = 0;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const method = (init?.method || "GET").toUpperCase();
  const json = (v: unknown) =>
    new Response(JSON.stringify(v), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  if (method === "POST")
    return json({ task_id: "t1", output: { task_id: "t1" }, request_id: "r1", data: { task_id: "t1" } });
  polls++;
  return json({
    output: { task_status: "RUNNING" },
    status: "pending",
    data: { status: "IN_PROGRESS" },
  });
}) as typeof fetch;

const HUGE = 1e12;
async function pollsIn(ms: number, start: () => Promise<unknown>) {
  polls = 0;
  void start().catch(() => {});
  await new Promise((r) => setTimeout(r, ms));
  return polls;
}

const { boundPollIntervalMs, boundPollTimeoutMs, POLL_INTERVAL_MS_MAX, POLL_TIMEOUT_MS_MAX } =
  await import("../../open-sse/utils/pollBounds.ts");
check("a huge interval is capped", boundPollIntervalMs(HUGE) === POLL_INTERVAL_MS_MAX);
check("a tiny interval is raised", boundPollIntervalMs(1) === 250);
check("a normal interval is kept", boundPollIntervalMs(2500) === 2500);
check("a huge timeout is capped", boundPollTimeoutMs(HUGE) === POLL_TIMEOUT_MS_MAX);
check("a normal timeout is kept", boundPollTimeoutMs(300000) === 300000);

const { handleDashscopeVideoGeneration } =
  await import("../../open-sse/handlers/videoGeneration/dashscopeHandler.ts");
let n = await pollsIn(300, () =>
  handleDashscopeVideoGeneration({
    model: "wan2.1-t2v-turbo",
    provider: "dashscope",
    providerConfig: {
      baseUrl: "http://upstream.invalid/api/v1",
      statusUrl: "http://upstream.invalid/tasks",
    },
    body: { prompt: "p", poll_interval_ms: HUGE, timeout_ms: HUGE },
    credentials: { apiKey: "fake-key" },
  } as any)
);
check("DashScope: a huge poll_interval_ms sends no burst of polls", n <= 1, `${n} polls in 300 ms`);

const { handleXaiVideoGeneration } =
  await import("../../open-sse/handlers/videoGeneration/xaiGrokImagineHandler.ts");
n = await pollsIn(300, () =>
  handleXaiVideoGeneration({
    model: "grok-imagine-video",
    provider: "xai",
    providerConfig: { baseUrl: "http://upstream.invalid/v1" },
    body: { prompt: "p", poll_interval_ms: HUGE, timeout_ms: HUGE },
    credentials: { apiKey: "fake-key" },
  } as any)
);
check("xAI video: a huge poll_interval_ms sends no burst of polls", n <= 1, `${n} polls in 300 ms`);

const { handleFreepikImageGeneration } =
  await import("../../open-sse/handlers/imageGeneration/providers/freepik.ts");
n = await pollsIn(300, () =>
  handleFreepikImageGeneration({
    model: "mystic",
    provider: "freepik",
    providerConfig: { baseUrl: "http://upstream.invalid/v1/ai/mystic" },
    body: { prompt: "p", poll_interval_ms: HUGE, poll_timeout_ms: HUGE },
    credentials: { apiKey: "fake-key" },
  } as any)
);
check("Freepik: a huge poll_interval_ms sends no burst of polls", n <= 1, `${n} polls in 300 ms`);

const { handleNovitaVideoGeneration } =
  await import("../../open-sse/handlers/videoGeneration/novitaHandler.ts");
n = await pollsIn(300, () =>
  handleNovitaVideoGeneration({
    model: "kling-v2.1-t2v",
    provider: "novita",
    providerConfig: { baseUrl: "http://upstream.invalid/v3/async" },
    body: { prompt: "p", poll_interval_ms: HUGE, timeout_ms: HUGE },
    credentials: { apiKey: "fake-key" },
  } as any)
);
check("Novita video: a huge poll_interval_ms sends no burst of polls", n <= 1, `${n} polls in 300 ms`);
check("a huge interval just over the most is capped", boundPollIntervalMs(POLL_INTERVAL_MS_MAX + 1) === POLL_INTERVAL_MS_MAX);
check("NaN interval is the least", boundPollIntervalMs(Number.NaN) === 250);
check("NaN timeout is the most", boundPollTimeoutMs(Number.NaN) === POLL_TIMEOUT_MS_MAX);

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
