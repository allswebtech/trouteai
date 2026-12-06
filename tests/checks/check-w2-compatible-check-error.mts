// "Add OpenAI/Anthropic compatible" modal, button "Check": the validate route answers a body
// its schema refuses (a models path without its leading "/") with 400 and an error OBJECT
// ({ message, details }). The modal kept `data.error` as it came and rendered it as a child
// of a <span>; React throws on an object child, so the page fell to its error screen instead
// of saying what is wrong. In-process, no server, no outbound request (the schema refuses first).
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-compatible-check-error.mts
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

const { updateSettings } = await import("../../src/lib/db/settings.ts");
const validate = await import("../../src/app/api/provider-nodes/validate/route.ts");
await updateSettings({ requireLogin: false });

const res = await validate.POST(
  new Request("http://localhost/api/provider-nodes/validate", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      baseUrl: "https://api.example.com/v1",
      apiKey: "test-" + "value",
      type: "openai-compatible",
      modelsPath: "models",
    }),
  })
);
const data: any = await res.json();
check("a models path without '/' is refused with 400", res.status === 400, String(res.status));
check(
  "the answer carries an error object, not a string",
  !!data.error && typeof data.error === "object",
  JSON.stringify(data).slice(0, 120)
);

const renders = (value: unknown) => {
  try {
    return { ok: true, html: renderToStaticMarkup(createElement("span", null, value as never)) };
  } catch (e) {
    return { ok: false, html: String((e as Error)?.message || e).slice(0, 60) };
  }
};
check("React refuses that object as a child (the old way)", !renders(data.error).ok);

// What the modal stores now: the message text of the same answer.
const MODAL = "src/app/(dashboard)/dashboard/providers/components/AddCompatibleProviderModal.tsx";
const source = fs.readFileSync(MODAL, "utf8");
const stored = source.match(/setValidationResult\(\{\s*valid: !!data\.valid,\s*error: ([^\n]+),\n/);
check(
  "the modal turns the answer's error into text before it keeps it",
  !!stored && stored[1].includes("extractApiErrorMessage(data"),
  stored ? stored[1] : "no setValidationResult with data.valid found"
);

const { extractApiErrorMessage } = await import("../../src/shared/http/apiErrorMessage.ts");
const shown = renders(extractApiErrorMessage(data, "Invalid"));
check("that text renders and names the problem", shown.ok && shown.html.length > 0, shown.html);
const plain = extractApiErrorMessage({ valid: false, error: "API key unauthorized" }, "Invalid");
check("a string error is shown as before", plain === "API key unauthorized", plain);

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
