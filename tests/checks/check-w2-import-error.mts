// The "Import models" window on a provider page shows why fetching or syncing the model list
// failed. When the session has ended, the request pipeline answers both calls with an error
// object before the route runs. Before, the window put that object into its error line: React
// throws on an object child and the window stops; the sync path showed "[object Object]". The
// hook reads the message through extractApiErrorMessage. In-process, no server.
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-import-error.mts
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
const call = async (method: string, path: string) => {
  const res = await runAuthzPipeline(
    new NextRequest(`http://localhost${path}`, { method, headers: { host: "localhost" } }),
    { enforce: true }
  );
  let body: Json = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  return { status: res.status, body };
};

// The calls the window makes (useModelImportHandlers), with a made-up connection id.
const list = await call("GET", "/api/providers/made-up-connection/models?refresh=true");
const asIs = renders(list.body?.error);
check(
  "signed out: the model list answers 401 with an error object, which React cannot render",
  list.status === 401 && typeof list.body?.error === "object" && !!asIs.error,
  `${list.status} ${JSON.stringify(list.body?.error).slice(0, 80)}; render: ${asIs.error || asIs.html}`
);
const listText = extractApiErrorMessage(list.body, "fallback");
check(
  "the helper gives the model list message as text",
  listText !== "fallback" && !renders(listText).error,
  listText
);

const sync = await call("POST", "/api/providers/made-up-connection/sync-models?mode=import");
check(
  "signed out: the model sync answers 401 with an error object, shown as [object Object] before",
  sync.status === 401 &&
    typeof sync.body?.error === "object" &&
    new Error(sync.body.error).message === "[object Object]",
  `${sync.status} ${JSON.stringify(sync.body?.error).slice(0, 80)}`
);
const syncText = extractApiErrorMessage(sync.body, "fallback");
check("the helper gives the model sync message as text", syncText !== "fallback", syncText);
check("no request left the process", outbound.length === 0, outbound.join(", "));

// The hook keeps no raw `data.error` for the error line of the window.
const HOOK = "src/app/(dashboard)/dashboard/providers/[id]/hooks/useModelImportHandlers.ts";
const source = fs.readFileSync(HOOK, "utf8");
const raw = source
  .split("\n")
  .map((line, i) => (/\bdata\.error\s*\|\|/.test(line) ? i + 1 : 0))
  .filter(Boolean);
check(
  "useModelImportHandlers.ts: fetch and sync show no API error value as it is",
  raw.length === 0 && source.includes("extractApiErrorMessage"),
  raw.length ? `lines ${raw.join(", ")}` : ""
);

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
