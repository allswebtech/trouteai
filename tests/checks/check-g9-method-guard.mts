// The HTTP method guard of the built server (scripts/dev/http-method-guard.cjs) answers 405 to a
// method its rule does not list. A rule must never refuse a method that the route file under
// src/app/api exports: POST /api/keys/groups matched the rule of a single key and a key group
// could not be created over HTTP. Part 1 compares every guarded path with its route file. Part 2
// starts the built app (`npm run build` first) on a spare port with this check's DATA_DIR, signs
// in and creates a key group over HTTP. A request target that is no path (`OPTIONS *`) is answered
// 400 by the guard, in both parts, and leaves no error in the server log. From the repository root:
//   DATA_DIR=$(mktemp -d) METHOD_GUARD_PORT=21191 npx tsx --tsconfig tsconfig.json tests/checks/check-g9-method-guard.mts
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import { createRequire } from "node:module";
import path from "node:path";

const write = (line: string) => process.stdout.write(line + "\n");
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const require = createRequire(import.meta.url);
const guard = require("../../scripts/dev/http-method-guard.cjs");
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"];

/** The methods a route file exports, and a sample path for it ([id] becomes a made-up id). */
function routes(dir: string, urlPath: string, out: Array<{ url: string; methods: string[] }>) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const seg = entry.name.startsWith("[") ? "sample-id-1" : entry.name;
      routes(full, `${urlPath}/${seg}`, out);
    } else if (entry.name === "route.ts") {
      const text = fs.readFileSync(full, "utf8");
      const methods = METHODS.filter((m) =>
        new RegExp(`export\\s+(async\\s+)?(function|const)\\s+${m}\\b`).test(text)
      );
      out.push({ url: urlPath, methods });
    }
  }
}
const table: Array<{ url: string; methods: string[] }> = [];
for (const base of ["keys", "auth/login", "auth/logout"]) {
  routes(path.join("src/app/api", base), `/api/${base}`, table);
}

/** Whether the guard lets a method through to the route (false: it answers 405 itself). */
function passes(url: string, method: string) {
  let status = 0;
  const res = { setHeader() {}, end() {}, set statusCode(v: number) { status = v; } };
  const refused = guard.maybeHandleDisallowedMethod({ method, url }, res);
  return !refused && status === 0;
}

for (const { url, methods } of table) {
  const refused = methods.filter((m) => !passes(url, m));
  const allowHeader = guard.getAllowHeader(url) ?? "no rule";
  check(
    `guard lets every method of ${url} through`,
    refused.length === 0,
    `route ${methods.join(" ")}; guard ${allowHeader}${refused.length ? `; refused ${refused.join(" ")}` : ""}`
  );
}
check("a method no route has is still refused (PUT /api/keys)", !passes("/api/keys", "PUT"));
check("and DELETE on the group list", !passes("/api/keys/groups", "DELETE"));
// A target that is no path (the asterisk form of OPTIONS) is answered 400 by the guard: Next threw
// "Invalid URL" on it, answered 500 and logged a stack trace for each one.
function statusFor(url: string, method: string) {
  let status = 0;
  const res = { setHeader() {}, end() {}, set statusCode(v: number) { status = v; } };
  guard.maybeHandleDisallowedMethod({ method, url }, res);
  return status;
}
check("OPTIONS * is answered 400 by the guard", statusFor("*", "OPTIONS") === 400, `status ${statusFor("*", "OPTIONS")}`);
check("GET * too", statusFor("*", "GET") === 400);
check("a path and an absolute http URL still pass", passes("/api/health", "GET") && passes("http://localhost/api/health", "GET"));

// Part 2: the built server.
const PORT = Number(process.env.METHOD_GUARD_PORT || 21191);
const BASE = `http://127.0.0.1:${PORT}`;
const PASSWORD = ["method", "guard", "check", "pass"].join("-");
const dataDir =
  process.env.DATA_DIR || fs.mkdtempSync(path.join(process.env.TMPDIR || "/tmp", "method-guard-"));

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

try {
  const up = await ready();
  check("the built server starts", up, up ? "" : log.slice(-300));
  if (up) {
    const login = await fetch(`${BASE}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE },
      body: JSON.stringify({ password: PASSWORD }),
    });
    const cookie = (login.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
    check("sign in", login.status === 200 && cookie.includes("auth_token"), `status ${login.status}`);
    const headers = { "content-type": "application/json", origin: BASE, cookie };
    const made = await fetch(`${BASE}/api/keys/groups`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "check-group" }),
    });
    const madeText = await made.text();
    check("POST /api/keys/groups creates a group", made.status === 201 || made.status === 200, `status ${made.status} ${madeText.slice(0, 120)}`);
    const list = await fetch(`${BASE}/api/keys/groups`, { headers: { cookie } });
    const listText = await list.text();
    check("the new group is listed", list.status === 200 && listText.includes("check-group"), `status ${list.status}`);
    const key = await fetch(`${BASE}/api/keys`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "check-key" }),
    });
    check("a key is still created (POST /api/keys)", key.status === 200 || key.status === 201, `status ${key.status}`);
    const put = await fetch(`${BASE}/api/keys`, { method: "PUT", headers, body: "{}" });
    check("PUT /api/keys is still refused by the guard", put.status === 405, `status ${put.status}`);
    const star = await new Promise<string>((resolve) => {
      const socket = net.connect(PORT, "127.0.0.1");
      let answer = "";
      socket.setTimeout(15000, () => socket.destroy());
      socket.on("data", (chunk) => (answer += chunk));
      socket.on("error", () => resolve(answer));
      socket.on("close", () => resolve(answer));
      socket.write(`OPTIONS * HTTP/1.1\r\nHost: 127.0.0.1:${PORT}\r\nConnection: close\r\n\r\n`);
    });
    check("the server answers OPTIONS * with 400", /^HTTP\/1\.1 400 /.test(star), star.split("\r\n")[0]);
    check("and writes no Invalid URL error to its log", !log.includes("Invalid URL"));
  }
} finally {
  await stop();
}
process.exit(failed ? 1 : 0);
