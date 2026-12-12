// The start chain after the 1.2.0 port: data folder choice, bootstrap's .env reading and file
// modes, the command's .env reader, the password reset, the native SQLite notice, the method
// rules, the TCP keep-alive setting, the cleartext HTTP/2 upgrade guard, and the WebSocket
// bridges (origin verdict, fragment limit, chunked frames, account slot release).
// Temp folders and a loopback socket only. From the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-startup-port.mts
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const write = (line: string) => process.stdout.write(line + "\n");
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const tmp = (label: string) => fs.mkdtempSync(path.join(os.tmpdir(), `startup-port-${label}-`));
const mode = (file: string) => fs.statSync(file).mode & 0o777;
const posix = process.platform !== "win32";

// Every path below runs with its own HOME, XDG_CONFIG_HOME and working folder.
const saved = {
  HOME: process.env.HOME,
  XDG: process.env.XDG_CONFIG_HOME,
  DATA_DIR: process.env.DATA_DIR,
  cwd: process.cwd(),
};
function withHome(home: string, xdg: string | undefined, fn: () => void) {
  process.env.HOME = home;
  if (xdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = xdg;
  delete process.env.DATA_DIR;
  try {
    fn();
  } finally {
    process.env.HOME = saved.HOME;
    if (saved.XDG === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = saved.XDG;
    process.env.DATA_DIR = saved.DATA_DIR;
  }
}

// ── data folder: an existing ~/.trouteai wins unless only the XDG folder has the database ──
const { DatabaseSync } = await import("node:sqlite");
/** A database as the server leaves it: the connections table, no encrypted rows. */
function makeDb(file: string) {
  const db = new DatabaseSync(file);
  db.exec(
    "CREATE TABLE provider_connections (id TEXT, access_token TEXT, refresh_token TEXT, api_key TEXT, id_token TEXT)"
  );
  db.close();
}
const { getDefaultDataDir } = await import("../../bin/cli/data-dir.mjs");
const { bootstrapEnv } = await import("../../scripts/build/bootstrap-env.mjs");
if (posix) {
  const cases: Array<
    [string, (home: string, xdg: string) => void, (home: string, xdg: string) => string]
  > = [
    ["no folder yet: the XDG folder", () => {}, (_h, x) => path.join(x, "trouteai")],
    [
      "~/.trouteai exists, no database anywhere: ~/.trouteai",
      (h) => fs.mkdirSync(path.join(h, ".trouteai")),
      (h) => path.join(h, ".trouteai"),
    ],
    [
      "~/.trouteai holds only a sub-folder, the XDG folder the database: the XDG folder",
      (h, x) => {
        fs.mkdirSync(path.join(h, ".trouteai", "logs"), { recursive: true });
        fs.mkdirSync(path.join(x, "trouteai"), { recursive: true });
        makeDb(path.join(x, "trouteai", "storage.sqlite"));
      },
      (_h, x) => path.join(x, "trouteai"),
    ],
    [
      "both hold a database: ~/.trouteai",
      (h, x) => {
        fs.mkdirSync(path.join(h, ".trouteai"));
        makeDb(path.join(h, ".trouteai", "storage.sqlite"));
        fs.mkdirSync(path.join(x, "trouteai"), { recursive: true });
        makeDb(path.join(x, "trouteai", "storage.sqlite"));
      },
      (h) => path.join(h, ".trouteai"),
    ],
  ];
  for (const [name, setup, expected] of cases) {
    const home = tmp("home");
    const xdg = path.join(home, "xdg");
    fs.mkdirSync(xdg);
    setup(home, xdg);
    withHome(home, xdg, () => {
      const got = getDefaultDataDir();
      check(`data folder: ${name}`, got === expected(home, xdg), got);
      // bootstrap persists its secrets in the same folder the command and the server use.
      process.chdir(home);
      try {
        bootstrapEnv({ quiet: true });
      } finally {
        process.chdir(saved.cwd);
      }
      check(
        `bootstrap writes server.env into that folder (${name})`,
        fs.existsSync(path.join(expected(home, xdg), "server.env"))
      );
    });
  }
  const home = tmp("home");
  withHome(home, undefined, () => {
    check(
      "data folder: no XDG_CONFIG_HOME, nothing yet: ~/.trouteai",
      getDefaultDataDir() === path.join(home, ".trouteai")
    );
  });
}

// ── bootstrap: .env values, private modes, the placeholder password ─────────────────────────
function runBootstrap(envText: string | null, extraEnv: Record<string, string> = {}) {
  const work = tmp("work");
  const dataDir = path.join(work, "data");
  if (envText !== null) fs.writeFileSync(path.join(work, ".env"), envText);
  const before = { ...process.env };
  const stderr: string[] = [];
  const realWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: unknown) => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  process.env.DATA_DIR = dataDir;
  for (const key of ["INITIAL_PASSWORD", "PORT", "JWT_SECRET", "API_KEY_SECRET"])
    delete process.env[key];
  Object.assign(process.env, extraEnv);
  process.chdir(work);
  try {
    const merged = bootstrapEnv({});
    return { merged, dataDir, stderr: stderr.join("") };
  } finally {
    process.chdir(saved.cwd);
    process.stderr.write = realWrite;
    for (const key of Object.keys(process.env)) if (!(key in before)) delete process.env[key];
    Object.assign(process.env, before);
  }
}

{
  const { merged } = runBootstrap(
    [
      "PORT=20221 # the dashboard",
      'INITIAL_PASSWORD="pa ss #1"',
      "MACHINE_ID_SALT=abc#def",
      "JWT_SECRET=  # set me",
      "API_KEY_SECRET='quoted' # note",
      "",
    ].join("\n")
  );
  check(".env: a comment after a value is not part of it", merged.PORT === "20221", merged.PORT);
  check(".env: a # inside quotes is data", merged.INITIAL_PASSWORD === "pa ss #1");
  check(".env: a # without a space before it is data", merged.MACHINE_ID_SALT === "abc#def");
  check(
    ".env: a value that is only a comment counts as unset (a secret is generated)",
    /^[0-9a-f]{128}$/.test(merged.JWT_SECRET || ""),
    String(merged.JWT_SECRET).slice(0, 12)
  );
  check(".env: a quoted value with a comment after it", merged.API_KEY_SECRET === "quoted");
}

if (posix) {
  const { dataDir } = runBootstrap(null);
  check("a new data folder is private (0700)", mode(dataDir) === 0o700, mode(dataDir).toString(8));
  check("a new server.env is private (0600)", mode(path.join(dataDir, "server.env")) === 0o600);

  // An install an earlier version made world-readable is tightened at the next start.
  const work = tmp("old");
  const old = path.join(work, "data");
  fs.mkdirSync(old, { mode: 0o755 });
  fs.chmodSync(old, 0o755);
  // Every secret is already there, so nothing is written: only the start-up repair changes modes.
  fs.writeFileSync(
    path.join(old, "server.env"),
    [
      `JWT_SECRET=${"a".repeat(128)}`,
      `STORAGE_ENCRYPTION_KEY=${"b".repeat(64)}`,
      "STORAGE_ENCRYPTION_KEY_VERSION=v1",
      `API_KEY_SECRET=${"c".repeat(64)}`,
      "",
    ].join("\n")
  );
  fs.chmodSync(path.join(old, "server.env"), 0o644);
  const before = process.env.DATA_DIR;
  process.env.DATA_DIR = old;
  process.chdir(work);
  const secretKeys = [
    "JWT_SECRET",
    "STORAGE_ENCRYPTION_KEY",
    "STORAGE_ENCRYPTION_KEY_VERSION",
    "API_KEY_SECRET",
  ];
  const keptSecrets = Object.fromEntries(secretKeys.map((k) => [k, process.env[k]]));
  for (const k of secretKeys) delete process.env[k];
  const envBefore = fs.readFileSync(path.join(old, "server.env"), "utf8");
  try {
    bootstrapEnv({ quiet: true });
  } finally {
    process.chdir(saved.cwd);
    process.env.DATA_DIR = before;
    for (const [k, v] of Object.entries(keptSecrets)) if (v !== undefined) process.env[k] = v;
  }
  check(
    "an old server.env keeps its content",
    fs.readFileSync(path.join(old, "server.env"), "utf8") === envBefore
  );
  check("an old server.env 0644 becomes 0600", mode(path.join(old, "server.env")) === 0o600);
  check(
    "an old data folder loses its bits for others",
    (mode(old) & 0o007) === 0,
    mode(old).toString(8)
  );
}

for (const value of ["CHANGEME", " changeme ", "ChangeMe"]) {
  const { stderr } = runBootstrap(null, { INITIAL_PASSWORD: value });
  check(`the placeholder password "${value}" is called out`, stderr.includes("CHANGEME"));
}
{
  const { stderr } = runBootstrap(null, { INITIAL_PASSWORD: "a-real-password" });
  check("a real password gets no placeholder warning", !stderr.includes("CHANGEME"));
}

// ── the trouteai command reads a .env by the same rule ──────────────────────────────────────
{
  const { parseEnvFile } = await import("../../scripts/build/sync-env.mjs");
  const work = tmp("cli");
  const file = path.join(work, ".env");
  fs.writeFileSync(
    file,
    [
      "PORT=20221 # the dashboard",
      'A="x # y"',
      "B=abc#def",
      "C=  # set me",
      "D='q' # n",
      "E=",
    ].join("\n")
  );
  const values = parseEnvFile(file);
  check("command .env: comment after a value", values.get("PORT") === "20221");
  check("command .env: # inside quotes", values.get("A") === "x # y");
  check("command .env: # without a space", values.get("B") === "abc#def");
  check("command .env: only a comment is empty", values.get("C") === "");
  check("command .env: quoted value then comment", values.get("D") === "q");
  check("command .env: empty value", values.get("E") === "");
}

// ── password reset: steps a passkey-only login down and signs every browser out ─────────────
{
  const { resetManagementPassword } = await import("../../bin/cli/sqlite.mjs");
  for (const [stored, expected] of [
    [JSON.stringify("only"), "on"],
    [JSON.stringify("on"), "on"],
    [JSON.stringify("off"), "off"],
    ["only", "on"], // stored without JSON quotes: the same mode
    ["not-json{", "not-json{"], // anything else is left alone
  ] as const) {
    const dbPath = path.join(tmp("db"), "storage.sqlite");
    const seed = new DatabaseSync(dbPath);
    seed.exec(
      "CREATE TABLE key_value (namespace TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (namespace, key))"
    );
    seed.prepare("INSERT INTO key_value VALUES ('settings', 'passkeyMode', ?)").run(stored);
    seed.prepare("INSERT INTO key_value VALUES ('auth', 'sessionEpoch', ?)").run("4");
    seed.close();
    await resetManagementPassword("new-password-1", dbPath);
    const db = new DatabaseSync(dbPath);
    const read = (ns: string, key: string) =>
      (
        db.prepare("SELECT value FROM key_value WHERE namespace = ? AND key = ?").get(ns, key) as
          { value: string } | undefined
      )?.value;
    const modeAfter = read("settings", "passkeyMode");
    let parsed: unknown = modeAfter;
    try {
      parsed = JSON.parse(String(modeAfter));
    } catch {
      /* stays raw */
    }
    check(
      `reset: stored passkey mode ${stored} becomes ${expected}`,
      parsed === expected,
      String(modeAfter)
    );
    check(`reset: the session epoch moves on (${stored})`, read("auth", "sessionEpoch") === "5");
    check(
      `reset: the password is saved (${stored})`,
      String(read("settings", "password")).startsWith('"$2')
    );
    db.close();
  }
}

// ── the dev start's SQLite notice ───────────────────────────────────────────────────────────
{
  const { ensureNativeSqlite } = await import("../../scripts/dev/ensure-native-sqlite.mjs");
  const warnings: string[] = [];
  const empty = tmp("root");
  fs.writeFileSync(path.join(empty, "package.json"), "{}");
  const result = ensureNativeSqlite({
    root: empty,
    logger: { warn: (m: string) => warnings.push(m) },
  });
  check(
    "sqlite notice: a missing driver is reported, not thrown",
    result.ok === false && warnings.length === 1
  );
  check(
    "sqlite notice: it says the built-in SQLite is used",
    /built-in SQLite/.test(warnings[0] || "")
  );
}

// ── method rules of the key routes ──────────────────────────────────────────────────────────
{
  const guard = (await import("../../scripts/dev/http-method-guard.cjs")).default;
  const answer = (method: string, url: string) => {
    const res = {
      statusCode: 0,
      headers: {} as Record<string, string>,
      setHeader(k: string, v: string) {
        this.headers[k.toLowerCase()] = v;
      },
      end() {},
    };
    const handled = guard.maybeHandleDisallowedMethod({ method, url, headers: {} }, res);
    return handled ? res.statusCode : 0;
  };
  check("PUT on a key group is allowed", answer("PUT", "/api/keys/groups/g1") === 0);
  check("PATCH on a key group is refused", answer("PATCH", "/api/keys/groups/g1") === 405);
  check("POST on a group's keys is allowed", answer("POST", "/api/keys/groups/g1/keys") === 0);
  check("GET on the key import is refused", answer("GET", "/api/keys/import") === 405);
  check("PATCH on one key stays allowed", answer("PATCH", "/api/keys/k1") === 0);
  check("PUT on one key stays refused", answer("PUT", "/api/keys/k1") === 405);
}

// ── TCP keep-alive setting, the same as the TypeScript side ─────────────────────────────────
{
  const { getMainServerTimeoutConfig } = await import("../../scripts/dev/main-server-timeouts.mjs");
  const ts = await import("../../src/shared/utils/runtimeTimeouts.ts");
  for (const value of [undefined, "0", "45000", "junk", "-5"]) {
    const env: Record<string, string> =
      value === undefined ? {} : { MAIN_SERVER_TCP_KEEPALIVE_MS: value };
    const quiet = () => {};
    const a = getMainServerTimeoutConfig(env, quiet).tcpKeepAliveInitialDelayMs;
    const b = ts.getMainServerTimeoutConfig(env, quiet).tcpKeepAliveInitialDelayMs;
    check(
      `keep-alive ${value ?? "(unset)"}: ${a} ms, same as the server code`,
      a === b,
      `${a} vs ${b}`
    );
  }
}

// ── cleartext HTTP/2 upgrade: answered in HTTP/1.1, WebSocket upgrades untouched ───────────
{
  const h2c = (await import("../../scripts/dev/h2c-upgrade-guard.cjs")).default;
  let upgrades = 0;
  const server = http.createServer(h2c.withH2cUpgradeGuard(), (req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => res.end(`${req.method} ${body} ${req.headers.upgrade ?? "-"}`));
  });
  server.on("upgrade", (req, socket, head) => {
    if (h2c.handleH2cUpgrade(server, req, socket, head)) return;
    upgrades++;
    socket.end(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n"
    );
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as net.AddressInfo).port;
  const raw = (text: string) =>
    new Promise<string>((resolve) => {
      const socket = net.connect(port, "127.0.0.1");
      let got = "";
      socket.on("data", (d) => {
        got += d;
        if (got.includes("\r\n\r\n") && /HTTP\/1\.1 (200|101)/.test(got))
          setTimeout(() => socket.end(), 30);
      });
      socket.on("close", () => resolve(got));
      socket.on("error", () => resolve(got));
      socket.setTimeout(3000, () => socket.destroy());
      socket.write(text);
    });
  const h2cAnswer = await raw(
    "POST /v1/messages HTTP/1.1\r\nHost: x\r\nConnection: Upgrade, HTTP2-Settings\r\nUpgrade: h2c\r\nHTTP2-Settings: AAMAAABkAAQCAAAAAAIAAAAA\r\nContent-Length: 2\r\n\r\nhi"
  );
  check(
    "h2c-only upgrade: an HTTP/1.1 200 answer",
    /^HTTP\/1\.1 200/.test(h2cAnswer),
    h2cAnswer.split("\r\n")[0]
  );
  check(
    "h2c-only upgrade: the body reaches the handler, the upgrade header is gone",
    h2cAnswer.endsWith("POST hi -")
  );
  const wsAnswer = await raw(
    "GET /v1/ws HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n"
  );
  check(
    "a WebSocket upgrade still reaches the upgrade listener",
    /^HTTP\/1\.1 101/.test(wsAnswer) && upgrades === 1
  );
  const mixed = await raw(
    "GET /v1/ws HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: h2c, websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n"
  );
  check(
    "an upgrade that also offers websocket is not rewritten",
    /^HTTP\/1\.1 101/.test(mixed) && upgrades === 2
  );
  await new Promise((r) => server.close(r));
}

// ── quota widget embed: only listed https (or loopback) origins, fails closed ──────────────
{
  const q = await import("../../scripts/build/quotaWidgetEmbed.mjs");
  check("embed: no list means no embedding", q.parseQuotaWidgetEmbedOrigins("").length === 0);
  check(
    "embed: a wildcard disables the whole list",
    q.parseQuotaWidgetEmbedOrigins("https://a.example,*").length === 0
  );
  check(
    "embed: plain http off loopback is refused",
    q.normalizeQuotaWidgetOrigin("http://a.example") === null
  );
  check(
    "embed: http on loopback is allowed",
    q.normalizeQuotaWidgetOrigin("http://127.0.0.1:3000") === "http://127.0.0.1:3000"
  );
  check(
    "embed: a path or credentials are refused",
    q.normalizeQuotaWidgetOrigin("https://u:p@a.example") === null &&
      q.normalizeQuotaWidgetOrigin("https://a.example/x") === null
  );
  check(
    "embed: a repeated entry disables the list",
    q.parseQuotaWidgetEmbedOrigins("https://a.example,https://a.example").length === 0
  );
  const allowed = ["https://a.example"];
  check(
    "embed: no session is refused",
    q.decideQuotaWidgetEmbedAccess({
      hasSession: false,
      ancestorOrigin: allowed[0],
      allowedOrigins: allowed,
    }).allowed === false
  );
  check(
    "embed: an unlisted ancestor is refused",
    q.decideQuotaWidgetEmbedAccess({
      hasSession: true,
      ancestorOrigin: "https://b.example",
      allowedOrigins: allowed,
    }).allowed === false
  );
  check(
    "embed: a listed ancestor with a session is allowed",
    q.decideQuotaWidgetEmbedAccess({
      hasSession: true,
      ancestorOrigin: allowed[0],
      allowedOrigins: allowed,
    }).allowed === true
  );
  check(
    "embed: Origin and Referer that disagree name no ancestor",
    q.ancestorOriginFromHeaders({ origin: "https://a.example", referer: "https://b.example/x" }) ===
      null
  );
  check("embed: cookie read by exact name", q.readRequestCookie("xa=1; a=2; a_b=3", "a") === "2");
}

// ── WebSocket bridges ───────────────────────────────────────────────────────────────────────
function fakeSocket() {
  const s = new EventEmitter() as EventEmitter & Record<string, any>;
  s.chunks = [] as Buffer[];
  s.writable = true;
  s.destroyed = false;
  s.write = (d: unknown) => {
    s.chunks.push(Buffer.isBuffer(d) ? d : Buffer.from(String(d), "latin1"));
    return true;
  };
  s.end = (d?: unknown) => {
    if (d) s.write(d);
    s.writable = false;
  };
  s.destroy = () => {
    s.destroyed = true;
  };
  s.setNoDelay = () => {};
  s.unshift = () => {};
  s.remoteAddress = "127.0.0.1";
  return s;
}
const written = (s: Record<string, any>) => Buffer.concat(s.chunks).toString("latin1");
function closeCode(socket: Record<string, any>): number | null {
  const all: Buffer = Buffer.concat(socket.chunks);
  const start = all.indexOf("\r\n\r\n");
  let offset = start >= 0 ? start + 4 : 0;
  while (offset + 2 <= all.length) {
    const opcode = all[offset] & 0x0f;
    let len = all[offset + 1] & 0x7f;
    let head = 2;
    if (len === 126) {
      len = all.readUInt16BE(offset + 2);
      head = 4;
    } else if (len === 127) {
      len = Number(all.readBigUInt64BE(offset + 2));
      head = 10;
    }
    if (opcode === 0x8) return len >= 2 ? all.readUInt16BE(offset + head) : 1005;
    offset += head + len;
  }
  return null;
}
function frame(opcode: number, payload: Buffer, fin = true) {
  let header: Buffer;
  if (payload.length < 126) header = Buffer.from([0, payload.length]);
  else if (payload.length <= 0xffff) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  header[0] = (fin ? 0x80 : 0) | opcode;
  header[1] |= 0x80;
  return Buffer.concat([header, Buffer.alloc(4), payload]);
}
const upgradeReq = (url: string, headers: Record<string, string> = {}) => ({
  url,
  headers: {
    host: "127.0.0.1:20221",
    upgrade: "websocket",
    connection: "Upgrade",
    "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
    "sec-websocket-version": "13",
    ...headers,
  },
  socket: { remoteAddress: "127.0.0.1" },
});
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

const { createTrouteaiWsBridge } = await import("../../scripts/dev/v1-ws-bridge.mjs");
const { createResponsesWsProxy } = await import("../../scripts/dev/responses-ws-proxy.mjs");

{
  // The handshake route's answer decides; one without its origin verdict fails closed.
  for (const [name, body, expectUpgrade] of [
    ["no originChecked", { ok: true, path: "/v1/ws" }, false],
    ["originChecked false", { ok: true, originChecked: false }, false],
    ["originChecked true", { ok: true, originChecked: true, path: "/v1/ws" }, true],
  ] as const) {
    let sentHandshake: string | null = null;
    const bridge = createTrouteaiWsBridge({
      baseUrl: "http://127.0.0.1:20221",
      fetchImpl: async (_url: unknown, init: { headers?: Record<string, string> } = {}) => {
        sentHandshake = init.headers?.["x-trouteai-ws-handshake"] ?? null;
        return Response.json(body);
      },
    });
    const socket = fakeSocket();
    await bridge.handleUpgrade(
      upgradeReq("/v1/ws", {
        origin: "https://evil.example",
        "x-forwarded-host": "a.example",
      }) as never,
      socket as never,
      Buffer.alloc(0)
    );
    const out = written(socket);
    check(
      `v1 handshake, ${name}: ${expectUpgrade ? "upgraded" : "refused 403"}`,
      expectUpgrade
        ? out.startsWith("HTTP/1.1 101")
        : out.startsWith("HTTP/1.1 403") && out.includes("ws_origin_unchecked"),
      out.split("\r\n")[0]
    );
    let parsed: Record<string, string> = {};
    try {
      parsed = JSON.parse(String(sentHandshake));
    } catch {
      /* stays empty */
    }
    check(
      `v1 handshake, ${name}: the upgrade's host headers go to the route`,
      parsed.host === "127.0.0.1:20221" && parsed["x-forwarded-host"] === "a.example"
    );
    socket.emit("close");
  }
}

async function openV1(onRequest: (body: string) => void = () => {}) {
  const bridge = createTrouteaiWsBridge({
    baseUrl: "http://127.0.0.1:20221",
    fetchImpl: async (_url: unknown, init: { method?: string; body?: string } = {}) => {
      if (init.method === "POST") {
        onRequest(String(init.body || ""));
        return new Response("data: [DONE]\n\n", {
          headers: { "content-type": "text/event-stream" },
        });
      }
      return Response.json({ ok: true, originChecked: true, path: "/v1/ws", authType: "api_key" });
    },
  });
  const socket = fakeSocket();
  await bridge.handleUpgrade(upgradeReq("/v1/ws") as never, socket as never, Buffer.alloc(0));
  return socket;
}

{
  // A frame that arrives in many small TCP chunks is put together once and read whole.
  const bodies: string[] = [];
  const socket = await openV1((b) => bodies.push(b));
  const text = JSON.stringify({
    type: "request",
    id: "r1",
    endpoint: "/v1/chat/completions",
    payload: { model: "m", messages: [{ role: "user", content: "x".repeat(300_000) }] },
  });
  const wire = frame(0x1, Buffer.from(text));
  for (let i = 0; i < wire.length; i += 1000) socket.emit("data", wire.subarray(i, i + 1000));
  await tick(100);
  check(
    "v1: a 300 KB frame in 1 KB chunks reaches the endpoint once",
    bodies.length === 1,
    String(bodies.length)
  );
  check("v1: and whole", bodies[0]?.includes("x".repeat(300_000)) === true);
  check("v1: the session stays open", closeCode(socket) === null);
  socket.emit("close");
}

{
  // Two frames in one chunk, then a frame split across the header.
  const bodies: string[] = [];
  const socket = await openV1((b) => bodies.push(b));
  const one = (id: string) =>
    frame(
      0x1,
      Buffer.from(
        JSON.stringify({ type: "request", id, endpoint: "/v1/messages", payload: { model: "m" } })
      )
    );
  socket.emit("data", Buffer.concat([one("a"), one("b")]));
  const third = one("c");
  socket.emit("data", third.subarray(0, 1));
  socket.emit("data", third.subarray(1));
  await tick(100);
  check(
    "v1: two frames in one chunk and one split in its header all arrive",
    bodies.length === 3,
    String(bodies.length)
  );
  socket.emit("close");
}

{
  // A message of more fragments than the limit ends the session with 1009.
  const socket = await openV1();
  const parts: Buffer[] = [frame(0x1, Buffer.from("{"), false)];
  for (let i = 0; i < 16 * 1024 + 1; i++) parts.push(frame(0x0, Buffer.alloc(0), false));
  socket.emit("data", Buffer.concat(parts));
  await tick(50);
  check(
    "v1: more than 16384 fragments: closed with 1009",
    closeCode(socket) === 1009,
    String(closeCode(socket))
  );
}

{
  // An empty-fragment message below the limit still works.
  const bodies: string[] = [];
  const socket = await openV1((b) => bodies.push(b));
  const text = JSON.stringify({
    type: "request",
    id: "f",
    endpoint: "/v1/messages",
    payload: { model: "m" },
  });
  socket.emit(
    "data",
    Buffer.concat([
      frame(0x1, Buffer.from(text.slice(0, 10)), false),
      frame(0x0, Buffer.alloc(0), false),
      frame(0x0, Buffer.from(text.slice(10)), true),
    ])
  );
  await tick(100);
  check("v1: a fragmented message with an empty fragment arrives whole", bodies.length === 1);
  socket.emit("close");
}

{
  // The Responses proxy hands each turn's account slot back, and stops asking after 5 refusals.
  const calls: Array<{ action: string; leaseId?: string; handshake?: unknown }> = [];
  let refuseRelease = false;
  let lease = 0;
  const proxy = createResponsesWsProxy({
    baseUrl: "http://127.0.0.1:20221",
    bridgeSecret: ["s", "e", "c"].join(""),
    fetchImpl: async (_url: unknown, init: { body?: string } = {}) => {
      const body = JSON.parse(String(init.body || "{}"));
      calls.push({ action: body.action, leaseId: body.leaseId, handshake: body.handshake });
      if (body.action === "authenticate") return Response.json({ ok: true });
      if (body.action === "prepare") {
        lease += 1;
        return Response.json({
          upstreamUrl: "wss://upstream.example/x",
          response: { model: "m" },
          leaseId: `L${lease}`,
        });
      }
      if (body.action === "release") {
        return refuseRelease
          ? Response.json({ error: "no" }, { status: 500 })
          : Response.json({ released: true });
      }
      return Response.json({ ok: true });
    },
    wsFactory: async () => {
      const upstream: Record<string, any> = { send() {}, close() {} };
      setTimeout(() => upstream.onopen?.(), 0);
      return upstream;
    },
  });
  const socket = fakeSocket();
  await proxy.handleUpgrade(
    upgradeReq("/v1/responses", { host: "127.0.0.1:20221" }) as never,
    socket as never,
    Buffer.alloc(0)
  );
  const auth = calls.find((c) => c.action === "authenticate");
  check(
    "responses: authenticate carries the handshake host headers",
    (auth?.handshake as Record<string, string> | undefined)?.host === "127.0.0.1:20221"
  );
  const create = (n: number) =>
    frame(
      0x1,
      Buffer.from(
        JSON.stringify({ type: "response.create", response: { model: "m", input: `t${n}` } })
      )
    );
  socket.emit("data", create(1));
  await tick(100);
  socket.emit("data", create(2));
  await tick(100);
  const released = calls.filter((c) => c.action === "release").map((c) => c.leaseId);
  check(
    "responses: the second turn hands the first turn's slot back",
    released.join(",") === "L1",
    released.join(",")
  );
  refuseRelease = true;
  socket.emit("close");
  await tick(4600);
  const tries = calls.filter((c) => c.action === "release" && c.leaseId === "L2").length;
  check("responses: a refused release is tried 5 times, then left", tries === 5, String(tries));
  await tick(1200);
  const later = calls.filter((c) => c.action === "release" && c.leaseId === "L2").length;
  check("responses: no retry after the last try", later === 5, String(later));
}

process.chdir(saved.cwd);
process.exit(failed > 0 ? 1 : 0);
