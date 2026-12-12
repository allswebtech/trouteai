// The Run button of the media example cards (Dashboard > Media providers > a provider). The
// cards sent "Authorization: Bearer <key>" with the key from GET /api/keys, and that route only
// ever returns masked keys (first 8 characters, ****, last 4). With REQUIRE_API_KEY on (the
// default) and one API key made, the gateway refuses such a bearer with 401 "Invalid API key",
// so Run failed on every kind. The page is signed in by its dashboard cookie, as the chat card
// already is: the run request carries no Authorization header.
// In-process: the card sources, the peer stamp and the real authz pipeline. No server.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-media-run.mts
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const CARDS_DIR = path.join(
  import.meta.dirname,
  "../../src/app/(dashboard)/dashboard/media-providers/components"
);
const CARDS = [
  "EmbeddingExampleCard.tsx",
  "ImageExampleCard.tsx",
  "MusicExampleCard.tsx",
  "OcrExampleCard.tsx",
  "SttExampleCard.tsx",
  "TtsExampleCard.tsx",
  "VideoExampleCard.tsx",
  "WebFetchExampleCard.tsx",
  "WebSearchExampleCard.tsx",
];

/**
 * The options object of the Run request: from `fetch(ENDPOINT_PATH, {` to its `body` entry
 * (`body: ...` or the shorthand `body,`). When the headers are a variable (`headers,` or
 * `headers: name`), the object literal that variable is set to is added, so a header built
 * before the call is seen too. The cURL sample further down is never part of it.
 */
function runRequestHead(source: string): string | null {
  const start = source.indexOf("await fetch(ENDPOINT_PATH, {");
  if (start < 0) return null;
  const bodyAt = source.slice(start).search(/\bbody\s*[:,]/);
  if (bodyAt < 0) return null;
  const head = source.slice(start, start + bodyAt);
  const named = /\bheaders(?:\s*:\s*([A-Za-z_$][\w$]*))?\s*,/.exec(head);
  if (!named) return head;
  const name = named[1] ?? "headers";
  const decl = new RegExp(
    `const ${name.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}\\b[^=]*=\\s*\\{`
  ).exec(source);
  if (!decl) return null;
  const close = source.indexOf("};", decl.index);
  return close < 0 ? null : head + source.slice(decl.index, close);
}

for (const card of CARDS) {
  const head = runRequestHead(fs.readFileSync(path.join(CARDS_DIR, card), "utf8"));
  check(`${card}: the Run request is found`, head !== null);
  if (head === null) continue;
  check(
    `${card}: the Run request sends no Authorization header (the page cookie signs it in)`,
    !/authorization/i.test(head)
  );
}

// Why: the gateway refuses the masked key a card used to send, and lets the signed-in page in.
process.env.JWT_SECRET = "made-up-" + randomUUID();
process.env.API_KEY_SECRET ||= "made-up-" + "check-secret-" + randomUUID();
delete process.env.INITIAL_PASSWORD;
delete process.env.TROUTEAI_TRUST_PROXY;
delete process.env.REQUIRE_API_KEY;
// The setup-complete write starts a loopback readiness probe on the dashboard port (20017 by
// default, the port of a real gateway): point it at a port that was free a moment ago instead.
{
  const net = await import("node:net");
  const probe = net.createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", () => done()));
  const { port } = probe.address() as { port: number };
  await new Promise<void>((done) => probe.close(() => done()));
  process.env.DASHBOARD_PORT = String(port);
  delete process.env.TROUTEAI_PORT;
}

const { runAuthzPipeline } = await import("../../src/server/authz/pipeline.ts");
const { stampPeerIp, ensurePeerStampToken } = await import("../../scripts/dev/peer-stamp.mjs");
const { signDashboardSession } = await import("../../src/server/auth/dashboardSession.ts");
const { updateSettings } = await import("../../src/lib/db/settings.ts");
const { hashManagementPassword } = await import("../../src/lib/auth/managementPassword.ts");
const { createApiKey } = await import("../../src/lib/db/apiKeys.ts");
const { maskStoredApiKey } = await import("../../src/lib/apiKeyExposure.ts");
ensurePeerStampToken();

await updateSettings({
  password: await hashManagementPassword("made-up-" + "w2-password"),
  setupComplete: true,
  requireLogin: true,
});
const session = await signDashboardSession();
const apiKey = ((await createApiKey("w2 key", "w2-machine")) as { key: string }).key;
const masked = maskStoredApiKey(apiKey) as string;

const HOST = "localhost:20341";
const OWN = `http://${HOST}`;

/** A Run request of a card through the peer stamp and the pipeline; 200 when it reaches the route. */
async function status(p: string, bearer: string | null) {
  const headers: Record<string, string> = {
    host: HOST,
    origin: OWN,
    "sec-fetch-site": "same-origin",
    "content-type": "application/json",
    cookie: `auth_token=${session}`,
  };
  if (bearer !== null) headers.authorization = `Bearer ${bearer}`;
  const nodeReq = { headers, socket: { remoteAddress: "127.0.0.1" } };
  stampPeerIp(nodeReq);
  const req = new NextRequest(OWN + p, {
    method: "POST",
    headers: nodeReq.headers as Record<string, string>,
    body: "{}",
  });
  const res = await runAuthzPipeline(req, { enforce: true });
  return res.headers.get("x-middleware-next") ? 200 : res.status;
}

for (const p of ["/api/v1/audio/speech", "/api/v1/images/generations", "/api/v1/search"]) {
  const old = await status(p, masked);
  check(
    `${p}: the masked key from GET /api/keys is refused as a bearer`,
    old === 401,
    `status ${old}`
  );
  const now = await status(p, null);
  check(`${p}: the signed-in page without a bearer passes`, now === 200, `status ${now}`);
}
const real = await status("/api/v1/audio/speech", apiKey);
check("a real API key still passes as before", real === 200, `status ${real}`);
process.exit(failed ? 1 : 0);
