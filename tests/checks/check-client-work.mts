// What counts as a client's work for an updater's quiet moment (`inFlight` and `idleMs` of
// GET /api/health/ready). The HTTP server gives every request a ticket (scripts/dev/client-work.mjs)
// and the authz pipeline counts the ticket of a client API request that passed the sign-in; the
// count ends with the response, however it ends. The dashboard, the WebSocket handshake, management
// calls and refused sign-ins never count. The built server end to end: check-quiet-built.mts.
// In-process: the counter, the peer stamp and the real authz pipeline. No server.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-client-work.mts
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { NextRequest } from "next/server";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

process.env.JWT_SECRET = "made-up-" + randomUUID();
process.env.API_KEY_SECRET ||= "made-up-" + "check-secret-" + randomUUID();
delete process.env.INITIAL_PASSWORD;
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

const { createClientWork, WORK_TICKET_HEADER } = await import("../../scripts/dev/client-work.mjs");
const clientWorkTs = await import("../../src/server/authz/clientWork.ts");
const { runAuthzPipeline } = await import("../../src/server/authz/pipeline.ts");
const { stampPeerIp, ensurePeerStampToken } = await import("../../scripts/dev/peer-stamp.mjs");
const { signDashboardSession } = await import("../../src/server/auth/dashboardSession.ts");
const { updateSettings } = await import("../../src/lib/db/settings.ts");
const { hashManagementPassword } = await import("../../src/lib/auth/managementPassword.ts");
const { createApiKey } = await import("../../src/lib/db/apiKeys.ts");
const { computeReadiness } = await import("../../src/lib/health/readiness.ts");
ensurePeerStampToken();

check(
  "the server and the pipeline name the same ticket header",
  WORK_TICKET_HEADER === clientWorkTs.WORK_TICKET_HEADER,
  `${WORK_TICKET_HEADER} / ${clientWorkTs.WORK_TICKET_HEADER}`
);

// ── The counter (scripts/dev/client-work.mjs) ───────────────────────────────
let clock = 1_000;
const work = createClientWork(() => clock);
const fakeRequest = (headers: Record<string, string> = {}) => {
  const req = { headers: { ...headers } as Record<string, string> };
  const res = new EventEmitter();
  work.track(req, res);
  return { ticket: req.headers[WORK_TICKET_HEADER], res };
};
let a = fakeRequest({ [WORK_TICKET_HEADER]: "client-chosen" });
check(
  "every request gets a ticket of the server's own",
  !!a.ticket && a.ticket !== "client-chosen",
  String(a.ticket)
);
check(
  "nothing counts before the pipeline says so",
  work.state.inFlight === 0 && work.state.lastRequestAt === 0
);
clock = 2_000;
check(
  "its ticket begins the count",
  work.state.begin(a.ticket) === true &&
    work.state.inFlight === 1 &&
    work.state.lastRequestAt === 2_000
);
check(
  "a second begin of the same ticket does nothing",
  work.state.begin(a.ticket) === false && work.state.inFlight === 1
);
check(
  "an unknown ticket does nothing",
  work.state.begin("999999") === false &&
    work.state.begin("client-chosen") === false &&
    work.state.inFlight === 1
);
clock = 3_000;
a.res.emit("finish");
a.res.emit("close");
check(
  "an answered request ends its count once (finish, then close)",
  work.state.inFlight === 0 && work.state.lastRequestAt === 3_000,
  JSON.stringify(work.state)
);
check(
  "its ticket cannot begin again after its end",
  work.state.begin(a.ticket) === false && work.state.inFlight === 0
);

const cut = fakeRequest();
work.state.begin(cut.ticket);
cut.res.emit("close");
check("a stream cut by the client ends its count (close only)", work.state.inFlight === 0);

const early = fakeRequest();
early.res.emit("close");
check(
  "a request that ended during its sign-in is never counted",
  work.state.begin(early.ticket) === false && work.state.inFlight === 0
);

clock = 9_000;
const plain = fakeRequest();
plain.res.emit("finish");
plain.res.emit("close");
check(
  "a request never counted leaves the idle time alone",
  work.state.lastRequestAt === 3_000,
  String(work.state.lastRequestAt)
);

const many = Array.from({ length: 500 }, () => fakeRequest());
for (const m of many) work.state.begin(m.ticket);
check("many at once: each counts", work.state.inFlight === 500);
for (const m of many) m.res.emit(Math.random() < 0.5 ? "close" : "finish");
for (const m of many) m.res.emit("close");
check(
  "and each ends once, by whichever event comes first",
  work.state.inFlight === 0,
  String(work.state.inFlight)
);

const sock = new EventEmitter() as EventEmitter & { destroyed: boolean };
sock.destroyed = false;
check(
  "a signed-in socket counts while open",
  work.hold(sock) === true && work.state.inFlight === 1
);
sock.emit("close");
sock.emit("close");
check("and ends once when it closes", work.state.inFlight === 0);
const gone = new EventEmitter() as EventEmitter & { destroyed: boolean };
gone.destroyed = true;
check(
  "a socket already closed is not counted",
  work.hold(gone) === false && work.state.inFlight === 0
);
check("no socket: not counted", work.hold(null) === false && work.state.inFlight === 0);

