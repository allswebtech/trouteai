// The quiet moment an updater waits for, on the built server. GET /api/health/ready says how much
// work the gateway is doing for its clients (`inFlight`) and for how long it has done none
// (`idleMs`); an updater updates only at 0 in flight after a quiet while. Only a client's
// real work may count: a request on a client API path that passed the API sign-in, and a Responses
// socket after its sign-in. An open dashboard page (its live socket), the dashboard's own calls,
// health probes, pages, static files and refused sign-ins never count, or anyone who can reach the
// port (or one open dashboard tab) would hold every update off for ever. This starts the built app
// (`npm run build` first) and a slow fake provider (tests/smoke/mock-slow.mjs) on spare ports with
// this check's DATA_DIR. From the root:
//   DATA_DIR=$(mktemp -d) QUIET_PORT=21193 QUIET_MOCK_PORT=21194 npx tsx --tsconfig tsconfig.json tests/checks/check-quiet-built.mts
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import WebSocket from "ws";

const write = (line: string) => process.stdout.write(line + "\n");
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const PORT = Number(process.env.QUIET_PORT || 21193);
const MOCK_PORT = Number(process.env.QUIET_MOCK_PORT || 21194);
const BASE = `http://127.0.0.1:${PORT}`;
const PASSWORD = ["quiet", "moment", "check", "pass"].join("-");
const dataDir =
  process.env.DATA_DIR || fs.mkdtempSync(path.join(process.env.TMPDIR || "/tmp", "quiet-"));

if (!fs.existsSync(".build/next/BUILD_ID")) {
  write("FAIL  the build is missing: run npm run build first");
  process.exit(1);
}

