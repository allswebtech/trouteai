// Settings, Proxy, Free pool: the add button of one row. When the route has put the proxy in
// the pool, the row leaves the list; in every case the button works again afterwards. The page
// waited for `ok: true`, but the route answers `success: true`, so the row stayed with its
// button stuck on "..." until the page was reloaded.
// The real route answers (its connectivity probe replaced, so nothing leaves the machine); the
// tab runs on page-hooks.mts. In-process, no server, no network.
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-free-pool-add.mts
import { findAll, mount, settle, stubFetch } from "./page-hooks.mts";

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
const { upsertFreeProxy, getFreeProxyById } = await import("../../src/lib/db/freeProxies.ts");
const route = await import("../../src/app/api/settings/free-proxies/[id]/add-to-pool/route.ts");
const { default: FreePoolTab } =
  await import("../../src/app/(dashboard)/dashboard/settings/components/proxy/FreePoolTab.tsx");

let probeWorks = true;
route._setConnectivityTesterForTests(async () => ({ success: probeWorks, latencyMs: 12 }));

const seed = async (host: string) => {
  const { id } = await upsertFreeProxy({
    source: "proxifly",
    host,
    port: 8080,
    type: "http",
    countryCode: null,
    qualityScore: 80,
    latencyMs: 40,
    anonymity: null,
    lastValidated: null,
  });
  return (await getFreeProxyById(id))!;
};

async function pressAdd(row: Json) {
  const answers: Array<{ status: number; body: Json }> = [];
  stubFetch(async (req) => {
    const m = req.url.match(/^\/api\/settings\/free-proxies\/([^/]+)\/add-to-pool$/);
    if (m) {
      const res = await route.POST(new Request(`http://localhost${req.url}`, { method: "POST" }), {
        params: Promise.resolve({ id: m[1] }),
      });
      const answer = { status: res.status, body: await res.json() };
      answers.push(answer);
      return answer;
    }
    if (req.url.startsWith("/api/settings/free-proxies/stats")) {
      return { body: { stats: { total: 1, inPool: 0, avgQuality: 80, lastSyncAt: null } } };
    }
    if (req.url.startsWith("/api/settings/free-proxies?")) {
      return { body: { items: [{ ...row, inPool: false }], total: 1 } };
    }
    return { body: {} };
  });
  const page = mount(FreePoolTab);
  page.render();
  await settle();
  let tree = page.render();
  const rowOf = (t: unknown) => findAll(t, (el) => el.props?.proxy?.id === row.id)[0];
  const before = rowOf(tree);
  await before?.props.onAddToPool(row.id);
  await settle();
  tree = page.render();
  return { before, after: rowOf(tree), answer: answers[0] };
}

{
  const row = await seed("203.0.113.30");
  const { before, after, answer } = await pressAdd(row);
  check("the row and its add button are on the tab", !!before);
  check(
    "the route puts the proxy in the pool",
    answer?.status === 200 && answer?.body?.success === true && !!answer?.body?.poolProxyId,
    JSON.stringify(answer)
  );
  check(
    "the row leaves the list once it is in the pool",
    !after,
    after ? `still listed, adding=${after.props.adding}` : ""
  );
}
{
  // A proxy that does not answer: the route refuses with 422; the row stays and can be tried again.
  probeWorks = false;
  const row = await seed("203.0.113.31");
  const { after, answer } = await pressAdd(row);
  check("a proxy that fails its probe is refused by the route", answer?.status === 422);
  check(
    "a refused row stays and its button works again",
    !!after && after.props.adding === false,
    after ? `adding=${after.props.adding}` : "row gone"
  );
}

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
