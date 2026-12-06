// The "external link" window on a provider page shows why a single-use sign-in link could not
// be made. When the session has ended, the request pipeline answers the call with an error object
// before the route runs. Before, the window put that object into its error line: React throws on
// an object child and the window stops. The hook reads the message through
// extractApiErrorMessage. In-process, no server. Run from the repository root:
//   sh tests/checks/run.sh check-w2-external-link-error.mts
import fs from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextRequest } from "next/server";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
type Json = any;

// A password is set, so a request without a session or key is refused.
process.env.INITIAL_PASSWORD = ["check", "pass", "word"].join("-");
const { extractApiErrorMessage } = await import("../../src/shared/http/apiErrorMessage.ts");
const { runAuthzPipeline } = await import("../../src/server/authz/pipeline.ts");

// No request leaves the process. The fake goes in after the imports: one of them may replace fetch.
const outbound: string[] = [];
const fake = (async (input: unknown) => {
  outbound.push(String(input instanceof Request ? input.url : input));
  return new Response("{}", { status: 599 });
}) as typeof fetch;
globalThis.fetch = fake;
if (globalThis.fetch !== fake) {
  write("FAIL  the fetch trap is not in place");
  process.exit(1);
}

const renders = (value: unknown) => {
  try {
    return { html: renderToStaticMarkup(createElement("p", null, value as never)), error: "" };
  } catch (e) {
    return { html: "", error: String((e as Error)?.message || e).slice(0, 80) };
  }
};

// The call the window makes (useExternalLinkFlow), as the page sends it.
const res = await runAuthzPipeline(
  new NextRequest("http://localhost/api/oauth/codex/public-link", {
    method: "POST",
    headers: { host: "localhost", "content-type": "application/json" },
    body: "{}",
  }),
  { enforce: true }
);
let body: Json = null;
try {
  body = await res.json();
} catch {
  body = null;
}
const asIs = renders(body?.error);
check(
  "signed out: the link call answers 401 with an error object, which React cannot render",
  res.status === 401 && typeof body?.error === "object" && !!asIs.error,
  `${res.status} ${JSON.stringify(body?.error).slice(0, 80)}; render: ${asIs.error || asIs.html}`
);
const text = extractApiErrorMessage(body, "fallback");
check("the helper gives its message as text", text !== "fallback" && !renders(text).error, text);
check(
  "a string error stays the same text",
  extractApiErrorMessage({ error: "Unauthorized" }, "f") === "Unauthorized"
);
check("no request left the process", outbound.length === 0, outbound.join(", "));

// The hook keeps no raw `data.error` for the error line of the window.
const HOOK = "src/app/(dashboard)/dashboard/providers/[id]/hooks/useExternalLinkFlow.ts";
const source = fs.readFileSync(HOOK, "utf8");
const raw = source
  .split("\n")
  .map((line, i) => (/\bdata\??\.error\s*\|\|/.test(line) ? i + 1 : 0))
  .filter(Boolean);
check(
  "useExternalLinkFlow.ts: the link call shows no API error value as it is",
  raw.length === 0 && source.includes("extractApiErrorMessage"),
  raw.length ? `lines ${raw.join(", ")}` : ""
);

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
