// The window that edits an OpenAI- or Anthropic-compatible node shows the Check answer's error
// as text also when the route answers with an error object (a chat path without its leading
// slash, a signed-out session). React throws on an object child and the window stops, so the
// window reads the message through extractApiErrorMessage. In-process, no server.
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-node-check-error.mts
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
const validate = await import("../../src/app/api/provider-nodes/validate/route.ts");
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
    return { html: renderToStaticMarkup(createElement("span", null, value as never)), error: "" };
  } catch (e) {
    return { html: "", error: String((e as Error)?.message || e).slice(0, 80) };
  }
};
const post = (body: unknown) =>
  new Request("http://localhost/api/provider-nodes/validate", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const answer = async (res: Response) => ({ status: res.status, body: (await res.json()) as Json });

// The body the window sends on Check (EditCompatibleNodeModal handleValidate), made-up values.
const checkBody = (chatPath: string) => ({
  baseUrl: "https://example.com/v1",
  apiKey: ["made", "up", "value"].join("-"),
  type: "openai-compatible",
  chatPath,
  modelsPath: "",
});

const reached: Array<{ name: string; status: number; body: Json }> = [];
reached.push({
  name: "signed out: the node check answers 401",
  ...(await answer(await validate.POST(post(checkBody(""))))),
});
await updateSettings({ requireLogin: false });
// The "Chat path" field under Advanced takes any text; the schema wants a leading slash.
reached.push({
  name: "a chat path without its leading slash: the node check answers 400",
  ...(await answer(await validate.POST(post(checkBody("chat/completions"))))),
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
  extractApiErrorMessage({ error: "API key unauthorized" }, "f") === "API key unauthorized"
);
check("no request left the process", outbound.length === 0, outbound.join(", "));

// The window keeps no raw `data.error` for the line under the Check button.
const PAGE =
  "src/app/(dashboard)/dashboard/providers/[id]/components/modals/EditCompatibleNodeModal.tsx";
const source = fs.readFileSync(PAGE, "utf8");
const raw = source
  .split("\n")
  .map((line, i) => (/\berror:\s*data\.error\s*(\?\?|\|\||,|$)/.test(line) ? i + 1 : 0))
  .filter(Boolean);
check(
  "EditCompatibleNodeModal.tsx: the Check result shows no API error value as it is",
  raw.length === 0 && source.includes("extractApiErrorMessage"),
  raw.length ? `lines ${raw.join(", ")}` : ""
);

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
