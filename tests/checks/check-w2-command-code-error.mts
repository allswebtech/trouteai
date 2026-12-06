// The "Command Code Connect" line in the Add API key window shows why starting or applying the
// browser sign-in failed. When the session has ended, the start and apply routes answer with an
// error object; React throws on an object child and the window stops. The hook reads the message
// through extractApiErrorMessage, so the line shows text. A string error stays the same text.
// In-process, no server. Run from the repository root:
//   sh tests/checks/run.sh check-w2-command-code-error.mts
import fs from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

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
const start = await import("../../src/app/api/providers/command-code/auth/start/route.ts");
const apply = await import("../../src/app/api/providers/command-code/auth/apply/route.ts");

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
    return { html: renderToStaticMarkup(createElement("div", null, value as never)), error: "" };
  } catch (e) {
    return { html: "", error: String((e as Error)?.message || e).slice(0, 80) };
  }
};
const post = (path: string, body?: unknown) =>
  new Request(`http://localhost/api/providers/command-code/auth/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const answer = async (res: Response) => ({ status: res.status, body: (await res.json()) as Json });

const reached: Array<{ name: string; status: number; body: Json }> = [
  {
    name: "signed out: the start route answers 401",
    ...(await answer(await start.POST(post("start")))),
  },
  {
    name: "signed out: the apply route answers 401",
    ...(await answer(await apply.POST(post("apply", { state: "made-up-state" })))),
  },
];

for (const r of reached) {
  const asIs = renders(r.body.error);
  check(
    `${r.name} with an error object, which React cannot render`,
    r.status === 401 && typeof r.body.error === "object" && !!asIs.error,
    `${r.status} ${JSON.stringify(r.body.error).slice(0, 80)}; render: ${asIs.error || asIs.html}`
  );
  const text = extractApiErrorMessage(r.body, "fallback");
  check(
    `${r.name}: the helper gives its message as text`,
    typeof text === "string" && text !== "fallback" && !renders(text).error,
    text
  );
}
check(
  "a string error stays the same text",
  extractApiErrorMessage({ error: "Invalid apply payload" }, "f") === "Invalid apply payload"
);
check("no request left the process", outbound.length === 0, outbound.join(", "));

// The hook keeps no raw `data.error` for the status line of the window.
const HOOK = "src/app/(dashboard)/dashboard/providers/[id]/hooks/useCommandCodeAuth.ts";
const source = fs.readFileSync(HOOK, "utf8");
const raw = source
  .split("\n")
  .map((line, i) => (/=\s*data\.error\s*\|\|/.test(line) ? i + 1 : 0))
  .filter(Boolean);
check(
  "useCommandCodeAuth.ts: start and apply show no API error value as it is",
  raw.length === 0 && source.includes("extractApiErrorMessage"),
  raw.length ? `lines ${raw.join(", ")}` : ""
);

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
