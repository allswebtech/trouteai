// Provider page (/dashboard/providers/<id>), "Delete selected": the selected accounts are deleted,
// however many are selected. DELETE /api/providers takes at most 100 ids per call; batch activate
// already sends them in parts of 100. The hook's own handler is read from the file, compiled with
// esbuild and run against the real route, in-process. No server.
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-batch-delete.mts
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
const { createProviderConnection, getProviderConnections } =
  await import("../../src/lib/db/providers.ts");
const providersRoute = await import("../../src/app/api/providers/route.ts");
await updateSettings({ requireLogin: false });

// 120 accounts of one provider, all selected.
const COUNT = 120;
const ids: string[] = [];
for (let i = 1; i <= COUNT; i++) {
  const conn = await createProviderConnection({
    provider: "openai",
    authType: "apikey",
    name: `shop-${i}`,
    apiKey: "sk-" + `made-up-${i}`,
    isActive: true,
  });
  ids.push(String((conn as { id: string }).id));
}
const before = await getProviderConnections({ provider: "openai" });
check(`${COUNT} accounts are made`, before.length === COUNT, String(before.length));

// The hook's handler for the confirm button, with the constants above the hook.
const HOOK = "src/app/(dashboard)/dashboard/providers/[id]/hooks/useProviderConnections.ts";
const source = fs.readFileSync(HOOK, "utf8");
const constAt = source.indexOf("const MAX_BULK_IDS = ");
const constEnd = source.indexOf("\n", constAt);
const handlerAt = source.indexOf("const handleBatchDeleteConfirm = async");
const handlerEnd = source.indexOf("const handleBatchSetActive", handlerAt);
check(
  "the hook's delete handler is found",
  constAt > 0 && constEnd > constAt && handlerAt > constEnd && handlerEnd > handlerAt
);
const moduleText = `${source.slice(constAt, constEnd)}
export function make(env) {
  const { setBatchDeleteConfirmOpen, setBatchDeleting, selectedIds, setSelectedIds, fetchConnections, notify, t, providerText, extractApiErrorMessage } = env;
  ${source.slice(handlerAt, handlerEnd)}
  return handleBatchDeleteConfirm;
}`;
const { code } = transformSync(moduleText, { loader: "ts", format: "esm" });
const moduleFile = path.join(dataDir, "batch-delete-handler.mjs");
fs.writeFileSync(moduleFile, code);
const { make } = await import(pathToFileURL(moduleFile).href);
// The helpers the hook imports, the real ones.
const { providerText } =
  await import("../../src/app/(dashboard)/dashboard/providers/[id]/providerCredentialText.ts");
const { extractApiErrorMessage } = await import("../../src/shared/http/apiErrorMessage.ts");

// The page's fetch, answered by the real route; every answer status is kept.
const statuses: number[] = [];
globalThis.fetch = (async (input: string, init?: RequestInit) => {
  if (input !== "/api/providers" || init?.method !== "DELETE")
    throw new Error(`unexpected fetch ${init?.method} ${input}`);
  const res = await providersRoute.DELETE(new Request(`http://localhost${input}`, init));
  statuses.push(res.status);
  return res;
}) as typeof fetch;

const shown: string[] = [];
const handler = make({
  setBatchDeleteConfirmOpen: () => {},
  setBatchDeleting: () => {},
  selectedIds: new Set(ids),
  setSelectedIds: () => {},
  fetchConnections: async () => {},
  notify: {
    success: (m: string) => shown.push(`success: ${m}`),
    error: (m: unknown) => shown.push(`error: ${typeof m === "string" ? m : JSON.stringify(m)}`),
    warning: (m: string) => shown.push(`warning: ${m}`),
  },
  t: (key: string, vars?: Record<string, unknown>) => `${key} ${JSON.stringify(vars ?? {})}`,
  providerText,
  extractApiErrorMessage,
});
await handler();

check(
  "every delete call is accepted",
  statuses.length > 0 && statuses.every((s) => s < 400),
  statuses.join(",")
);
const after = await getProviderConnections({ provider: "openai" });
check(`all ${COUNT} selected accounts are deleted`, after.length === 0, `${after.length} left`);
check(
  "the page says how many were deleted, and shows no error",
  shown.length === 1 &&
    shown[0].startsWith("success: batchDeleteSuccess") &&
    shown[0].includes(`${COUNT}`),
  shown.join("; ")
);

// A small selection still goes in one call, and only the selected accounts go.
const small: string[] = [];
for (const name of ["alpha", "beta", "gamma"]) {
  const conn = await createProviderConnection({
    provider: "openai",
    authType: "apikey",
    name,
    apiKey: "sk-" + `made-up-${name}`,
    isActive: true,
  });
  small.push(String((conn as { id: string }).id));
}
statuses.length = 0;
shown.length = 0;
await make({
  setBatchDeleteConfirmOpen: () => {},
  setBatchDeleting: () => {},
  selectedIds: new Set(small.slice(0, 2)),
  setSelectedIds: () => {},
  fetchConnections: async () => {},
  notify: {
    success: (m: string) => shown.push(`success: ${m}`),
    error: (m: unknown) => shown.push(`error: ${typeof m === "string" ? m : JSON.stringify(m)}`),
    warning: (m: string) => shown.push(`warning: ${m}`),
  },
  t: (key: string, vars?: Record<string, unknown>) => `${key} ${JSON.stringify(vars ?? {})}`,
  providerText,
  extractApiErrorMessage,
})();
const left = (await getProviderConnections({ provider: "openai" })).map((c) => c.name);
check(
  "two of three selected: one call, the third account stays",
  statuses.length === 1 && statuses[0] < 400 && left.join(",") === "gamma",
  `${statuses.join(",")}; ${left.length} left: ${left.slice(0, 3).join(",")}`
);

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
