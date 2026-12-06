// The OpenAI -> Gemini and Antigravity request translator (open-sse/translator/request/
// openai-to-gemini.ts): a tool list entry that is not an object is skipped, as buildGeminiTools
// already skips it, instead of a TypeError ("Cannot read properties of null") on the Google
// Search look-up. Every other request gives the bytes it gave. No network. Run from the
// repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-gemini-null-tool.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { openaiToGeminiRequest, openaiToCloudCodeGeminiRequest } =
  await import("../../open-sse/translator/request/openai-to-gemini.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

const READ = {
  type: "function",
  function: {
    name: "read_file",
    description: "Read a file",
    parameters: { type: "object", properties: { path: { type: "string" } } },
  },
};
const SEARCH = {
  type: "function",
  function: { name: "google_search", parameters: { type: "object", properties: {} } },
};
const body = (tools: unknown[]) => ({
  model: "m",
  messages: [{ role: "user", content: "hi" }],
  tools,
});

const translators = [
  ["Gemini", (b: any) => openaiToGeminiRequest("gemini-2.5-pro", b, true, null)],
  ["Antigravity", (b: any) => openaiToCloudCodeGeminiRequest("gemini-3-pro", b, true, {})],
] as const;

for (const [label, translate] of translators) {
  let out: any = null;
  let error = "";
  try {
    out = translate(body([null, READ]));
  } catch (e) {
    error = String((e as Error).message);
  }
  check(`${label}: tools [null, read_file] is translated`, !error, error);
  const names = (out?.tools || []).flatMap((t: any) =>
    (t.functionDeclarations || []).map((f: any) => f.name)
  );
  check(
    `${label}: the real tool is declared`,
    JSON.stringify(names) === '["read_file"]',
    JSON.stringify(names)
  );

  let withSearch: any = null;
  try {
    withSearch = translate(body([null, SEARCH, READ]));
  } catch {
    withSearch = null;
  }
  check(
    `${label}: a null entry beside google_search still turns on Google Search`,
    !!withSearch?.tools?.some((t: any) => t.googleSearch),
    JSON.stringify(withSearch?.tools)
  );

  // Unchanged: the same request without the null entry gives the same translation.
  const plain = JSON.stringify(translate(body([SEARCH, READ])));
  check(
    `${label}: without a null entry the translation is the same`,
    plain === JSON.stringify(withSearch)
  );
}

process.stdout.write(failed ? `${failed} failed\n` : "all passed\n");
process.exit(failed ? 1 : 0);
