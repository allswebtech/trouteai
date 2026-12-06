// The budget page (/dashboard/costs/budget) applies a template ("Production", "Dev", "CI") to the
// ticked keys with one POST /api/usage/budget per key. A refused save (a signed-out session, a
// value the route refuses) must not be reported as "Applied": the page reads every answer's
// status before it says so. In-process, no server. Run from the repository root:
//   sh tests/checks/run.sh check-w2-budget-template.mts
import fs from "node:fs";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

// A password is set, so a request without a session or key is refused.
process.env.INITIAL_PASSWORD = ["check", "budget", "pass"].join("-");
const budget = await import("../../src/app/api/usage/budget/route.ts");

// Nothing in this check may leave the process.
const outbound: string[] = [];
globalThis.fetch = (async (input: unknown) => {
  outbound.push(String((input as { url?: string })?.url ?? input));
  throw new Error("no network in this check");
}) as typeof fetch;

// The body the page sends for the "Production" template.
const res = await budget.POST(
  new Request("http://localhost/api/usage/budget", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      apiKeyId: "shop-key",
      dailyLimitUsd: 50,
      monthlyLimitUsd: 1000,
      warningThreshold: 0.8,
      resetInterval: "monthly",
      resetTime: "00:00",
    }),
  })
);
check("a template save without a session is refused (401)", res.status === 401, String(res.status));

// The page: the success toast comes only after every answer was read as ok.
const PAGE = "src/app/(dashboard)/dashboard/usage/components/BudgetTab.tsx";
const source = fs.readFileSync(PAGE, "utf8");
const start = source.indexOf("const applyTemplateToSelected");
const block = source.slice(start, source.indexOf("// ── Effects", start));
const okAt = block.search(/\.ok\b/);
const successAt = block.indexOf("notify.success");
check(
  "BudgetTab.tsx: applying a template reads each answer's status before it says applied",
  start > 0 && successAt > 0 && okAt >= 0 && okAt < successAt,
  `ok at ${okAt}, success at ${successAt}`
);

check("no request left the process", outbound.length === 0, outbound.join(", "));

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
