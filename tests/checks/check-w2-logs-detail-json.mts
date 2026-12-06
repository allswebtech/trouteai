// POST /api/logs/detail switches the pipeline capture of call logs on or off; the request log page
// sends { enabled }. A body that is not JSON is the caller's mistake: it must answer 400 instead of
// throwing out of the handler (a 500), and it must change nothing. The page's own request keeps its
// answer. In-process, no network: a settings write turns sign-in off (no setup write, so no
// readiness probe) and any fetch fails the check.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-logs-detail-json.mts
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

const { POST } = await import("../../src/app/api/logs/detail/route.ts");
const { updateSettings, getSettings } = await import("../../src/lib/db/settings.ts");

const fetched: string[] = [];
globalThis.fetch = (async (url: unknown) => {
  fetched.push(String(url));
  return new Response("{}", { status: 404 });
}) as typeof fetch;

await updateSettings({ requireLogin: false });

const post = async (body: string) => {
  try {
    const res = await POST(
      new Request("http://localhost/api/logs/detail", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      }) as never
    );
    return { status: res.status, text: await res.text() };
  } catch (error) {
    return { status: 0, text: `threw: ${error instanceof Error ? error.message : String(error)}` };
  }
};

let r = await post(JSON.stringify({ enabled: true }));
check(
  "the page's own request switches capture on",
  r.status === 200 && JSON.parse(r.text)?.enabled === true,
  `${r.status} ${r.text.slice(0, 100)}`
);

r = await post('{"enabled": false,');
check(
  "a body that is not JSON answers 400",
  r.status === 400,
  `${r.status} ${r.text.slice(0, 120)}`
);
const settings = (await getSettings()) as Record<string, unknown>;
check(
  "and it changes nothing",
  settings.call_log_pipeline_enabled === true,
  String(settings.call_log_pipeline_enabled)
);

check("nothing was fetched", fetched.length === 0, fetched.join(", "));

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
