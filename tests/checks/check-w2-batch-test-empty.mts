// Providers page (/dashboard/providers), the "Test" button of a section: when the section has no
// active account, nothing is tested, and the page must not say that all tests passed. The provider
// detail page already says "No matching connections to test" then. The page's handler is read from
// the file, compiled with esbuild and run against the real test-batch route, in-process. No server,
// and no account is tested, so nothing leaves this computer.
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-batch-test-empty.mts
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { transformSync } from "esbuild";

const dataDir = process.env.DATA_DIR;
if (!dataDir) throw new Error("DATA_DIR must be set");

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { updateSettings } = await import("../../src/lib/db/settings.ts");
const { createProviderConnection } = await import("../../src/lib/db/providers.ts");
const testBatchRoute = await import("../../src/app/api/providers/test-batch/route.ts");
await updateSettings({ requireLogin: false });

// One API-key account, switched off: the API-key section shows its Test button, but has nothing
// active to test.
await createProviderConnection({
  provider: "openai",
  authType: "apikey",
  name: "shop",
  apiKey: "sk-" + "made-up-inactive",
  isActive: false,
});

// The page's handler for the section Test buttons.
const PAGE = "src/app/(dashboard)/dashboard/providers/page.tsx";
const source = fs.readFileSync(PAGE, "utf8");
const handlerAt = source.indexOf("const handleBatchTest = async");
const handlerEnd = source.indexOf("const compatibleProviderGroups", handlerAt);
check("the page's batch test handler is found", handlerAt > 0 && handlerEnd > handlerAt);
const moduleText = `export function make(env) {
  const { testingMode, setTestingMode, setTestResults, notify, t } = env;
  ${source.slice(handlerAt, handlerEnd)}
  return handleBatchTest;
}`;
const { code } = transformSync(moduleText, { loader: "ts", format: "esm" });
const moduleFile = path.join(dataDir, "batch-test-handler.mjs");
fs.writeFileSync(moduleFile, code);
const { make } = await import(pathToFileURL(moduleFile).href);

// The page's fetch, answered by the real route.
let answer: any = null;
globalThis.fetch = (async (input: string, init?: RequestInit) => {
  if (input !== "/api/providers/test-batch") throw new Error(`unexpected fetch ${input}`);
  const { signal: _signal, ...rest } = init ?? {};
  const res = await testBatchRoute.POST(new Request(`http://localhost${input}`, rest));
  answer = await res.clone().json();
  return res;
}) as typeof fetch;

const shown: string[] = [];
const handleBatchTest = make({
  testingMode: null,
  setTestingMode: () => {},
  setTestResults: () => {},
  notify: {
    success: (m: string) => shown.push(`success: ${m}`),
    warning: (m: string) => shown.push(`warning: ${m}`),
    error: (m: string) => shown.push(`error: ${m}`),
  },
  t: (key: string, vars?: Record<string, unknown>) => `${key} ${JSON.stringify(vars ?? {})}`,
});
await handleBatchTest("apikey");

check(
  "the route tested nothing",
  answer?.summary?.total === 0 && Array.isArray(answer?.results) && answer.results.length === 0,
  JSON.stringify(answer?.summary)
);
check(
  "the page does not say that all tests passed",
  !shown.some((m) => m.startsWith("success: allTestsPassed")),
  shown.join("; ")
);
check(
  "the page says there was nothing to test",
  shown.length === 1 && shown[0].startsWith("warning: noConnectionsToTest"),
  shown.join("; ")
);

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
