// A high-effort reasoning turn gets a longer upstream start timeout so a slow first byte
// is not killed with a premature 504. The boost reads every effort carrier
// (reasoning_effort, reasoning.effort, output_config.effort) plus Claude extended thinking,
// and only ever raises the timeout — a disabled (0) or already-larger timeout is kept.
// Both start timers get the floor: the outer upstream-start timer (getExecutorTimeoutMs) and
// the executor's own fetch-start timer (BaseExecutor.getFetchStartTimeoutMs). The last section
// runs a real executor with a short timeout against a slow fake upstream to prove a high-effort
// request is no longer aborted by either timer. Fake data only; no network.
//   sh tests/checks/run.sh check-stream-reasoning-timeout.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { requestWantsHighReasoning, getExecutorTimeoutMs } =
  await import("../../open-sse/handlers/chatCore/upstreamTimeouts.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

// requestWantsHighReasoning across carriers.
check(
  "top-level reasoning_effort high",
  requestWantsHighReasoning({ reasoning_effort: "high" }) === true
);
check(
  "top-level reasoning_effort xhigh",
  requestWantsHighReasoning({ reasoning_effort: "xhigh" }) === true
);
check(
  "top-level reasoning_effort MAX (case)",
  requestWantsHighReasoning({ reasoning_effort: "MAX" }) === true
);
check(
  "reasoning.effort high",
  requestWantsHighReasoning({ reasoning: { effort: "high" } }) === true
);
check(
  "output_config.effort max",
  requestWantsHighReasoning({ output_config: { effort: "max" } }) === true
);
check(
  "claude thinking enabled",
  requestWantsHighReasoning({ thinking: { type: "enabled", budget_tokens: 4000 } }) === true
);
check("low effort is not high", requestWantsHighReasoning({ reasoning_effort: "low" }) === false);
check(
  "medium effort is not high",
  requestWantsHighReasoning({ reasoning_effort: "medium" }) === false
);
check("no effort is not high", requestWantsHighReasoning({ messages: [] }) === false);
check(
  "non-object body is not high",
  requestWantsHighReasoning(null) === false && requestWantsHighReasoning("x") === false
);
check(
  "thinking disabled is not high",
  requestWantsHighReasoning({ thinking: { type: "disabled" } }) === false
);
check(
  "claude adaptive thinking without effort (model default high)",
  requestWantsHighReasoning({ thinking: { type: "adaptive" } }) === true
);
check(
  "claude adaptive thinking with explicit high",
  requestWantsHighReasoning({
    thinking: { type: "adaptive" },
    output_config: { effort: "high" },
  }) === true
);
check(
  "claude adaptive thinking with explicit low keeps the normal timeout",
  requestWantsHighReasoning({
    thinking: { type: "adaptive" },
    output_config: { effort: "low" },
  }) === false
);
check(
  "claude adaptive thinking with explicit medium keeps the normal timeout",
  requestWantsHighReasoning({ thinking: { type: "adaptive" }, reasoning_effort: "medium" }) ===
    false
);

// getExecutorTimeoutMs: raise-only behaviour.
const execWith = (ms: number) => ({ getTimeoutMs: () => ms });
check(
  "boost raises a 60s timeout to 180s",
  getExecutorTimeoutMs(execWith(60000), "p", "m", undefined, true) === 180000
);
check(
  "no boost keeps 60s",
  getExecutorTimeoutMs(execWith(60000), "p", "m", undefined, false) === 60000
);
check(
  "boost does not lower a 200s timeout",
  getExecutorTimeoutMs(execWith(200000), "p", "m", undefined, true) === 200000
);
check(
  "boost leaves a disabled (0) timeout disabled",
  getExecutorTimeoutMs(execWith(0), "p", "m", undefined, true) === 0
);
check("no highReasoning arg keeps base", getExecutorTimeoutMs(execWith(60000), "p", "m") === 60000);

// The executor's own fetch-start timer uses the same floor.
const { getExecutor } = await import("../../open-sse/executors/index.ts");
const { executeWithUpstreamStartTimeout } =
  await import("../../open-sse/handlers/chatCore/upstreamTimeouts.ts");
const executor = (await getExecutor("openai")) as any;
const savedConfig = executor.config;
executor.config = { ...savedConfig, timeoutMs: 60000 };
check(
  "executor fetch-start timer: high effort raised to 180s",
  executor.getFetchStartTimeoutMs({ reasoning_effort: "high" }) === 180000
);
check(
  "executor fetch-start timer: low effort keeps 60s",
  executor.getFetchStartTimeoutMs({ reasoning_effort: "low" }) === 60000
);

// End to end: a 150 ms start timeout (both timers) against an upstream that sends its header
// after 600 ms. A low-effort request is aborted by the timer; a high-effort one gets its answer.
const SHORT_MS = 150;
const UPSTREAM_DELAY_MS = 600;
const realFetch = globalThis.fetch;
globalThis.fetch = ((_url: unknown, init: { signal?: AbortSignal } = {}) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(
      () =>
        resolve(
          new Response(
            JSON.stringify({
              id: "c1",
              object: "chat.completion",
              choices: [
                { index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          )
        ),
      UPSTREAM_DELAY_MS
    );
    init.signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(init.signal?.reason ?? new Error("aborted"));
      },
      { once: true }
    );
  })) as never;
executor.config = { ...savedConfig, timeoutMs: SHORT_MS };

async function run(effort: string) {
  const body = {
    model: "gpt-test",
    reasoning_effort: effort,
    messages: [{ role: "user", content: "hi" }],
  };
  const started = Date.now();
  try {
    const result = (await executeWithUpstreamStartTimeout({
      executor,
      provider: "openai",
      model: "gpt-test",
      signal: new AbortController().signal,
      log: null,
      body,
      execute: (signal: AbortSignal) =>
        executor.execute({
          model: "gpt-test",
          body,
          stream: false,
          credentials: { apiKey: "sk-test-fake" },
          signal,
          log: null,
          skipUpstreamRetry: true,
        }),
    })) as { response?: Response };
    return { status: result?.response?.status ?? 0, ms: Date.now() - started, error: "" };
  } catch (error) {
    return { status: 0, ms: Date.now() - started, error: String((error as Error)?.name || error) };
  }
}

try {
  const low = await run("low");
  check(
    "short timer: a low-effort request is still aborted at the start timeout",
    low.status !== 200 && low.ms < UPSTREAM_DELAY_MS,
    `status=${low.status} ms=${low.ms} ${low.error}`
  );
  const high = await run("high");
  check(
    "short timer: a high-effort request is not aborted by either start timer",
    high.status === 200 && high.ms >= UPSTREAM_DELAY_MS,
    `status=${high.status} ms=${high.ms} ${high.error}`
  );
} finally {
  globalThis.fetch = realFetch;
  executor.config = savedConfig;
}

// GLM through chatCore's outer start timer: glm-5.2-max thinks at max effort even when the body
// names no effort, and a connection's default thinking type counts too. The outer timer asks the
// executor (wantsHighReasoningStart), so it gets the floor the executor's own timer has.
{
  const glm = (await getExecutor("glm")) as any;
  const saved = glm.config;
  const answerLate = () =>
    new Promise<{ ok: true }>((resolve) => setTimeout(() => resolve({ ok: true }), 600));
  const outer = async (model: string, config: Record<string, unknown>) => {
    glm.config = { ...saved, ...config, timeoutMs: 150 };
    const started = Date.now();
    try {
      await executeWithUpstreamStartTimeout({
        executor: glm,
        provider: "glm",
        model,
        signal: new AbortController().signal,
        log: null,
        body: { model, messages: [{ role: "user", content: "hi" }] },
        execute: answerLate,
      });
      return { ok: true, ms: Date.now() - started };
    } catch (error) {
      return { ok: false, ms: Date.now() - started, error: String((error as Error)?.name) };
    } finally {
      glm.config = saved;
    }
  };
  const max = await outer("glm-5.2-max", {});
  check(
    "GLM glm-5.2-max, effort-free body: the outer start timer has the reasoning floor",
    max.ok === true && max.ms >= 600,
    JSON.stringify(max)
  );
  const byDefault = await outer("glm-5.2", { requestDefaults: { thinkingType: "enabled" } });
  check(
    "GLM, a connection that turns thinking on by default: the outer timer has the floor",
    byDefault.ok === true,
    JSON.stringify(byDefault)
  );
  const plain = await outer("glm-5.2", {});
  check(
    "GLM glm-5.2 without thinking: the outer timer still ends at the short timeout",
    plain.ok === false && plain.ms < 600,
    JSON.stringify(plain)
  );
  const broken = {
    getTimeoutMs: () => 150,
    wantsHighReasoningStart: () => {
      throw new Error("boom");
    },
  };
  let threw = "";
  try {
    await executeWithUpstreamStartTimeout({
      executor: broken,
      provider: "x",
      model: "m",
      signal: new AbortController().signal,
      log: null,
      body: { messages: [] },
      execute: answerLate,
    });
  } catch (error) {
    threw = String((error as Error)?.name);
  }
  check(
    "an executor whose own check throws keeps the normal timeout",
    threw === "TimeoutError",
    threw
  );
}

process.stdout.write(failed === 0 ? "PASS  all\n" : `FAIL  ${failed} case(s)\n`);
process.exit(failed === 0 ? 0 : 1);
