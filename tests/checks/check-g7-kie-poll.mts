// Waits a request names: the KIE task poll (image, music, video, speech, transcription) keeps
// its interval inside fixed bounds whatever poll_interval_ms the request sends (above 2^31-1 ms
// a timer fires at once, so an unbounded interval became a tight loop of requests to the
// upstream), and a huge timeout_ms is capped.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-g7-kie-poll.mts
process.on("warning", () => {});

const { kieExecutor } = await import("../../open-sse/executors/kie.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const within = <T,>(ms: number, p: Promise<T>) =>
  Promise.race([p, new Promise<"open">((r) => setTimeout(() => r("open"), ms).unref())]);

// One fake upstream for every case, answering by task id; a finished case's task is refused,
// so a loop left running never reaches the network or another case's counter.
const handlers = new Map<string, (n: number) => unknown>();
const counts = new Map<string, number>();
globalThis.fetch = (async (input: string | URL | Request) => {
  const taskId = new URL(String(input instanceof Request ? input.url : input)).searchParams.get(
    "taskId"
  );
  const handler = taskId ? handlers.get(taskId) : undefined;
  if (!taskId || !handler) throw new Error("case finished");
  const n = (counts.get(taskId) ?? 0) + 1;
  counts.set(taskId, n);
  return new Response(JSON.stringify(handler(n)), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}) as typeof fetch;

let caseNo = 0;
async function countPolls(pollIntervalMs: number, answer: (n: number) => unknown) {
  const taskId = `task-${++caseNo}`;
  handlers.set(taskId, answer);
  const p = kieExecutor
    .pollTask({
      statusUrl: "https://kie.test/api/v1/jobs/recordInfo",
      taskId,
      token: "token-for-check",
      timeoutMs: 60_000,
      pollIntervalMs,
    })
    .catch((err: unknown) => err);
  const outcome = await within(1000, p);
  handlers.delete(taskId);
  return { polls: counts.get(taskId) ?? 0, outcome };
}

const pending = () => ({ code: 200, data: { state: "generating" } });

for (const interval of [1e12, -5, 0, 0.001]) {
  const { polls } = await countPolls(interval, pending);
  check(
    `KIE poll_interval_ms ${interval} does not poll in a tight loop`,
    polls <= 5,
    `${polls} polls in 1 s`
  );
}

{
  const { polls, outcome } = await countPolls(300, (n) =>
    n < 2 ? pending() : { code: 200, data: { state: "success", resultJson: "{}" } }
  );
  const state = outcome === "open" ? "open" : (outcome as { state?: string }).state;
  check(
    "a pending KIE task then success still finishes",
    state === "success" && polls === 2,
    `state=${state}, polls=${polls}`
  );
}

// A huge timeout_ms is capped: the clock passing the cap ends the wait with a 504.
{
  const realNow = Date.now;
  let shift = 0;
  Date.now = () => realNow() + shift;
  const taskId = `task-${++caseNo}`;
  handlers.set(taskId, () => {
    shift += 20 * 60_000; // twenty minutes pass at every poll
    return pending();
  });
  const p = kieExecutor
    .pollTask({
      statusUrl: "https://kie.test/api/v1/jobs/recordInfo",
      taskId,
      token: "token-for-check",
      timeoutMs: 1e12,
      pollIntervalMs: 300,
    })
    .catch((err: unknown) => err);
  const outcome = await within(3000, p);
  Date.now = realNow;
  handlers.delete(taskId);
  const status = outcome === "open" ? "still open" : (outcome as { status?: number }).status;
  check(
    "a huge KIE timeout_ms is capped: the wait ends with 504",
    status === 504,
    `outcome: ${status}`
  );
}

console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
