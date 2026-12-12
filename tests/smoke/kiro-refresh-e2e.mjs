// A whole Kiro token refresh through the real server, against the fake Kiro (mock-kiro.mjs) and
// its sign-in services (TROUTEAI_KIRO_AUTH_URL): no account, a temporary data folder and HOME,
// free ports. The server runs offline: tests/checks/no-network.mjs refuses every connection that
// leaves this computer, and a refused one fails the run. Needs `npm run build`.
//   node tests/smoke/kiro-refresh-e2e.mjs        (also `sh tests/all.sh refresh`)
// The accounts (kiro-refresh-seed.mts): "social" (Kiro's own sign-in) and "idc" (AWS IAM Identity
// Center) run out in one minute; "refused-social" and "refused-idc" have an access token Kiro
// answers with 401 and a refresh token it refuses; "good" needs no refresh; "stale-social" and
// "stale-idc" have an access token Kiro answers with 401 although it runs out in 50 minutes.
//  1. Parallel requests to both refreshing accounts: exactly one refresh each, never two at once
//     (Kiro's refreshes run one at a time), and every request goes out with the new token.
//  2. A plain kiro/<model> request meets the refused accounts first: the client still gets the
//     answer from the next account, never an empty one, and the refused accounts are set aside.
//  3. Parallel requests to the two "stale" accounts all meet the 401 and ask for a refresh: still
//     exactly one refresh each (Kiro's refresh tokens work once), and every client gets its answer.
//  4. On disk the rotated tokens are encrypted, and the refused accounts are switched off; after
//     a restart the server reads them back and the next requests need no second refresh.
//  5. The credential sweep and the dashboard's Test leave the refused accounts switched off (a
//     Kiro test sends nothing to Kiro, so it proves nothing about the refused token).
// Env: KIRO_REFRESH_KEEP=1 keeps the data folder and logs; KIRO_REFRESH_VERBOSE=1 prints what the
// fake Kiro saw.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const APP_DIR = resolve(HERE, "../..");
const VERBOSE = process.env.KIRO_REFRESH_VERBOSE === "1";
const PASSWORD = "Kiro-Refresh-Pass-123";
const MODEL = "kiro/claude-sonnet-5";
const SIGN_IN_HOST = /(^oidc\.[a-z0-9-]+\.amazonaws\.com$)|(\.auth\.desktop\.kiro\.dev$)/;

let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${!ok && detail ? `  (${detail})` : ""}`);
};
const note = (label, value) => VERBOSE && console.log(`  ${label}: ${JSON.stringify(value)}`);

const freePort = () =>
  new Promise((ok, fail) => {
    const s = net.createServer();
    s.once("error", fail);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => ok(port));
    });
  });

const DATA = mkdtempSync(join(tmpdir(), "trouteai-kirorefresh-"));
const HOME = join(DATA, "home");
mkdirSync(HOME);
const PORT = await freePort();
let MOCK_PORT = await freePort();
while (MOCK_PORT === PORT) MOCK_PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
const MOCK = `http://127.0.0.1:${MOCK_PORT}`;
const hex = (n) => randomBytes(n).toString("hex");
const ENV = {
  ...process.env,
  HOME,
  DATA_DIR: DATA,
  STORAGE_ENCRYPTION_KEY: hex(32),
  JWT_SECRET: hex(64),
  API_KEY_SECRET: hex(32),
  TROUTEAI_KIRO_RUNTIME_URL: MOCK,
  TROUTEAI_KIRO_AUTH_URL: MOCK,
  NO_NETWORK_LOG: join(DATA, "no-network.log"),
  // The background token check would refresh the accounts on its own; this test counts only
  // the refreshes the requests make.
  TROUTEAI_HEALTHCHECK_SKIP_PROVIDERS: "kiro",
};

