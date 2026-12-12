// With no provider connected, the model list builds every advertised auto/* combo, and each one
// wrote "[AUTO] No connected providers ..." to the server log: about 40 lines for one GET
// /v1/models. The line now comes once per process, also when the factory module is loaded twice
// (here tsx can load it by its package name and by its file path).
// In-process, no server, no network:
//   sh tests/checks/run.sh check-auto-empty-pool-log.mts
process.env.API_KEY_SECRET ||= "fake-check-secret-0000000000000000";
const write = (line: string) => process.stdout.write(line + "\n");
const logged: string[] = [];
for (const k of ["log", "info", "warn", "debug", "error"] as const) {
  console[k] = (...args: unknown[]) => {
    logged.push(args.map((a) => (a instanceof Error ? a.message : String(a))).join(" "));
  };
}
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { getUnifiedModelsResponse } = await import("../../src/app/api/v1/models/catalog.ts");
const { createVirtualAutoCombo } =
  await import("../../open-sse/services/autoCombo/virtualFactory.ts");
const byName = await import("@trouteai/open-sse/services/autoCombo/virtualFactory");
const copies = byName.createVirtualAutoCombo === createVirtualAutoCombo ? 1 : 2;
// A provider with no account (a free one) can fill some auto pools: none may be connected here.
const { getProviderConnections } = await import("../../src/lib/db/providers.ts");
const { getAdvertisedAutoIds } = await import("../../src/app/api/v1/models/autoCatalogIds.ts");
const { createApiKey } = await import("../../src/lib/db/apiKeys.ts");
const { createProviderConnection } = await import("../../src/lib/db/providers.ts");
const { deleteProviderConnection } = await import("../../src/lib/db/providers/deletion.ts");
const KEY = ((await createApiKey("check client", "check-machine")) as { key: string }).key;

const emptyLines = () => logged.filter((line) => line.includes("No connected providers")).length;
async function listModels() {
  const res = await getUnifiedModelsResponse(
    new Request("http://localhost/v1/models", { headers: { authorization: `Bearer ${KEY}` } }),
    {},
    { scheduleBackgroundRefresh: (task: () => unknown) => void task() }
  );
  const body = (await res.json()) as { data?: Array<{ id: string }> };
  return { status: res.status, ids: (body.data ?? []).map((row) => row.id) };
}

check("more than one auto id is advertised", getAdvertisedAutoIds().length > 1);

const first = await listModels();
check("GET /v1/models answers with no provider connected", first.status === 200, `${first.status}`);
check(
  "the empty auto pool is logged once for the first model list",
  emptyLines() === 1,
  `${emptyLines()} lines, ${copies} loaded copies of the factory`
);
await listModels();
await createVirtualAutoCombo(undefined);
await byName.createVirtualAutoCombo(undefined);
check("and not again while it stays empty", emptyLines() === 1, `${emptyLines()} lines`);

const row = (await createProviderConnection({
  provider: "openai",
  authType: "apikey",
  name: "check",
  apiKey: "sk-check-fake-0000000000",
  isActive: true,
})) as { id: string };
const filled = await createVirtualAutoCombo(undefined);
check(
  "a connected provider fills the pool, with no empty-pool line",
  (filled.candidatePool?.length ?? 0) > 0 && emptyLines() === 1,
  `${filled.candidatePool?.length ?? 0} candidates, ${emptyLines()} lines`
);
await deleteProviderConnection(row.id);
check("no account is left", ((await getProviderConnections({})) as unknown[]).length === 0);
await createVirtualAutoCombo(undefined);
check("empty again later: no new line", emptyLines() === 1, `${emptyLines()} lines`);

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
