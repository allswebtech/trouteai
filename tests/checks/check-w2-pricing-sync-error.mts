// POST /api/pricing/sync (the "Sync pricing" button of the settings page) fetches the LiteLLM price
// list. When that fails, the answer carries the reason, and the page shows it. The reason is an
// internal error text: it must reach the client the way the other routes show one (through
// sanitizeErrorMessage: first line only, no stack frames with their source paths), while a plain
// reason stays readable. A working sync keeps its answer.
// In-process, no network: fetch is replaced after the imports (the price module is imported first),
// and a settings write turns sign-in off (no setup write, so no readiness probe).
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-pricing-sync-error.mts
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

await import("../../open-sse/utils/proxyFetch.ts");
await import("../../src/lib/pricingSync.ts");
const { POST } = await import("../../src/app/api/pricing/sync/route.ts");
const { updateSettings } = await import("../../src/lib/db/settings.ts");

let mode: "path" | "ok" = "path";
const fetched: string[] = [];
globalThis.fetch = (async (url: unknown) => {
  fetched.push(String(url));
  if (mode === "path") {
    throw new Error(
      "ENOENT: no such file or directory, open '/srv/shop/data/pricing-cache.json'\n" +
        "    at Object.openSync (/srv/shop/app/node_modules/made-up/index.js:10:3)"
    );
  }
  return new Response(
    JSON.stringify({
      "gpt-made-up-mini": {
        litellm_provider: "openai",
        input_cost_per_token: 0.000001,
        output_cost_per_token: 0.000002,
        mode: "chat",
      },
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}) as typeof fetch;

await updateSettings({ requireLogin: false });

const sync = async () => {
  const res = await POST(
    new Request("http://localhost/api/pricing/sync", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ dryRun: true }),
    }) as never
  );
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* checked below */
  }
  return { status: res.status, text, json };
};

let r = await sync();
check(
  "a failed sync answers 502 with a reason",
  r.status === 502 && typeof r.json?.error === "string" && r.json.error.length > 0,
  `${r.status} ${r.text.slice(0, 120)}`
);
// The quoted data-file path of the first line stays: sanitizeErrorMessage keeps paths that are not
// source files (a known limit of the shared helper, open-sse/utils/error.ts).
check(
  "the stack line and the source path in it do not reach the client",
  !r.text.includes("node_modules/made-up/index.js"),
  r.text.slice(0, 200)
);
check(
  "the reason has no stack line",
  !/\n\s+at /.test(String(r.json?.error)),
  r.text.slice(0, 200)
);
check(
  "the reason stays readable",
  String(r.json?.error).includes("no such file or directory"),
  String(r.json?.error)
);

mode = "ok";
r = await sync();
check(
  "a working sync keeps its answer",
  r.status === 200 &&
    r.json?.success === true &&
    r.json?.modelCount >= 1 &&
    r.json?.error === undefined,
  `${r.status} ${r.text.slice(0, 120)}`
);
function hostOf(u: string | undefined): string {
  try {
    return new URL(String(u)).hostname;
  } catch {
    return "";
  }
}
check(
  "only the price list was fetched",
  fetched.length > 0 && fetched.every((u) => hostOf(u) === "raw.githubusercontent.com"),
  fetched.join(", ")
);

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
