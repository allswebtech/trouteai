// PUT /api/models { model, alias } gives a model an alias. The alias store, the router and
// /api/models/alias keep an alias as key=<alias>, value=<model>; this route wrote it the other way
// round (key=<model>), so a request for the model itself was read as an alias and stopped routing,
// and the alias never routed. After the PUT the model must still route as before, the alias must
// route to the model, GET /api/models must still show the alias next to the model, and an alias
// already used by another model stays refused. In-process, no network: a settings write turns
// sign-in off (no setup write, so no readiness probe) and any fetch fails the check.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-models-alias-put.mts
const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

// Any loopback call of a background job goes to a port that was free a moment ago, never 20017.
{
  const net = await import("node:net");
  const probe = net.createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", () => done()));
  const { port } = probe.address() as { port: number };
  await new Promise<void>((done) => probe.close(() => done()));
  process.env.DASHBOARD_PORT = String(port);
  delete process.env.TROUTEAI_PORT;
}

const models = await import("../../src/app/api/models/route.ts");
const aliasRoute = await import("../../src/app/api/models/alias/route.ts");
const { getModelInfo } = await import("../../src/sse/services/model.ts");
const { updateSettings } = await import("../../src/lib/db/settings.ts");

const fetched: string[] = [];
globalThis.fetch = (async (url: unknown) => {
  fetched.push(String(url));
  return new Response("{}", { status: 404 });
}) as typeof fetch;
await updateSettings({ requireLogin: false });

const put = async (body: unknown) => {
  const res = await models.PUT(
    new Request("http://localhost/api/models", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  );
  return { status: res.status, text: await res.text() };
};
type Info = { provider?: string | null; model?: string | null };
const route = async (m: string) => (await getModelInfo(m)) as Info;

const before = await route("gpt-4o");
check(
  "before: the model routes to its provider",
  before?.provider === "openai" && before?.model === "gpt-4o",
  JSON.stringify(before)
);

let r = await put({ model: "gpt-4o", alias: "shop-fast" });
check("a model gets an alias with 200", r.status === 200, `${r.status} ${r.text.slice(0, 80)}`);

const after = await route("gpt-4o");
check(
  "after: the model itself still routes as before",
  after?.provider === before?.provider && after?.model === before?.model,
  JSON.stringify(after)
);
const viaAlias = await route("shop-fast");
check(
  "the alias routes to the model",
  viaAlias?.provider === "openai" && viaAlias?.model === "gpt-4o",
  JSON.stringify(viaAlias)
);

const listed = await aliasRoute.GET(new Request("http://localhost/api/models/alias"));
const listedJson = JSON.parse(await listed.text());
check(
  "the provider page alias list shows the alias for the model",
  listedJson?.aliases?.["shop-fast"] === "gpt-4o",
  JSON.stringify(listedJson?.aliases)
);

r = await put({ model: "openai/gpt-4o", alias: "shop-4o" });
check("a full model id gets an alias with 200", r.status === 200, `${r.status}`);
const viaFull = await route("shop-4o");
check(
  "the alias of a full model id routes to it",
  viaFull?.provider === "openai" && viaFull?.model === "gpt-4o",
  JSON.stringify(viaFull)
);
const all = await models.GET(new Request("http://localhost/api/models?all=true"));
const allJson = JSON.parse(await all.text());
const row = (allJson?.models || []).find((m: any) => m.fullModel === "openai/gpt-4o");
check(
  "GET /api/models still shows the alias next to the model",
  row?.alias === "shop-4o",
  JSON.stringify(row ? { fullModel: row.fullModel, alias: row.alias } : "no openai/gpt-4o row")
);

r = await put({ model: "gpt-4.1", alias: "shop-fast" });
check(
  "an alias already used by another model is refused",
  r.status === 400 && /already in use/i.test(r.text),
  `${r.status} ${r.text.slice(0, 80)}`
);
r = await put({ model: "gpt-4o", alias: "shop-fast" });
check("the same alias again for the same model is fine", r.status === 200, `${r.status}`);

check("nothing was fetched", fetched.length === 0, fetched.join(", "));
write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
