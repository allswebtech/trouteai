// Settings, Routing, "Provider overrides": the "Select provider..." list offers every provider that
// has at least one active connection. The tab builds that list from GET /api/providers, which
// answers { connections, total }. The tab's own callback is read from the file, compiled with
// esbuild and fed the real answer of the route, run in-process. No server.
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-override-list.mts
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
const providersRoute = await import("../../src/app/api/providers/route.ts");

await updateSettings({ requireLogin: false });
for (const [provider, name, isActive] of [
  ["openai", "shop", true],
  ["anthropic", "alpha", false],
  ["gemini", "example-1", false],
  ["gemini", "example-2", true],
] as const) {
  await createProviderConnection({
    provider,
    authType: "apikey",
    name,
    apiKey: "sk-" + "made-up-" + name,
    isActive,
  });
}

// What the tab receives: the JSON of GET /api/providers.
const res = await providersRoute.GET(new Request("http://localhost/api/providers"));
const answer = await res.json();
check(
  "GET /api/providers answers an object with a connections list",
  res.status === 200 && Array.isArray(answer?.connections) && answer.connections.length === 4,
  `${res.status} ${Array.isArray(answer) ? "array" : Object.keys(answer ?? {}).join(",")}`
);

// The tab's callback that turns that JSON into the list: the .then() after res.json().
const TAB = "src/app/(dashboard)/dashboard/settings/components/ComboDefaultsTab.tsx";
const source = fs.readFileSync(TAB, "utf8");
const at = source.indexOf('fetch("/api/providers")');
const jsonThen = source.indexOf(".then(", at);
const listThen = source.indexOf(".then(", jsonThen + 1);
const catchAt = source.indexOf(".catch(", listThen);
const callbackText = source
  .slice(listThen + ".then(".length, catchAt)
  .trim()
  .replace(/\)\s*$/, "");
check(
  "the tab reads its provider list from GET /api/providers",
  at > 0 && jsonThen > at && listThen > jsonThen && catchAt > listThen,
  callbackText.slice(0, 40)
);

// The compiled callback is loaded as a small module in the check's own data folder.
const { code } = transformSync(
  `export const make = (setAvailableProviders, providersWithActiveConnection) => { const callback = ${callbackText}; return callback; };`,
  { loader: "ts", format: "esm" }
);
const moduleFile = path.join(dataDir, "override-list-callback.mjs");
fs.writeFileSync(moduleFile, code);
const { make } = await import(pathToFileURL(moduleFile).href);
// The helper the tab imports for that callback, the real one.
const { providersWithActiveConnection } =
  await import("../../src/app/(dashboard)/dashboard/settings/components/comboDefaultsProviders.ts");
let offered: Array<{ id: string }> | null = null;
let thrown = "";
try {
  const callback = make((list: Array<{ id: string }>) => {
    offered = list;
  }, providersWithActiveConnection);
  callback(answer);
} catch (e) {
  thrown = String((e as Error)?.message || e).slice(0, 80);
}
check("the tab reads the answer without an error", thrown === "", thrown);
const ids = (offered ?? []).map((p) => p.id).join(",");
check(
  "the list offers each provider with an active connection, and not one without",
  ids === "gemini,openai",
  ids || "empty list"
);

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
