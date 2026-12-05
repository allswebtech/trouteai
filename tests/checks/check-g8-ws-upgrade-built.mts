// WebSocket upgrades on the built server. Next attaches its own "upgrade" listener to the server
// of the first request it handles, and that listener ends the socket of every upgrade whose path
// is an app route (/v1/ws, /v1/responses) while the bridges of scripts/dev/run-next.mjs are still
// answering it: a WebSocket client of /v1 got a hang-up instead of an answer. This starts the
// built app (`npm run build` first) on a spare port with this check's DATA_DIR. From the root:
//   DATA_DIR=$(mktemp -d) WS_UPGRADE_PORT=21190 npx tsx --tsconfig tsconfig.json tests/checks/check-g8-ws-upgrade-built.mts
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

const PORT = Number(process.env.WS_UPGRADE_PORT || 21190);
const BASE = `http://127.0.0.1:${PORT}`;
const PASSWORD = ["ws", "upgrade", "check", "pass"].join("-");
const dataDir =
  process.env.DATA_DIR || fs.mkdtempSync(path.join(process.env.TMPDIR || "/tmp", "ws-upgrade-"));

if (!fs.existsSync(".build/next/BUILD_ID")) {
  write("FAIL  the build is missing: run npm run build first");
  process.exit(1);
}

const env: Record<string, string> = {};
for (const [k, v] of Object.entries(process.env)) {
  if (typeof v === "string" && !["PORT", "DASHBOARD_PORT", "API_PORT", "HOST"].includes(k))
    env[k] = v;
}
const child = spawn(process.execPath, ["app.cjs"], {
  env: { ...env, DATA_DIR: dataDir, PORT: String(PORT), INITIAL_PASSWORD: PASSWORD },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
child.stdout.on("data", (d) => (log += d));
child.stderr.on("data", (d) => (log += d));
const stop = () =>
  new Promise<void>((resolve) => {
    if (child.exitCode !== null) return resolve();
    child.once("exit", () => resolve());
    child.kill("SIGINT");
    setTimeout(() => child.kill("SIGKILL"), 15000).unref();
  });

async function ready() {
  for (let i = 0; i < 120; i++) {
    try {
      const res = await fetch(`${BASE}/healthz`, { signal: AbortSignal.timeout(2000) });
      if (res.status === 200) return true;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}

/** Opens a WebSocket; resolves with what happened first (open + first message, a status, an error). */
function upgrade(p: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number | string; first?: any; body?: string }>((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}${p}`, { headers });
    const timer = setTimeout(() => {
      ws.terminate();
      resolve({ status: "timeout" });
    }, 15000);
    const done = (r: { status: number | string; first?: any; body?: string }) => {
      clearTimeout(timer);
      resolve(r);
      ws.terminate();
    };
    ws.on("unexpected-response", (_req, res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => done({ status: res.statusCode ?? 0, body }));
    });
    ws.on("message", (d) => {
      let first: any = String(d);
      try {
        first = JSON.parse(first);
      } catch {
        // text
      }
      done({ status: 101, first });
    });
    ws.on("open", () => {
      if (p === "/live-ws") ws.send(JSON.stringify({ type: "subscribe", channels: ["requests"] }));
    });
    ws.on("error", (e: NodeJS.ErrnoException) => done({ status: `error ${e.code || e.message}` }));
  });
}

try {
  const up = await ready();
  check("the built gateway starts", up, up ? `port ${PORT}` : log.slice(-300));
  if (up) {
    // An HTTP request first: Next sets its own upgrade listener up on the first request.
    const login = await fetch(`${BASE}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE },
      body: JSON.stringify({ password: PASSWORD }),
    });
    const cookie = (login.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
    check(
      "dashboard sign-in",
      login.status === 200 && cookie.includes("auth_token"),
      `status ${login.status}`
    );

    let r = await upgrade("/v1/ws");
    check(
      "/v1/ws without a key: a 401 answer, not a hang-up",
      r.status === 401,
      `status ${r.status}`
    );
    r = await upgrade("/v1/responses");
    check(
      "/v1/responses without a key: a 401 answer, not a hang-up",
      r.status === 401,
      `status ${r.status}`
    );
    r = await upgrade("/v1/ws", { cookie });
    check(
      "/v1/ws with the dashboard session: opens with session.ready",
      r.status === 101 && r.first?.type === "session.ready",
      `status ${r.status} ${r.first?.type ?? ""}`
    );
    r = await upgrade("/live-ws", { cookie, origin: BASE });
    check(
      "the dashboard live socket still opens",
      r.status === 101 && r.first?.type === "welcome",
      `status ${r.status} ${r.first?.type ?? ""}`
    );
    // Any other upgrade still goes to Next's own handler (dev hot reload uses it too), which
    // ends one on a page path at once instead of leaving the socket open.
    r = await upgrade("/login");
    check(
      "an upgrade on a page path is still ended by Next, not left open",
      String(r.status).startsWith("error"),
      `status ${r.status}`
    );
    const page = await fetch(`${BASE}/login`);
    check("pages still answer after the upgrades", page.status === 200, `status ${page.status}`);
  }
} finally {
  await stop();
}
process.exit(failed > 0 ? 1 : 0);