const env: Record<string, string> = {};
for (const [k, v] of Object.entries(process.env)) {
  if (typeof v === "string" && !["PORT", "DASHBOARD_PORT", "API_PORT", "HOST"].includes(k))
    env[k] = v;
}
const mock = spawn(process.execPath, ["tests/smoke/mock-slow.mjs", String(MOCK_PORT)], {
  env: { ...env, SLOW_FIRST_MS: "2500", PAUSE_MS: "2500" },
  stdio: "ignore",
});
const child = spawn(process.execPath, ["app.cjs"], {
  env: { ...env, DATA_DIR: dataDir, PORT: String(PORT), INITIAL_PASSWORD: PASSWORD },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
child.stdout.on("data", (d) => (log += d));
child.stderr.on("data", (d) => (log += d));
const stop = () =>
  new Promise<void>((resolve) => {
    mock.kill("SIGKILL");
    if (child.exitCode !== null) return resolve();
    child.once("exit", () => resolve());
    child.kill("SIGINT");
    setTimeout(() => child.kill("SIGKILL"), 15000).unref();
  });

async function up() {
  for (let i = 0; i < 120; i++) {
    try {
      const res = await fetch(`${BASE}/healthz`, { signal: AbortSignal.timeout(2000) });
      if (res.status === 200) return true;
    } catch {
      // not up yet
    }
    await sleep(1000);
  }
  return false;
}

/** The ready route's counts, as an updater reads them. */
async function busy() {
  const res = await fetch(`${BASE}/api/health/ready`, { headers: { accept: "application/json" } });
  const body = (await res.json()) as { inFlight?: unknown; idleMs?: unknown };
  return { inFlight: body.inFlight, idleMs: body.idleMs };
}
const show = (b: { inFlight: unknown; idleMs: unknown }) =>
  `inFlight ${b.inFlight}, idleMs ${b.idleMs}`;

/** Asks until the count is `want` (an answer that just ended closes a moment later). */
async function settlesAt(want: number, ms = 5000) {
  const until = Date.now() + ms;
  let b = await busy();
  while (b.inFlight !== want && Date.now() < until) {
    await sleep(100);
    b = await busy();
  }
  return b;
}

/** Opens a WebSocket; resolves when it is open (and gave its first message when `firstMessage`). */
function openSocket(p: string, headers: Record<string, string>, firstMessage = false) {
  return new Promise<{ status: number | string; ws?: WebSocket; first?: any }>((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}${p}`, { headers });
    const timer = setTimeout(() => {
      ws.terminate();
      resolve({ status: "timeout" });
    }, 15000);
    const done = (r: { status: number | string; ws?: WebSocket; first?: any }) => {
      clearTimeout(timer);
      resolve(r);
    };
    ws.on("unexpected-response", (_req, res) => {
      res.resume();
      done({ status: res.statusCode ?? 0 });
      ws.terminate();
    });
    ws.on("open", () => {
      if (p === "/live-ws") ws.send(JSON.stringify({ type: "subscribe", channels: ["requests"] }));
      if (!firstMessage) done({ status: 101, ws });
    });
    ws.once("message", (d) => {
      let first: any = String(d);
      try {
        first = JSON.parse(first);
      } catch {
        // text
      }
      if (firstMessage) done({ status: 101, ws, first });
    });
    ws.on("error", (e: NodeJS.ErrnoException) => done({ status: `error ${e.code || e.message}` }));
  });
}

const closeSocket = (ws?: WebSocket) =>
  new Promise<void>((resolve) => {
    if (!ws || ws.readyState === WebSocket.CLOSED) return resolve();
    ws.once("close", () => resolve());
    ws.close();
    setTimeout(() => {
      ws.terminate();
      resolve();
    }, 3000).unref();
  });

const hello = [{ role: "user", content: "hi" }];

try {
  const started = await up();
  check("the built gateway starts", started, started ? `port ${PORT}` : log.slice(-300));
  if (!started) throw new Error("not started");

  // ── Setup through the dashboard: a provider on the fake service, a key ─────
  const login = await fetch(`${BASE}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE },
    body: JSON.stringify({ password: PASSWORD }),
  });
  const cookie = (login.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
  const manage = { "content-type": "application/json", origin: BASE, cookie };
  const nodeRes = await fetch(`${BASE}/api/provider-nodes`, {
    method: "POST",
    headers: manage,
    body: JSON.stringify({
      name: "Slow",
      prefix: "slow",
      type: "openai-compatible",
      apiType: "chat",
      baseUrl: `http://127.0.0.1:${MOCK_PORT}/v1`,
    }),
  });
  const node = (await nodeRes.json().catch(() => ({}))) as any;
  const nodeId = node?.node?.id || node?.id;
  const conn = await fetch(`${BASE}/api/providers`, {
    method: "POST",
    headers: manage,
    body: JSON.stringify({ provider: nodeId, name: "slow-conn", apiKey: "sk-fake-upstream" }),
  });
  const made = await fetch(`${BASE}/api/keys`, {
    method: "POST",
    headers: manage,
    body: JSON.stringify({ name: "quiet" }),
  });
  const key = String(((await made.json().catch(() => ({}))) as any)?.key ?? "");
  check(
    "setup: signed in, a provider on the fake service and a key",
    login.status === 200 && !!nodeId && conn.status < 300 && key.startsWith("sk-"),
    `login ${login.status}, node ${nodeRes.status}, connection ${conn.status}, key ${made.status}`
  );
  const signed = {
    authorization: `Bearer ${key}`,
    "content-type": "application/json",
  };

  // ── The dashboard open, and requests that are no client's work ─────────────
  const live = await openSocket("/live-ws", { cookie, origin: BASE }, true);
  check(
    "the dashboard's live socket opens",
    live.status === 101 && live.first?.type === "welcome",
    `status ${live.status} ${live.first?.type ?? ""}`
  );
  const dashWs = await openSocket("/v1/ws", { cookie }, true);
  check(
    "a /v1/ws socket of the dashboard session opens",
    dashWs.status === 101,
    `status ${dashWs.status}`
  );

  const batchStart = Date.now();
  const noWork: Array<[string, string, RequestInit]> = [
    ["a model list without a key", "/v1/models", {}],
    [
      "a chat without a key",
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "slow/fast", messages: hello }),
      },
    ],
    [
      "a chat with a wrong key",
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { ...signed, authorization: "Bearer sk-wrong-0000" },
        body: JSON.stringify({ model: "slow/fast", messages: hello }),
      },
    ],
    [
      "a wrong x-api-key",
      "/v1/messages",
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": "sk-wrong-0000" },
        body: "{}",
      },
    ],
    [
      "a wrong key and a forged ticket",
      "/api/v1/models",
      { headers: { authorization: "Bearer sk-wrong-0000", "x-trouteai-work-ticket": "1" } },
    ],
    ["the dashboard's own model list", "/api/v1/models", { headers: { cookie } }],
    ["the dashboard's WebSocket handshake", "/v1/ws?handshake=1", { headers: { cookie } }],
    ["a dashboard API call", "/api/providers", { headers: { cookie } }],
    ["the dashboard page", "/dashboard", { headers: { cookie }, redirect: "manual" }],
    ["the root", "/", { redirect: "manual" }],
    ["the sign-in page", "/login", {}],
    ["a static file", "/favicon.ico", {}],
    ["an unknown path", "/no-such-page-here", {}],
    ["the health probe", "/healthz", {}],
    ["the ping probe", "/api/health/ping", {}],
  ];
  const statuses: string[] = [];
  for (const [label, p, init] of noWork) {
    const res = await fetch(BASE + p, init);
    await res.arrayBuffer().catch(() => null);
    statuses.push(`${label} ${res.status}`);
  }
  const unsignedResponses = await openSocket("/v1/responses", {});
  statuses.push(`a Responses socket without a key ${unsignedResponses.status}`);
  check(
    "the refused sign-ins were refused",
    statuses.filter((s) => / (401|403)$/.test(s)).length >= 5,
    statuses.join("; ")
  );
  await sleep(300);
  let b = await busy();
  check(
    "an open dashboard socket and unsigned requests leave nothing in flight",
    b.inFlight === 0,
    show(b)
  );
  const quietFor = Date.now() - batchStart;
  check(
    "and the idle time runs on through them",
    typeof b.idleMs === "number" && b.idleMs >= quietFor - 250,
    `${show(b)}, the requests began ${quietFor} ms ago`
  );

  // ── A signed streaming request: busy until its end ─────────────────────────
  const stream = await fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    headers: { ...signed, accept: "text/event-stream" },
    body: JSON.stringify({
      model: "slow/pause-mid",
      stream: true,
      max_tokens: 16,
      messages: hello,
    }),
  });
  const reader = stream.body!.getReader();
  const firstPart = await reader.read();
  b = await busy();
  check(
    "a signed streaming request makes it busy while it streams",
    stream.status === 200 && !firstPart.done && b.inFlight === 1 && b.idleMs === 0,
    `status ${stream.status}, ${show(b)}`
  );
  let text = new TextDecoder().decode(firstPart.value);
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    text += new TextDecoder().decode(part.value);
  }
  b = await settlesAt(0);
  check(
    "after its end nothing is in flight, and its end is the last work",
    text.includes("[DONE]") && b.inFlight === 0 && typeof b.idleMs === "number" && b.idleMs < 5000,
    show(b)
  );

  // ── A signed request waiting for its answer counts before any byte comes ───
  const slow = fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    headers: signed,
    body: JSON.stringify({ model: "slow/slow-first", stream: false, messages: hello }),
  }).then(async (res) => ({ status: res.status, body: await res.text() }));
  await sleep(1000);
  b = await busy();
  check("a signed request still waiting for its answer counts", b.inFlight === 1, show(b));
  const slowDone = await slow;
  b = await settlesAt(0);
  check(
    "and stops counting at its answer",
    slowDone.status === 200 && b.inFlight === 0,
    `status ${slowDone.status}, ${show(b)}`
  );

  // ── Streams the client cuts ────────────────────────────────────────────────
  const cut = [new AbortController(), new AbortController()];
  const hanging = await Promise.all(
    cut.map(async (c) => {
      const res = await fetch(`${BASE}/v1/chat/completions`, {
        method: "POST",
        headers: { ...signed, accept: "text/event-stream" },
        body: JSON.stringify({ model: "slow/hang", stream: true, messages: hello }),
        signal: c.signal,
      });
      const r = res.body!.getReader();
      await r.read();
      return r;
    })
  );
  b = await busy();
  check("two signed streams at once: two in flight", b.inFlight === 2, show(b));
  for (const c of cut) c.abort();
  for (const r of hanging) await r.cancel().catch(() => {});
  b = await settlesAt(0);
  check("streams cut by the client stop counting", b.inFlight === 0, show(b));

  // ── A signed request that ends in an error ─────────────────────────────────
  const gone = await fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    headers: signed,
    body: JSON.stringify({ model: "slow/gone", messages: hello }),
  });
  await gone.arrayBuffer().catch(() => null);
  b = await settlesAt(0);
  check(
    "a signed request that ends in an error stops counting",
    gone.status >= 400 && b.inFlight === 0,
    `status ${gone.status}, ${show(b)}`
  );

  // ── The Responses socket after its sign-in ─────────────────────────────────
  const responses = await openSocket("/v1/responses", { authorization: `Bearer ${key}` });
  if (responses.status === 503) {
    write("SKIP  a signed Responses socket (this platform has no WebSocket transport for it)");
  } else {
    b = await settlesAt(1);
    check(
      "a signed Responses socket counts while it is open",
      responses.status === 101 && b.inFlight === 1,
      `status ${responses.status}, ${show(b)}`
    );
    await closeSocket(responses.ws);
    b = await settlesAt(0);
    check("and stops counting when it closes", b.inFlight === 0, show(b));
  }

  await closeSocket(dashWs.ws);
  await closeSocket(live.ws);
  b = await settlesAt(0);
  check("the dashboard sockets closing leave the count at 0", b.inFlight === 0, show(b));
} catch (error) {
  if ((error as Error)?.message !== "not started")
    check("the check ran to its end", false, String(error));
} finally {
  await stop();
}
process.exit(failed > 0 ? 1 : 0);
