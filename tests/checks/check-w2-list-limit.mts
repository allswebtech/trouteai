// GET /api/files and GET /api/batches take ?limit=<n>. A limit that is not a number (a typo, an
// empty value from a script) must fall back to the default list instead of failing the query
// with a 500; a number keeps working as before, and no limit keeps the default. In-process, no
// network: a settings write turns sign-in off (no setup write, so no readiness probe) and any
// fetch fails the check.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-list-limit.mts
const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

// The routes only list or serve stored files to a signed-in dashboard or the owning key, even with
// sign-in off: the requests carry a dashboard session made with a throwaway secret.
process.env.JWT_SECRET = "made-up-" + crypto.randomUUID();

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

const files = await import("../../src/app/api/files/route.ts");
const batches = await import("../../src/app/api/batches/route.ts");
const { createFile } = await import("../../src/lib/db/files.ts");
const { updateSettings } = await import("../../src/lib/db/settings.ts");
const { signDashboardSession } = await import("../../src/server/auth/dashboardSession.ts");

const fetched: string[] = [];
globalThis.fetch = (async (url: unknown) => {
  fetched.push(String(url));
  return new Response("{}", { status: 404 });
}) as typeof fetch;

await updateSettings({ requireLogin: false });
const headers = { cookie: `auth_token=${await signDashboardSession()}` };

for (const name of ["shop-a.jsonl", "shop-b.jsonl", "shop-c.jsonl"]) {
  createFile({
    bytes: 2,
    filename: name,
    purpose: "batch",
    content: Buffer.from("{}"),
    mimeType: "application/jsonl",
  });
}

const list = async (mod: typeof files | typeof batches, path: string) => {
  try {
    const res = await mod.GET(new Request(`http://localhost${path}`, { headers }));
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* checked below */
    }
    return { status: res.status, json, text };
  } catch (error) {
    return { status: 0, json: null, text: `threw: ${String(error)}` };
  }
};

let r = await list(files, "/api/files");
check(
  "the file list without a limit shows every file",
  r.status === 200 && r.json?.files?.length === 3,
  `${r.status} ${r.json?.files?.length}`
);
r = await list(files, "/api/files?limit=2");
check(
  "a numeric limit still cuts the file list",
  r.status === 200 && r.json?.files?.length === 2,
  `${r.status} ${r.json?.files?.length}`
);
r = await list(files, "/api/files?limit=abc");
check(
  "a limit that is not a number gives the default file list",
  r.status === 200 && r.json?.files?.length === 3,
  `${r.status} ${r.text.slice(0, 80)}`
);
r = await list(batches, "/api/batches?limit=abc");
check(
  "a limit that is not a number gives the default batch list",
  r.status === 200 && Array.isArray(r.json?.batches),
  `${r.status} ${r.text.slice(0, 80)}`
);
r = await list(batches, "/api/batches?limit=5");
check(
  "a numeric batch limit still answers",
  r.status === 200 && Array.isArray(r.json?.batches),
  `${r.status} ${r.text.slice(0, 80)}`
);

check("nothing was fetched", fetched.length === 0, fetched.join(", "));

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
