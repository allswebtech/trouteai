// Settings, Pricing: "Save provider" after a price sync. The sync stores more than token prices
// for a model (for example `mode: "chat"`); the page sent the whole merged entry back, the save
// route's schema allows only the five token prices, and every save of that provider was refused
// ("[object Object]"). The page sends the five token prices only; a provider without synced
// entries sends what it sent before.
// The tab runs on page-hooks.mts against the real pricing routes. In-process, no server.
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-pricing-save.mts
import { findAll, mount, settle, stubFetch, textOf, type Sent } from "./page-hooks.mts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
type Json = any;

const { updateSettings } = await import("../../src/lib/db/settings.ts");
await updateSettings({ requireLogin: false });
const pricingRoute = await import("../../src/app/api/pricing/route.ts");
const modelsRoute = await import("../../src/app/api/pricing/models/route.ts");
const syncRoute = await import("../../src/app/api/pricing/sync/route.ts");
const { saveSyncedPricing } = await import("../../src/lib/pricingSync.ts");
const { getPricingWithSources } = await import("../../src/lib/db/settings/pricing.ts");
const { default: PricingTab } =
  await import("../../src/app/(dashboard)/dashboard/settings/components/PricingTab.tsx");
// The tab hides its status line after 4 s with window.setTimeout; here the line stays. Set after
// the imports: a module that sees `window` at load takes itself for a browser.
(globalThis as Json).window = { setTimeout: () => 0, clearTimeout: () => {} };

const catalog = (await (await modelsRoute.GET()).json()) as Json;
// The tab shows the providers with the most models first (20 at a time): take the top two.
const aliases = Object.keys(catalog)
  .filter((a) => catalog[a]?.models?.length > 0)
  .sort((a, b) => (catalog[b].modelCount ?? 0) - (catalog[a].modelCount ?? 0));
const [synced, plain] = aliases;
const syncedModel = catalog[synced].models[0].id;
saveSyncedPricing({ [synced]: { [syncedModel]: { input: 1, output: 2, mode: "chat" } } });
const before = await getPricingWithSources();
check(
  "the synced entry is in the merged pricing with its extra key",
  before.sourceMap?.[synced]?.[syncedModel] === "litellm" &&
    before.pricing?.[synced]?.[syncedModel]?.mode === "chat",
  `${synced}/${syncedModel}`
);

const call = async (req: Sent) => {
  const url = `http://localhost${req.url}`;
  const init = {
    method: req.method,
    headers: { "content-type": "application/json" },
    ...(req.body !== undefined ? { body: JSON.stringify(req.body) } : {}),
  };
  let res: Response;
  if (req.url.startsWith("/api/pricing/models")) res = await modelsRoute.GET();
  else if (req.url.startsWith("/api/pricing/sync")) res = await syncRoute.GET(new Request(url));
  else if (req.method === "PATCH") res = await pricingRoute.PATCH(new Request(url, init));
  else res = await pricingRoute.GET(new Request(url));
  return { status: res.status, body: await res.json() };
};

async function editAndSave(alias: string, model: string, value: string) {
  const patches: Array<{ body: Json; status: number }> = [];
  stubFetch(async (req) => {
    const answer = await call(req);
    if (req.method === "PATCH") patches.push({ body: req.body, status: answer.status });
    return answer;
  });
  const page = mount(PricingTab);
  page.render();
  await settle();
  const section = (tree: unknown) =>
    findAll(tree, (el) => el.props?.provider?.alias === alias && !!el.props.onSave)[0];
  let tree = page.render();
  section(tree)?.props.onPricingChange(model, "input", value);
  tree = page.render();
  const found = !!section(tree);
  await section(tree)?.props.onSave();
  await settle();
  tree = page.render();
  const status = findAll(
    tree,
    (el) => el.type === "div" && /text-(success|error)/.test(String(el.props.className))
  )[0];
  return { found, patch: patches[0], shown: status ? textOf(status) : "" };
}

{
  const { found, patch, shown } = await editAndSave(synced, syncedModel, "3");
  check("the synced provider and its save button are on the tab", found);
  check(
    "saving a provider with a synced entry is accepted",
    patch?.status === 200,
    `${patch?.status} ${shown}`
  );
  const after = await getPricingWithSources();
  check(
    "the edited price is saved and the synced extra key is still read",
    after.pricing?.[synced]?.[syncedModel]?.input === 3 &&
      after.pricing?.[synced]?.[syncedModel]?.mode === "chat",
    JSON.stringify(after.pricing?.[synced]?.[syncedModel])
  );
}
{
  // A provider without synced entries: the page sends its merged entries as before.
  const model = catalog[plain].models[0].id;
  const merged = (await getPricingWithSources()).pricing?.[plain] || {};
  const { patch } = await editAndSave(plain, model, "4");
  // A model without a price starts from five zeros on the page (handlePricingChange).
  const zeros = { input: 0, output: 0, cached: 0, reasoning: 0, cache_creation: 0 };
  const expected = { ...merged, [model]: { ...(merged[model] || zeros), input: 4 } };
  check(
    "a provider without synced entries sends the same body as before",
    patch?.status === 200 && JSON.stringify(patch.body) === JSON.stringify({ [plain]: expected }),
    `${patch?.status}`
  );
}

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
