// The "Add API key" window shows the check answer's error as text also when the route answers
// with an error object (a field the schema refuses, a signed-out session). React throws on an
// object child and the window stops, so the window reads the message through
// extractApiErrorMessage. A string error stays the same text. In-process, no server.
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-add-key-error.mts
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
const validate = await import("../../src/app/api/providers/validate/route.ts");
const { updateSettings } = await import("../../src/lib/db/settings.ts");

// No request leaves the process. The fake goes in after the imports: one of them replaces fetch.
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
const post = (body: unknown) =>
  new Request("http://localhost/api/providers/validate", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const answer = async (res: Response) => ({ status: res.status, body: (await res.json()) as Json });

// The body the window sends on Save (AddApiKeyModal handleSubmit), with made-up values.
const saveBody = (customUserAgent?: string) => ({
  provider: "openai",
  apiKey: ["made", "up", "value"].join("-"),
  customUserAgent,
});

const reached: Array<{ name: string; status: number; body: Json }> = [];
reached.push({
  name: "signed out: the check route answers 401",
  ...(await answer(await validate.POST(post(saveBody())))),
});
await updateSettings({ requireLogin: false });
// The "Custom User-Agent" field under Advanced has no length limit; the schema allows 500.
reached.push({
  name: "a user agent of 501 characters: the check route answers 400",
  ...(await answer(await validate.POST(post(saveBody("a".repeat(501)))))),
});

for (const r of reached) {
  const asIs = renders(r.body.error);
  check(
    `${r.name} with an error object, which React cannot render`,
    r.status >= 400 && typeof r.body.error === "object" && !!asIs.error,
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
  extractApiErrorMessage({ error: "Invalid API key" }, "f") === "Invalid API key"
);
check("no request left the process", outbound.length === 0, outbound.join(", "));

// The window keeps no raw `data.error` for the box under the form.
const PAGE = "src/app/(dashboard)/dashboard/providers/[id]/components/modals/AddApiKeyModal.tsx";
const source = fs.readFileSync(PAGE, "utf8");
const raw = source
  .split("\n")
  .map((line, i) => (/\bvalidationError\s*=\s*data\.error\b/.test(line) ? i + 1 : 0))
  .filter(Boolean);
check(
  "AddApiKeyModal.tsx: the Save path shows no API error value as it is",
  raw.length === 0 && source.includes("extractApiErrorMessage"),
  raw.length ? `lines ${raw.join(", ")}` : ""
);

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
