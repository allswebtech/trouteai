// GET /api/files/[id]/content downloads a stored file (uploaded through /v1/files by any client
// key) with its file name in Content-Disposition. A name with a character above U+00FF, a quote or
// a line break must not break the download (a header value is bytes 0-255 without CR/LF) nor add
// header parameters; the /v1 twin of this route already writes a safe name plus filename*=UTF-8''.
// A plain name keeps its old header byte for byte. In-process, no network: a settings write turns
// sign-in off (no setup write, so no readiness probe) and any fetch fails the check.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-file-download-name.mts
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

const { GET } = await import("../../src/app/api/files/[id]/content/route.ts");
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

const BODY = "made-up file content";
const make = (filename: string) =>
  createFile({
    bytes: Buffer.byteLength(BODY),
    filename,
    purpose: "batch",
    content: Buffer.from(BODY),
    mimeType: "text/plain",
  }).id;

const download = async (id: string) => {
  try {
    const res = await GET(new Request(`http://localhost/api/files/${id}/content`, { headers }), {
      params: Promise.resolve({ id }),
    });
    return {
      status: res.status,
      disposition: res.headers.get("content-disposition") ?? "",
      body: await res.text(),
    };
  } catch (error) {
    return {
      status: 0,
      disposition: "",
      body: `threw: ${error instanceof Error ? error.message : String(error)}`.slice(0, 120),
    };
  }
};

const ONE_PARAM = /^attachment; filename="[^"\r\n]*"(?:; filename\*=UTF-8''[^;\s"]+)?$/;
const starName = (disposition: string) => {
  const m = /filename\*=UTF-8''([^;\s]+)/.exec(disposition);
  return m ? decodeURIComponent(m[1]) : null;
};

let r = await download(make("shop-report.txt"));
check(
  "a plain file name keeps its old header",
  r.status === 200 && r.disposition === 'attachment; filename="shop-report.txt"' && r.body === BODY,
  `${r.status} ${r.disposition}`
);

const wide = "shop-résumé-日本.txt";
r = await download(make(wide));
check(
  "a name with a character above U+00FF downloads",
  r.status === 200 && r.body === BODY,
  `${r.status} ${r.body}`
);
check(
  "its header carries the full name in filename*",
  ONE_PARAM.test(r.disposition) && starName(r.disposition) === wide,
  r.disposition
);

const quoted = 'shop"; filename="other.exe';
r = await download(make(quoted));
check(
  "a quote in the name adds no header parameter",
  r.status === 200 && ONE_PARAM.test(r.disposition) && starName(r.disposition) === quoted,
  `${r.status} ${r.disposition}`
);

r = await download(make("shop\r\nX-Made-Up: 1.txt"));
check(
  "a line break in the name does not break the download",
  r.status === 200 && ONE_PARAM.test(r.disposition) && r.body === BODY,
  `${r.status} ${r.disposition || r.body}`
);

check("nothing was fetched", fetched.length === 0, fetched.join(", "));

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
