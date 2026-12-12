// After a 429 the base executor waits 2 s and asks the same URL again (up to two times). That
// wait did not listen to the client's abort signal: a request the client cancelled during the wait
// held on for the rest of it (up to 2 s) before it ended. The wait now ends on the abort, and the
// request ends with the same abort error as before, at once. A 429 followed by a working answer is retried
// as before. fetch answers in place of the provider; no network. Run from the repository root:
//   sh tests/checks/run.sh check-g8-retry-abort.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { getExecutor } = await import("../../open-sse/executors/index.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
// The waits below are real timers; this keeps the process alive through all of them.
const keepAlive = setInterval(() => {}, 1000);

const realFetch = globalThis.fetch;
let calls = 0;
function fakeFetch(answers: number[]) {
  calls = 0;
  globalThis.fetch = (async (_url: unknown, init: { signal?: AbortSignal } = {}) => {
    calls++;
    // As the real fetch does: an aborted signal rejects at once with its reason.
    if (init.signal?.aborted) throw init.signal.reason;
    const status = answers[Math.min(calls - 1, answers.length - 1)];
    const body =
      status === 200
        ? JSON.stringify({
            id: "chatcmpl-1",
            object: "chat.completion",
            choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          })
        : JSON.stringify({ error: { message: "rate limited", type: "rate_limit_error" } });
    return new Response(body, { status, headers: { "content-type": "application/json" } });
  }) as never;
}

async function run(answers: number[], abortAfterMs: number | null) {
  fakeFetch(answers);
  const controller = new AbortController();
  if (abortAfterMs !== null) setTimeout(() => controller.abort(), abortAfterMs);
  const started = Date.now();
  let outcome = "";
  let status = 0;
  try {
    const executor = await getExecutor("openai");
    const result: any = await executor.execute({
      model: "gpt-4o-mini",
      body: { model: "gpt-4o-mini", messages: [{ role: "user", content: "hi" }] },
      stream: false,
      credentials: { apiKey: "fake-" + "test-key", providerSpecificData: {} },
      signal: controller.signal,
      log: null,
    } as never);
    status = result?.response?.status ?? 0;
    outcome = "answered";
  } catch (error) {
    outcome = (error as Error)?.name || "error";
  } finally {
    globalThis.fetch = realFetch;
  }
  return { outcome, status, ms: Date.now() - started, calls };
}

// The client cancels 100 ms into the first 2 s wait.
const cancelled = await run([429, 429, 429], 100);
check("a request cancelled during the 429 wait ends with the abort error", cancelled.outcome === "AbortError", cancelled.outcome);
check("it ends right after the cancel, not after the 2 s wait", cancelled.ms < 1000, `${cancelled.ms} ms`);
check("no answer is asked for after the cancel", cancelled.calls <= 2, `${cancelled.calls} fetch calls`);

// A 429 and then a working answer: retried once after the wait, as before.
const retried = await run([429, 200], null);
check("a 429 then a working answer is retried and answers", retried.outcome === "answered" && retried.status === 200, `${retried.outcome} ${retried.status}`);
// The wait is jittered to between half and all of the 2 s delay (so parallel retries spread).
check("the retry waited 1 to 2 s", retried.ms >= 900 && retried.ms < 4000, `${retried.ms} ms`);
check("the same URL was asked twice", retried.calls === 2, `${retried.calls} fetch calls`);

clearInterval(keepAlive);
process.stdout.write(failed ? `${failed} failed\n` : "all passed\n");
process.exit(failed ? 1 : 0);
