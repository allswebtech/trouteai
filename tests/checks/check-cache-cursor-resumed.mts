// Cursor: a turn that sends tool results on the stream that waited for them (an inline resume)
// reports the previous segment's prompt as cached prompt tokens, never more than this turn's
// prompt. A fresh or cold-resumed turn reports no cached tokens. The waiting session keeps the
// previous segments' reported usage (with the last segment's prompt) until it is resumed or closed.
// Run from the repository root:
//   sh tests/checks/run.sh check-cache-cursor-resumed.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};

const { buildCursorUsage, newStreamCtx } = await import("../../open-sse/executors/cursor.ts");
const { CursorSessionManager } = await import("../../open-sse/services/cursorSessionManager.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
type Usage = { prompt_tokens: number; prompt_tokens_details?: { cached_tokens?: number } };

const body = {
  messages: [
    { role: "user", content: "Read the file and fix the bug. ".repeat(40) },
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "t1", type: "function", function: { name: "read", arguments: "{}" } }],
    },
    { role: "tool", tool_call_id: "t1", content: "file contents ".repeat(30) },
  ],
};

const fresh = newStreamCtx("m", () => {});
fresh.totalText = "ok";
const freshUsage = buildCursorUsage(fresh, body) as Usage;
check(
  "a fresh turn reports no cached tokens",
  freshUsage.prompt_tokens_details === undefined,
  JSON.stringify(freshUsage)
);
check(
  "usage remembers this segment's prompt estimate",
  (fresh.reportedUsage?.prompt ?? 0) > 0 &&
    (fresh.reportedUsage?.prompt ?? 0) <= freshUsage.prompt_tokens
);
const prior = (lastPrompt: number) => ({
  prompt: lastPrompt,
  completion: 1,
  cached: 0,
  lastPrompt,
});

const resumed = newStreamCtx("m", () => {});
resumed.totalText = "fixed";
resumed.priorReportedUsage = prior(120);
const resumedUsage = buildCursorUsage(resumed, body) as Usage;
check(
  "a resumed turn counts the previous prompt as cached",
  resumedUsage.prompt_tokens_details?.cached_tokens === 120,
  JSON.stringify(resumedUsage)
);

const capped = newStreamCtx("m", () => {});
capped.priorReportedUsage = prior(10_000_000);
const cappedUsage = buildCursorUsage(capped, body) as Usage;
check(
  "cached tokens never exceed the prompt",
  cappedUsage.prompt_tokens_details?.cached_tokens === capped.reportedUsage?.prompt,
  JSON.stringify(cappedUsage)
);
for (const bad of [Number.NaN, -5, Number.POSITIVE_INFINITY]) {
  const ctx = newStreamCtx("m", () => {});
  ctx.priorReportedUsage = prior(bad);
  const u = buildCursorUsage(ctx, body) as Usage;
  check(
    `a bad prior value (${bad}) adds nothing`,
    u.prompt_tokens_details === undefined,
    JSON.stringify(u)
  );
}

// The session keeps the reported usage between segments.
const manager = new CursorSessionManager({ idleTtlMs: 60_000 });
const fakeStream = { on: () => {}, once: () => {}, close: () => {}, write: () => true } as never;
const session = manager.open("conv-1", fakeStream, fakeStream, new Map());
session.reportedUsage = prior(321);
manager.release(session, "awaiting_tool_result");
const again = manager.acquire("conv-1");
check(
  "the waiting session is resumed with its reported usage",
  again?.reportedUsage?.lastPrompt === 321
);
if (again) manager.close(again);
const cold = manager.open("conv-1", fakeStream, fakeStream, new Map());
check("a new stream for the conversation starts without one", cold.reportedUsage === undefined);
manager.close(cold);

process.stdout.write(
  failed === 0 ? "PASS  check-cache-cursor-resumed\n" : `FAIL  ${failed} case(s)\n`
);
process.exit(failed === 0 ? 0 : 1);
