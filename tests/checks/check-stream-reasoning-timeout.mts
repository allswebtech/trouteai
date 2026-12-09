// A high-effort reasoning turn gets a longer upstream start timeout so a slow first byte
// is not killed with a premature 504. The boost reads every effort carrier
// (reasoning_effort, reasoning.effort, output_config.effort) plus Claude extended thinking,
// and only ever raises the timeout — a disabled (0) or already-larger timeout is kept.
// Fake data only; no network.
//   sh tests/checks/run.sh check-stream-reasoning-timeout.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { requestWantsHighReasoning, getExecutorTimeoutMs } = await import(
  "../../open-sse/handlers/chatCore/upstreamTimeouts.ts"
);

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

// requestWantsHighReasoning across carriers.
check("top-level reasoning_effort high", requestWantsHighReasoning({ reasoning_effort: "high" }) === true);
check("top-level reasoning_effort xhigh", requestWantsHighReasoning({ reasoning_effort: "xhigh" }) === true);
check("top-level reasoning_effort MAX (case)", requestWantsHighReasoning({ reasoning_effort: "MAX" }) === true);
check("reasoning.effort high", requestWantsHighReasoning({ reasoning: { effort: "high" } }) === true);
check("output_config.effort max", requestWantsHighReasoning({ output_config: { effort: "max" } }) === true);
check("claude thinking enabled", requestWantsHighReasoning({ thinking: { type: "enabled", budget_tokens: 4000 } }) === true);
check("low effort is not high", requestWantsHighReasoning({ reasoning_effort: "low" }) === false);
check("medium effort is not high", requestWantsHighReasoning({ reasoning_effort: "medium" }) === false);
check("no effort is not high", requestWantsHighReasoning({ messages: [] }) === false);
check("non-object body is not high", requestWantsHighReasoning(null) === false && requestWantsHighReasoning("x") === false);
check("thinking disabled is not high", requestWantsHighReasoning({ thinking: { type: "disabled" } }) === false);

// getExecutorTimeoutMs: raise-only behaviour.
const execWith = (ms: number) => ({ getTimeoutMs: () => ms });
check("boost raises a 60s timeout to 180s", getExecutorTimeoutMs(execWith(60000), "p", "m", true) === 180000);
check("no boost keeps 60s", getExecutorTimeoutMs(execWith(60000), "p", "m", false) === 60000);
check("boost does not lower a 200s timeout", getExecutorTimeoutMs(execWith(200000), "p", "m", true) === 200000);
check("boost leaves a disabled (0) timeout disabled", getExecutorTimeoutMs(execWith(0), "p", "m", true) === 0);
check("no highReasoning arg keeps base", getExecutorTimeoutMs(execWith(60000), "p", "m") === 60000);

process.stdout.write(failed === 0 ? "PASS  all\n" : `FAIL  ${failed} case(s)\n`);
process.exit(failed === 0 ? 0 : 1);
