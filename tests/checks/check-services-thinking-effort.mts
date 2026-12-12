// Adaptive thinking budget (open-sse/services/thinkingBudget.ts): an effort the client chose is
// kept, and an empty effort string chooses nothing, so the request gets the adaptive budget as
// if it named no effort. In-process, no network. Run from the repository root:
//   sh tests/checks/run.sh check-services-thinking-effort.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { applyThinkingBudget } = await import("../../open-sse/services/thinkingBudget.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

const cfg = { mode: "adaptive", effortLevel: "medium" } as never;
const base = { model: "claude-sonnet-4-6", messages: [{ role: "user", content: "hi" }] };
const run = (extra: Record<string, unknown>) =>
  applyThinkingBudget(structuredClone({ ...base, ...extra }), cfg) as Record<string, unknown>;
const strip = (body: Record<string, unknown>) => {
  const { reasoning_effort: _effort, ...rest } = body;
  return JSON.stringify(rest);
};

const none = run({});
const empty = run({ reasoning_effort: "" });
const emptyNested = run({ reasoning: { effort: "" } });
const chosen = run({ reasoning_effort: "low" });
check("thinking: no effort gets the adaptive budget", JSON.stringify(none) !== JSON.stringify(base));
check(
  "thinking: an empty effort is treated as no effort",
  strip(empty) === strip(none),
  `${strip(empty)} | ${strip(none)}`
);
check(
  "thinking: an empty nested effort is treated as no effort",
  JSON.stringify((emptyNested as { thinking?: unknown }).thinking) ===
    JSON.stringify((none as { thinking?: unknown }).thinking)
);
check("thinking: a chosen effort is kept", chosen.reasoning_effort === "low", JSON.stringify(chosen));

process.exit(failed > 0 ? 1 : 0);