// ── Who is a client at work ─────────────────────────────────────────────────
const kinds: Array<[string, string, boolean]> = [
  ["client_api_key", "key_abcd", true],
  ["relay_token", "relay_ab", true],
  ["sso_user", "oid-1", true],
  ["anonymous", "local", true],
  ["anonymous", "ws-handshake", false],
  ["dashboard_session", "dashboard", false],
  ["management_key", "m", false],
];
const wrong = kinds.filter(
  ([kind, id, want]) => clientWorkTs.isClientWork({ kind: kind as never, id }) !== want
);
check(
  "a key, a relay token, an SSO user and a keyless client are work; the dashboard is not",
  wrong.length === 0,
  JSON.stringify(wrong)
);
check(
  "no ticket: nothing begins",
  clientWorkTs.beginClientWork(null, { kind: "client_api_key", id: "k" }) === false
);

// ── The real pipeline ───────────────────────────────────────────────────────
await updateSettings({
  password: await hashManagementPassword("made-up-" + "quiet-password"),
  setupComplete: true,
  requireLogin: true,
});
const session = await signDashboardSession();
const apiKey = ((await createApiKey("quiet key", "quiet-machine")) as { key: string }).key;

const server = createClientWork();
globalThis.__trouteaiClientWork = server.state;
const HOST = "localhost:20341";
const open: Array<EventEmitter> = [];

type Opts = { cookie?: boolean; key?: string; xApiKey?: string; method?: string };
/** A request through the ticket, the peer stamp and the pipeline, as run-next.mjs does it. */
async function through(path: string, o: Opts = {}) {
  const headers: Record<string, string> = { host: HOST, "content-type": "application/json" };
  if (o.cookie) headers.cookie = `auth_token=${session}`;
  if (o.key) headers.authorization = `Bearer ${o.key}`;
  if (o.xApiKey) headers["x-api-key"] = o.xApiKey;
  const nodeReq = { headers, socket: { remoteAddress: "127.0.0.1" } };
  const res = new EventEmitter();
  open.push(res);
  server.track(nodeReq, res);
  stampPeerIp(nodeReq);
  const method = o.method ?? "GET";
  const req = new NextRequest(`http://${HOST}${path}`, {
    method,
    headers: nodeReq.headers as Record<string, string>,
    body: method === "GET" ? undefined : "{}",
  });
  const before = server.state.inFlight;
  const out = await runAuthzPipeline(req, { enforce: true });
  return {
    status: out.headers.get("x-middleware-next") ? 200 : out.status,
    counted: server.state.inFlight - before,
    forwardsTicket:
      [...out.headers.keys()].some((k) => k.includes(WORK_TICKET_HEADER)) ||
      (out.headers.get("x-middleware-override-headers") || "").includes(WORK_TICKET_HEADER),
    res,
  };
}

const cases: Array<[string, string, Opts, number, number]> = [
  ["a chat with the key", "/v1/chat/completions", { key: apiKey, method: "POST" }, 200, 1],
  ["the model list with the key", "/v1/models", { key: apiKey }, 200, 1],
  [
    "a message with the key in x-api-key",
    "/v1/messages",
    { xApiKey: apiKey, method: "POST" },
    200,
    1,
  ],
  [
    "a Responses request on the codex path with the key",
    "/codex/responses",
    { key: apiKey, method: "POST" },
    200,
    1,
  ],
  ["a chat without a key", "/v1/chat/completions", { method: "POST" }, 401, 0],
  [
    "a chat with a wrong key",
    "/v1/chat/completions",
    { key: "sk-wrong-0000", method: "POST" },
    401,
    0,
  ],
  ["the dashboard's model list (its session)", "/api/v1/models", { cookie: true }, 200, 0],
  ["the WebSocket handshake", "/api/v1/ws?handshake=1", {}, 200, 0],
  ["a dashboard API call", "/api/providers", { cookie: true }, 200, 0],
  ["a management call with only the key", "/api/providers", { key: apiKey }, 403, 0],
];
for (const [label, path, o, wantStatus, wantCount] of cases) {
  const r = await through(path, o);
  check(
    `${label}: ${wantCount ? "counts" : "does not count"}`,
    r.status === wantStatus && r.counted === wantCount,
    `status ${r.status}, counted ${r.counted}`
  );
  if (r.status === 200 && r.forwardsTicket) check(`${label}: the ticket is not passed on`, false);
}
check("four signed requests in flight", server.state.inFlight === 4, String(server.state.inFlight));
let ready = computeReadiness({ phase: "ready", databaseAlive: true, connections: [{}] });
check(
  "the ready answer says them",
  ready.inFlight === 4 && ready.idleMs === 0,
  JSON.stringify(ready)
);
for (const res of open) res.emit("close");
ready = computeReadiness({ phase: "ready", databaseAlive: true, connections: [{}] });
check(
  "all ended: nothing in flight",
  ready.inFlight === 0 && server.state.inFlight === 0,
  JSON.stringify(ready)
);

// A keyless install: every client is anonymous, and a client's work still counts.
process.env.REQUIRE_API_KEY = "false";
const keyless = await through("/v1/chat/completions", { method: "POST" });
check(
  "a keyless install: an anonymous chat counts",
  keyless.status === 200 && keyless.counted === 1,
  `status ${keyless.status}, counted ${keyless.counted}`
);
const keylessDash = await through("/api/v1/models", { cookie: true });
check(
  "a keyless install: the dashboard still does not count",
  keylessDash.status === 200 && keylessDash.counted === 0,
  `status ${keylessDash.status}, counted ${keylessDash.counted}`
);
keyless.res.emit("close");
keylessDash.res.emit("close");
check("ended: nothing in flight", server.state.inFlight === 0);

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
