// The param filters card and the interception card on a provider page say why a save or reset
// failed ("Failed to save param filter config: <reason>"). The routes and the request pipeline
// answer with an error object ({ error: { message } }); the cards put that object into
// new Error(...), so the message read "[object Object]". They read it through
// extractApiErrorMessage, so the reason shows. In-process, no server.
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-card-save-error.mts
import fs from "node:fs";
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

const call = async (method: string, path: string, body?: unknown) => {
  const res = await runAuthzPipeline(
    new NextRequest(`http://localhost${path}`, {
      method,
      headers: { host: "localhost", "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    { enforce: true }
  );
  let json: Json = {};
  try {
    json = await res.json();
  } catch {
    json = {};
  }
  return { status: res.status, body: json };
};

// The calls the cards make on Save and Reset, with a made-up provider id.
const cases = [
  {
    name: "param filters Save",
    ...(await call("PUT", "/api/providers/made-up-provider/param-filters", {
      block: ["temperature"],
      allow: [],
      autoLearn: false,
    })),
  },
  {
    name: "param filters Reset",
    ...(await call("DELETE", "/api/providers/made-up-provider/param-filters")),
  },
  {
    name: "interception Save",
    ...(await call("PUT", "/api/providers/made-up-provider/interception-rules", {
      interceptSearch: true,
      interceptFetch: false,
    })),
  },
];

for (const c of cases) {
  check(
    `signed out: ${c.name} answers 401 with an error object, shown as [object Object] before`,
    c.status === 401 &&
      typeof c.body?.error === "object" &&
      new Error(c.body.error || `HTTP ${c.status}`).message === "[object Object]",
    `${c.status} ${JSON.stringify(c.body?.error).slice(0, 80)}`
  );
  const text = extractApiErrorMessage(c.body, `HTTP ${c.status}`);
  check(`${c.name}: the helper gives the reason as text`, text === "Authentication required", text);
}
check(
  "a string error stays the same text",
  extractApiErrorMessage({ error: "Invalid JSON body" }, "f") === "Invalid JSON body"
);
check("no request left the process", outbound.length === 0, outbound.join(", "));

// The cards keep no raw `errData.error` for the failure message.
const DIR = "src/app/(dashboard)/dashboard/providers/[id]/components/";
for (const file of ["ProviderParamFilterSection.tsx", "ProviderInterceptionSection.tsx"]) {
  const source = fs.readFileSync(DIR + file, "utf8");
  const raw = source
    .split("\n")
    .map((line, i) => (/new Error\(\s*errData\.error\s*\|\|/.test(line) ? i + 1 : 0))
    .filter(Boolean);
  check(
    `${file}: a failed save shows no API error value as it is`,
    raw.length === 0 && source.includes("extractApiErrorMessage"),
    raw.length ? `lines ${raw.join(", ")}` : ""
  );
}

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
