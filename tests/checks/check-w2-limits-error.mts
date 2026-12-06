// The limits page (/dashboard/usage, Limits) shows the message of a refused request. A refused
// request answers with an error object (`{ error: { code, message } }`: a signed-out session,
// a management check), and reading `data.error || ...` as text gave "[object Object]" on the
// quota card ("[object Object] — re-authenticate this account."), in the reset-credit toast and
// in the USD cost window. Each place reads the message through extractApiErrorMessage.
// In-process, no server. Run from the repository root:
//   sh tests/checks/run.sh check-w2-limits-error.mts
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
type Json = any;

process.env.JWT_SECRET = "made-up-" + randomUUID();
process.env.API_KEY_SECRET ||= "made-up-" + "check-secret-" + randomUUID();
// A password is set, so a request without a session or key is refused.
process.env.INITIAL_PASSWORD = ["check", "limits", "pass"].join("-");
// A setup or readiness probe must not reach the dashboard port of a real gateway (20017 by
// default): point it at a port that was free a moment ago.
{
  const net = await import("node:net");
  const probe = net.createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", () => done()));
  const { port } = probe.address() as { port: number };
  await new Promise<void>((done) => probe.close(() => done()));
  process.env.DASHBOARD_PORT = String(port);
  delete process.env.TROUTEAI_PORT;
}
delete process.env.TROUTEAI_TRUST_PROXY;

const { extractApiErrorMessage } = await import("../../src/shared/http/apiErrorMessage.ts");
const { runAuthzPipeline } = await import("../../src/server/authz/pipeline.ts");
const resetCredit = await import("../../src/app/api/usage/codex-reset-credit/route.ts");

// Nothing in this check may leave the process.
const outbound: string[] = [];
globalThis.fetch = (async (input: unknown) => {
  outbound.push(String((input as { url?: string })?.url ?? input));
  throw new Error("no network in this check");
}) as typeof fetch;

const oldText = (body: Json, fallback: string) => String(body?.error || fallback);

// The quota card's refresh (GET /api/usage/<connection>) after the dashboard session ran out.
const quota = await runAuthzPipeline(
  new NextRequest("http://localhost:20340/api/usage/shop-conn", {
    headers: { host: "localhost:20340" },
  }),
  { enforce: true }
);
const quotaBody: Json = await quota.json().catch(() => ({}));
check(
  "a signed-out quota refresh is refused with an error object",
  quota.status === 401 && typeof quotaBody?.error === "object",
  `status ${quota.status}`
);
check(
  "read as before, its text is [object Object]",
  oldText(quotaBody, "Unauthorized") === "[object Object]",
  oldText(quotaBody, "Unauthorized")
);
check(
  "read through the helper, its text is the message",
  extractApiErrorMessage(quotaBody, "Unauthorized") === "Authentication required",
  extractApiErrorMessage(quotaBody, "Unauthorized")
);

// The reset-credit list (GET /api/usage/codex-reset-credit), refused by its own management check.
const credit = await resetCredit.GET(
  new Request("http://localhost/api/usage/codex-reset-credit?connectionId=shop-conn")
);
const creditBody: Json = await credit.json().catch(() => ({}));
check(
  "a refused reset-credit request answers with an error object",
  credit.status === 401 && typeof creditBody?.error === "object",
  `status ${credit.status}`
);
check(
  "read through the helper, its text is the message",
  extractApiErrorMessage(creditBody, "Unauthorized") !== "[object Object]" &&
    extractApiErrorMessage(creditBody, "Unauthorized").length > 0,
  extractApiErrorMessage(creditBody, "Unauthorized")
);

// The page files: no error body is read as text without the helper.
const DIR = "src/app/(dashboard)/dashboard/usage/components/ProviderLimits";
const RAW = /\b(data|errorData|body)\.error\s*(\|\||\?\?)/g;
for (const file of ["index.tsx", "useCodexResetCreditRedemption.ts", "ProviderUsdCostModal.tsx"]) {
  const source = fs.readFileSync(`${DIR}/${file}`, "utf8");
  const raw = source.match(RAW) ?? [];
  check(
    `${file}: every error body is read through extractApiErrorMessage`,
    raw.length === 0 && source.includes("extractApiErrorMessage("),
    raw.length ? `${raw.length} raw: ${raw.join(", ")}` : ""
  );
}

check("no request left the process", outbound.length === 0, outbound.join(", "));

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