const children = new Set();
function start(name, cmd, args, extraEnv = {}) {
  const child = spawn(cmd, args, {
    cwd: APP_DIR,
    env: { ...ENV, ...extraEnv },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const proc = { name, child, out: "", exited: null };
  child.stdout.on("data", (d) => (proc.out += d));
  child.stderr.on("data", (d) => (proc.out += d));
  child.on("exit", (code, signal) => {
    proc.exited = { code, signal };
    children.delete(proc);
  });
  children.add(proc);
  return proc;
}
async function waitFor(proc, text, seconds) {
  const until = Date.now() + seconds * 1000;
  while (!proc.out.includes(text)) {
    if (proc.exited || Date.now() > until) {
      console.log(`FAIL  ${proc.name} did not start (${proc.exited ? "it exited" : "timeout"})`);
      console.log(proc.out.split("\n").slice(-25).join("\n"));
      throw new Error("start failed");
    }
    await new Promise((r) => setTimeout(r, 200));
  }
}
async function stop(proc) {
  if (!proc || proc.exited) return;
  proc.child.kill("SIGINT");
  const until = Date.now() + 15_000;
  while (!proc.exited && Date.now() < until) await new Promise((r) => setTimeout(r, 200));
  if (!proc.exited) proc.child.kill("SIGKILL");
}
async function run(name, args) {
  const proc = start(name, "npx", ["--no-install", "tsx", "--tsconfig", "tsconfig.json", ...args]);
  while (!proc.exited) await new Promise((r) => setTimeout(r, 100));
  const last = proc.out
    .trim()
    .split("\n")
    .filter((l) => l.startsWith("{"))
    .pop();
  if (proc.exited.code !== 0 || !last) {
    console.log(`FAIL  ${name} failed:\n${proc.out.split("\n").slice(-15).join("\n")}`);
    throw new Error(`${name} failed`);
  }
  return JSON.parse(last);
}

let server = null;
const servers = [];
async function startServer() {
  server = start(
    `server ${servers.length + 1}`,
    process.execPath,
    ["--import", pathToFileURL(join(HERE, "../checks/no-network.mjs")).href, "app.cjs"],
    { PORT: String(PORT), INITIAL_PASSWORD: PASSWORD }
  );
  servers.push(server);
  await waitFor(server, "listening on", 120);
}

const mockGet = async (path) => (await fetch(MOCK + path)).json();

async function loginCookie() {
  const login = await fetch(`${BASE}/api/auth/login`, {
    method: "POST",
    headers: { origin: BASE, "content-type": "application/json" },
    body: JSON.stringify({ password: PASSWORD }),
  });
  return (login.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
}

async function adminKey() {
  const cookie = await loginCookie();
  const res = await fetch(`${BASE}/api/keys`, {
    method: "POST",
    headers: { origin: BASE, cookie, "content-type": "application/json" },
    body: JSON.stringify({ name: "kiro-refresh-key" }),
  });
  const key = (await res.json()).key;
  if (!key) throw new Error(`could not create an API key (${res.status})`);
  return key;
}

// One request; the answer's text whichever API and mode, and any error it carried.
async function ask(key, model, text, { stream = false, api = "messages" } = {}) {
  const openai = api === "openai";
  const res = await fetch(`${BASE}${openai ? "/v1/chat/completions" : "/v1/messages"}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
      ...(openai ? {} : { "anthropic-version": "2023-06-01" }),
    },
    body: JSON.stringify({
      model,
      max_tokens: 64,
      stream,
      messages: [{ role: "user", content: text }],
    }),
  });
  const body = await res.text();
  let answer = "";
  let error = "";
  const take = (j) => {
    if (!j || typeof j !== "object") return;
    if (j.error) error ||= JSON.stringify(j.error).slice(0, 200);
    if (j.type === "error") error ||= JSON.stringify(j).slice(0, 200);
    for (const c of j.content || []) if (c.type === "text") answer += c.text;
    if (j.delta?.type === "text_delta") answer += j.delta.text;
    for (const ch of j.choices || []) answer += ch.message?.content || ch.delta?.content || "";
  };
  if (stream) {
    for (const line of body.split("\n")) {
      if (!line.startsWith("data:")) continue;
      try {
        take(JSON.parse(line.slice(5)));
      } catch {}
    }
  } else {
    try {
      take(JSON.parse(body));
    } catch {
      error ||= body.slice(0, 200);
    }
  }
  return { status: res.status, answer, error };
}
const answered = (r) => r.status === 200 && r.answer.includes("pong") && !r.error;
const show = (r) => `${r.status} ${JSON.stringify(r.answer).slice(0, 60)} ${r.error}`;

const end = (t) => String(t || "").slice(-8);
const sentWith = (received, token) => received.filter((r) => r.tokenEnd === end(token));

let mock = null;
try {
  mock = start("fake Kiro", process.execPath, [join(HERE, "mock-kiro.mjs"), String(MOCK_PORT)]);
  await waitFor(mock, "mock kiro on", 30);
  const { ids } = await run("seed", ["tests/smoke/kiro-refresh-seed.mts", "seed"]);
  note("accounts", ids);

  // --- 1. parallel requests while both accounts run out
  await startServer();
  const key = await adminKey();
  const burst = [];
  for (let i = 0; i < 12; i++) {
    const model = i % 2 ? "rf-idc" : "rf-social";
    burst.push(
      ask(key, model, `pong burst-${i}`, {
        stream: i % 4 < 2,
        api: i % 3 === 2 ? "openai" : "messages",
      })
    );
  }
  const answers = await Promise.all(burst);
  check(
    "12 parallel requests to the two accounts that run out: all answered",
    answers.every(answered),
    answers
      .filter((r) => !answered(r))
      .map(show)
      .join(" | ")
  );
  const refreshes1 = await mockGet("/__refreshes");
  note("refreshes after the burst", refreshes1);
  const of = (list, token) => list.filter((r) => r.token === token);
  const socialRefresh = of(refreshes1, "trouteai-fake-refresh-social");
  const idcRefresh = of(refreshes1, "trouteai-fake-refresh-idc");
  check(
    "Kiro sign-in: exactly one refresh, and it rotated the token",
    socialRefresh.length === 1 &&
      socialRefresh[0].kind === "social" &&
      socialRefresh[0].status === 200,
    JSON.stringify(socialRefresh)
  );
  check(
    "IAM Identity Center: exactly one refresh, and it rotated the token",
    idcRefresh.length === 1 && idcRefresh[0].kind === "oidc" && idcRefresh[0].status === 200,
    JSON.stringify(idcRefresh)
  );
  const pair = [...socialRefresh, ...idcRefresh].sort((a, b) => a.start - b.start);
  check(
    "the two refreshes ran one after the other, never at once",
    pair.length === 2 && pair[1].start >= pair[0].end,
    JSON.stringify(pair)
  );
  const rotated = {
    social: socialRefresh[0]?.rotatedTo,
    idc: idcRefresh[0]?.rotatedTo,
  };
  const access = (refresh) =>
    refresh?.replace("trouteai-fake-refresh-", "trouteai-fake-kiro-access-");
  const received1 = await mockGet("/__received");
  note(
    "requests after the burst",
    received1.map((r) => `${r.tokenEnd} ${r.status}`)
  );
  for (const name of ["social", "idc"]) {
    const old = sentWith(received1, `trouteai-fake-kiro-access-${name}`).length;
    const fresh = sentWith(received1, access(rotated[name])).length;
    check(
      `${name}: all 6 requests went out with the new access token`,
      fresh === 6 && old === 0,
      `new ${fresh}, old ${old}`
    );
  }

  // --- 2. refused refreshes: the next account answers
  const fallback1 = await ask(key, MODEL, "pong fallback-1");
  check(
    "a plain request past two refused accounts: the next account answers",
    answered(fallback1),
    show(fallback1)
  );
  const fallback2 = await ask(key, MODEL, "pong fallback-2", { stream: true });
  check("the same, streamed: the next account answers", answered(fallback2), show(fallback2));
  const received2 = (await mockGet("/__received")).slice(received1.length);
  const refreshes2 = (await mockGet("/__refreshes")).slice(refreshes1.length);
  note(
    "requests of the refused part",
    received2.map((r) => `${r.tokenEnd} ${r.status}`)
  );
  note("refreshes of the refused part", refreshes2);
  const refusedTokens = ["refused-social", "refused-idc"].map(
    (n) => `trouteai-fake-kiro-access-${n}-expired`
  );
  const goodToken = "trouteai-fake-kiro-access-good";
  check(
    "the answers came from the account that works",
    sentWith(received2, goodToken).filter((r) => r.status === 200).length === 2,
    received2.map((r) => `${r.tokenEnd} ${r.status}`).join(" ")
  );
  const after1 = received2.slice(received2.findIndex((r) => r.tokenEnd === end(goodToken)) + 1);
  check(
    "the second request did not try the refused accounts again",
    refusedTokens.every((t) => sentWith(after1, t).length === 0),
    after1.map((r) => `${r.tokenEnd} ${r.status}`).join(" ")
  );
  // The refreshes the second request made: none for an account already set aside.
  const firstGood = received2.find((r) => r.tokenEnd === end(goodToken));
  const later = refreshes2.filter((r) => firstGood && r.start > firstGood.at);
  check(
    "the second request did not refresh the refused accounts again",
    later.length === 0,
    later.map((r) => `${r.token} ${r.status}`).join(" ")
  );

  // --- 3. Kiro answers 401 to access tokens that have not run out: parallel requests
  const receivedBase = (await mockGet("/__received")).length;
  const refreshBase = (await mockGet("/__refreshes")).length;
  const staleBurst = [];
  for (let i = 0; i < 12; i++) {
    const model = i % 2 ? "rf-stale-idc" : "rf-stale-social";
    staleBurst.push(
      ask(key, model, `pong stale-${i}`, {
        stream: i % 4 < 2,
        api: i % 3 === 2 ? "openai" : "messages",
      })
    );
  }
  const staleAnswers = await Promise.all(staleBurst);
  check(
    "12 parallel requests that meet Kiro's 401 on two accounts: all answered",
    staleAnswers.every(answered),
    staleAnswers
      .filter((r) => !answered(r))
      .map(show)
      .join(" | ")
  );
  const refreshes3 = (await mockGet("/__refreshes")).slice(refreshBase);
  note("refreshes after the 401s", refreshes3);
  const staleRefresh = {};
  for (const [name, kind] of [
    ["stale-social", "social"],
    ["stale-idc", "oidc"],
  ]) {
    const mine = of(refreshes3, `trouteai-fake-refresh-${name}`);
    staleRefresh[name] = mine;
    check(
      `${name}: exactly one refresh for the parallel 401s, and it rotated the token`,
      mine.length === 1 && mine[0].kind === kind && mine[0].status === 200,
      JSON.stringify(mine)
    );
  }
  check("no other refresh", refreshes3.length === 2, JSON.stringify(refreshes3));
  const stalePair = [...refreshes3].sort((a, b) => a.start - b.start);
  check(
    "the two refreshes after the 401s ran one after the other, never at once",
    stalePair.length === 2 && stalePair[1].start >= stalePair[0].end,
    JSON.stringify(stalePair)
  );
  const received4 = (await mockGet("/__received")).slice(receivedBase);
  note(
    "requests of the 401 part",
    received4.map((r) => `${r.tokenEnd} ${r.status}`)
  );
  for (const name of ["stale-social", "stale-idc"]) {
    rotated[name] = staleRefresh[name][0]?.rotatedTo;
    const dead = `trouteai-fake-kiro-access-${name}-expired`;
    const met401 = received4.filter((r) => r.expiredToken === dead).length;
    const fresh = sentWith(received4, access(rotated[name])).length;
    check(
      `${name}: ${met401} of 6 met the 401 (2 or more), all 6 went out with the new token`,
      met401 >= 2 && fresh === 6,
      `401 ${met401}, new ${fresh}`
    );
  }

  // --- 4. on disk, then a restart
  await stop(server);
  const stored = await run("read", ["tests/smoke/kiro-refresh-seed.mts", "read"]);
  note("stored", stored);
  for (const name of ["stale-social", "stale-idc"]) {
    const st = stored[name]?.status || {};
    check(
      `${name}: the account is active after the refresh that followed the 401`,
      st.testStatus === "active" && st.isActive === true,
      JSON.stringify(st)
    );
  }
  for (const name of ["social", "idc", "stale-social", "stale-idc"]) {
    const s = stored[name] || {};
    check(
      `${name}: the rotated tokens are stored encrypted and read back`,
      s.disk?.refreshToken === "enc" &&
        s.disk?.accessToken === "enc" &&
        s.refreshToken === rotated[name] &&
        s.accessToken === access(rotated[name]),
      JSON.stringify({ disk: s.disk, refreshToken: s.refreshToken })
    );
    const expiresAt = Date.parse(s.status?.expiresAt);
    check(
      `${name}: the stored expiry moved an hour ahead`,
      expiresAt > Date.now() + 50 * 60 * 1000,
      String(s.status?.expiresAt)
    );
  }
  check(
    "idc: its client secret stays encrypted",
    stored.idc?.disk?.clientSecret === "enc" &&
      stored.idc?.clientSecret === "trouteai-fake-client-secret",
    JSON.stringify(stored.idc?.disk)
  );
  // Kiro refused the refresh token: the account needs a new sign-in, so it is switched off.
  const switchedOff = (st) => st?.isActive === false && st?.testStatus === "expired";
  for (const n of ["refused-social", "refused-idc"]) {
    check(
      `${n}: the account whose refresh Kiro refused is switched off, marked expired`,
      switchedOff(stored[n]?.status),
      JSON.stringify(stored[n]?.status)
    );
  }

  const restartedAt = new Date().toISOString();
  await startServer();
  const key2 = await adminKey();
  const before = await mockGet("/__refreshes");
  const receivedBefore = (await mockGet("/__received")).length;
  const again = await Promise.all([
    ask(key2, "rf-social", "pong restart-social", { stream: true }),
    ask(key2, "rf-idc", "pong restart-idc"),
    ask(key2, MODEL, "pong restart-plain"),
  ]);
  check(
    "after a restart: both accounts and the plain request answer",
    again.every(answered),
    again.map(show).join(" | ")
  );
  const after = await mockGet("/__refreshes");
  check(
    "after a restart: no second refresh",
    after.length === before.length,
    JSON.stringify(after.slice(before.length))
  );
  const received3 = (await mockGet("/__received")).slice(receivedBefore);
  note(
    "requests after the restart",
    received3.map((r) => `${r.tokenEnd} ${r.status}`)
  );
  check(
    "after a restart: the stored new access tokens go out",
    ["social", "idc"].every((n) => sentWith(received3, access(rotated[n])).length === 1),
    received3.map((r) => `${r.tokenEnd} ${r.status}`).join(" ")
  );
  check(
    "after a restart: the refused accounts stay set aside",
    refusedTokens.every((t) => sentWith(received3, t).length === 0),
    received3.map((r) => `${r.tokenEnd} ${r.status}`).join(" ")
  );

  // --- 5. the credential sweep, then the dashboard's Test, on the refused accounts. Kiro's test
  // only looks at the token's expiry and sends nothing to Kiro, so it must not switch them back on.
  const cookie = await loginCookie();
  const account = async (name) => {
    const res = await fetch(`${BASE}/api/providers/${ids[name]}`, {
      headers: { origin: BASE, cookie },
    });
    return (await res.json()).connection || {};
  };
  const sweepUntil = Date.now() + 120_000;
  let swept = false;
  while (!swept && Date.now() < sweepUntil) {
    const good = await account("good");
    swept = typeof good.lastTested === "string" && good.lastTested > restartedAt;
    if (!swept) await new Promise((r) => setTimeout(r, 2000));
  }
  check("the credential sweep ran after the restart (it tested the working account)", swept);
  const afterSweep = {};
  for (const n of ["refused-social", "refused-idc"]) {
    afterSweep[n] = await account(n);
    check(
      `${n}: after the sweep the account is still switched off, marked expired`,
      switchedOff(afterSweep[n]),
      `isActive=${afterSweep[n].isActive} testStatus=${afterSweep[n].testStatus}`
    );
  }
  for (const n of ["refused-social", "refused-idc"]) {
    const res = await fetch(`${BASE}/api/providers/${ids[n]}/test`, {
      method: "POST",
      headers: { origin: BASE, cookie, "content-type": "application/json" },
      body: "{}",
    });
    const tested = await res.json();
    const st = await account(n);
    check(
      `${n}: Test in the dashboard keeps it switched off and expired`,
      res.status === 200 && st.lastTested !== afterSweep[n].lastTested && switchedOff(st),
      `test ${res.status} valid=${tested.valid}; isActive=${st.isActive} testStatus=${st.testStatus}`
    );
  }
  const receivedBefore5 = (await mockGet("/__received")).length;
  const plain5 = await ask(key2, MODEL, "pong after-sweep");
  const received5 = (await mockGet("/__received")).slice(receivedBefore5);
  check(
    "after the sweep and the Test: a plain request is answered and never tries a refused account",
    answered(plain5) && refusedTokens.every((t) => sentWith(received5, t).length === 0),
    `${show(plain5)}; ${received5.map((r) => `${r.tokenEnd} ${r.status}`).join(" ")}`
  );
  // Every connection the server tried beyond this computer was refused and logged. None may be
  // for a sign-in service: a refresh that missed the fake one would have sent the token out.
  const refused = existsSync(ENV.NO_NETWORK_LOG) ? readFileSync(ENV.NO_NETWORK_LOG, "utf8") : "";
  const hosts = [...new Set(refused.match(/(?<=connect |dns )\S+/g) || [])];
  const signIn = hosts.filter((h) => SIGN_IN_HOST.test(h));
  check("no refresh tried to reach a real sign-in service", signIn.length === 0, signIn.join(" "));
  if (hosts.length > signIn.length)
    console.log(
      `  other connections refused offline: ${hosts.filter((h) => !signIn.includes(h)).join(" ")}`
    );
} catch (e) {
  failed++;
  console.log(`FAIL  ${e?.message || e}`);
} finally {
  for (const p of [...children]) await stop(p);
  if (failed || process.env.KIRO_REFRESH_KEEP === "1") {
    for (const p of servers) writeFileSync(join(DATA, `${p.name.replace(" ", "-")}.log`), p.out);
    if (mock) writeFileSync(join(DATA, "mock.log"), mock.out);
    console.log(`  data folder and logs kept: ${DATA}`);
  } else {
    rmSync(DATA, { recursive: true, force: true });
  }
}
console.log(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
