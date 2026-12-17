// A combo that lists each account as its own step looks every account up on every request. An
// account that cools down for hours, or one that is switched off, wrote the same warning for each
// of those lookups ("all 1 accounts rate limited", "No credentials for kiro"), so the log file
// filled up with them and rotated away everything else within hours. Now each state is written
// once at warn (again when it changes, and once per 10 minutes while it lasts); the repeats go to
// debug. What the lookup returns does not change, and the same step still answers.
// In-process: the real credential lookup and the real /v1/messages path, only Kiro's fetch is a
// stand-in; the log is read from a capturing logger. Fake data only; no network.
//   sh tests/checks/run.sh check-auth-pinned-log-throttle.mts
import pino from "pino";

for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const print = (line: string) => process.stdout.write(line + "\n");
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  print(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const obs = (line: string) => print(`OBS   ${line}`);

// Every log line of the app, as pino writes it. The app's logger may already exist (a stand-in
// loaded before this file uses it): then its children are made by the capturing logger.
type Line = { level: number; tag?: string; msg?: string; errorBody?: unknown };
const lines: Line[] = [];
const capture = pino(
  { level: "debug" },
  {
    write(s: string) {
      try {
        lines.push(JSON.parse(s));
      } catch {}
    },
  }
);
const shared = globalThis as unknown as {
  __trouteaiLoggerResource?: {
    logger: { child: (b: object) => unknown };
    close: () => Promise<void>;
  };
};
if (shared.__trouteaiLoggerResource) {
  shared.__trouteaiLoggerResource.logger.child = (b: object) => capture.child(b);
} else {
  shared.__trouteaiLoggerResource = { logger: capture as never, close: async () => {} };
}
const WARN = 40;
const DEBUG = 20;
const count = (from: number, level: number, tag: string, re: RegExp) =>
  lines
    .slice(from)
    .filter((l) => l.level === level && l.tag === tag && re.test(String(l.msg ?? ""))).length;

const { createProviderConnection, updateProviderConnection } =
  await import("../../src/lib/db/providers.ts");
const { getProviderCredentials } = await import("../../src/sse/services/auth.ts");
const { createCombo } = await import("../../src/lib/db/combos.ts");
const { createApiKey } = await import("../../src/lib/db/apiKeys.ts");
const { POST: messagesPost } = await import("../../src/app/api/v1/messages/route.ts");
const { crc32 } = await import("../../open-sse/executors/kiro/eventstream.ts");

const HOUR = 3600_000;
const in_ = (ms: number) => new Date(Date.now() + ms).toISOString();

// Kiro accounts in the states of the live log: cooling down for 364 h (a monthly quota) and for
// 15 h, switched off by the gateway (its sign-in is dead), switched off by hand, and one healthy.
async function kiro(
  name: string,
  state: { isActive: boolean; testStatus: string; until?: string; lastErrorType?: string }
) {
  const row = (await createProviderConnection({
    provider: "kiro",
    authType: "oauth",
    name,
    accessToken: `fake-token-${name}`,
    refreshToken: `fake-refresh-${name}`,
    isActive: true,
    testStatus: "active",
    expiresAt: in_(HOUR),
    providerSpecificData: {
      profileArn: "arn:aws:codewhisperer:us-east-1:000000000000:profile/TEST",
      authMethod: "builder-id",
    },
  } as never)) as { id: string };
  await updateProviderConnection(row.id, {
    isActive: state.isActive,
    testStatus: state.testStatus,
    rateLimitedUntil: state.until ?? null,
    ...(state.lastErrorType ? { lastErrorType: state.lastErrorType } : {}),
  } as never);
  return row.id;
}

// What a combo step's lookup asks for: one pinned account, also as the allow-list.
const lookupPinned = (id: string) =>
  getProviderCredentials("kiro", null, [id], "claude-sonnet-5", { forcedConnectionId: id });

// 1. The throttle itself, with its own clock.
try {
  const { createLogThrottle } = await import("../../src/shared/utils/logThrottle.ts");
  const t = createLogThrottle({ intervalMs: 600_000, maxKeys: 4 });
  const A = "kiro|a|rateLimited|1";
  const first = t.shouldWarn(A, 1_000);
  let repeats = 0;
  for (let i = 1; i <= 100; i++) if (t.shouldWarn(A, 1_000 + i * 1_000)) repeats++;
  check(
    "throttle: the first time of a state warns, 100 repeats within 10 minutes do not",
    first && repeats === 0,
    `first=${first} repeats=${repeats}`
  );
  check(
    "throttle: a changed state (another key) warns at once",
    t.shouldWarn("kiro|a|noCredentials|1", 200_000) === true
  );
  check(
    "throttle: a state that lasts warns again after 10 minutes, then is quiet again",
    t.shouldWarn(A, 1_000 + 600_000) === true && t.shouldWarn(A, 2_000 + 600_000) === false
  );
  let flips = 0;
  for (let i = 0; i < 50; i++)
    if (t.shouldWarn(i % 2 ? A : "kiro|a|noCredentials|1", 700_000 + i)) flips++;
  check(
    "throttle: two states that alternate do not warn on every switch",
    flips === 0,
    `${flips} warnings`
  );
  for (let i = 0; i < 50; i++) t.shouldWarn(`key-${i}`, 800_000 + i);
  check("throttle: the key map stays at its cap", t.size <= 4, `size=${t.size}`);
} catch (err) {
  check("throttle: helper loads", false, String((err as Error)?.message ?? err).slice(0, 120));
}

// 2. N lookups of a pinned account that cools down for 364 h: one warning, the same answer.
const N = 20;
const monthly = await kiro("quota-monthly", {
  isActive: false,
  testStatus: "unavailable",
  until: in_(364 * HOUR),
});
const daily = await kiro("quota-15h", {
  isActive: false,
  testStatus: "unavailable",
  until: in_(15 * HOUR),
});
const dead = await kiro("signin-dead", {
  isActive: false,
  testStatus: "error",
  lastErrorType: "account_deactivated",
});
{
  const from = lines.length;
  const answers: unknown[] = [];
  for (let i = 0; i < N; i++) answers.push(await lookupPinned(monthly));
  const warns = count(from, WARN, "AUTH", /rate limited \(reset after 36\dh/);
  const quiet = count(from, DEBUG, "AUTH", /rate limited \(reset after 36\dh/);
  check(
    `${N} lookups of a pinned account cooling down for 364 h log one warning, not ${N}`,
    warns === 1,
    `${warns} warn, ${quiet} debug`
  );
  check("the repeats are still in the log at debug", quiet === N - 1, `${quiet} debug`);
  const a = answers[0] as Record<string, unknown> | null;
  const same = answers.every((x) => JSON.stringify(x) === JSON.stringify(answers[0]));
  check(
    "the lookup's answer is unchanged: allRateLimited, retryAfter, retryAfterHuman only",
    same &&
      !!a &&
      JSON.stringify(Object.keys(a)) ===
        JSON.stringify(["allRateLimited", "retryAfter", "retryAfterHuman"]) &&
      a.allRateLimited === true &&
      typeof a.retryAfter === "string" &&
      /^reset after 36\dh/.test(String(a.retryAfterHuman)),
    JSON.stringify(a)
  );
  const lastWarn = lines.slice(from).find((l) => l.level === WARN && l.tag === "AUTH");
  obs(`warning: ${String(lastWarn?.msg)}`);
}
{
  const from = lines.length;
  for (let i = 0; i < N; i++) await lookupPinned(daily);
  const warns = count(from, WARN, "AUTH", /rate limited \(reset after 1[45]h/);
  check(
    `another pinned account cooling down for 15 h: its own single warning (${N} lookups)`,
    warns === 1,
    `${warns} warn`
  );
}
{
  // The reset moving by seconds is the same state: no new warning, the answer follows the row.
  const from = lines.length;
  const until = in_(364 * HOUR - 7_000);
  await updateProviderConnection(monthly, { rateLimitedUntil: until } as never);
  const answer = (await lookupPinned(monthly)) as Record<string, unknown> | null;
  for (let i = 0; i < 4; i++) await lookupPinned(monthly);
  const warns = count(from, WARN, "AUTH", /rate limited/);
  check("a reset that moves by seconds writes no new warning", warns === 0, `${warns} warn`);
  check(
    "the answer carries the moved reset time",
    answer?.retryAfter === new Date(Date.parse(until)).toISOString(),
    String(answer?.retryAfter)
  );
}

// 3. A pinned account the gateway switched off: N lookups, one "No credentials" warning.
{
  const from = lines.length;
  const answers: unknown[] = [];
  for (let i = 0; i < N; i++) answers.push(await lookupPinned(dead));
  const warns = count(from, WARN, "AUTH", /^No credentials for kiro/);
  check(
    `${N} lookups of a switched-off pinned account log one "No credentials" warning`,
    warns === 1,
    `${warns} warn`
  );
  check(
    "each of those lookups still answers null",
    answers.every((x) => x === null),
    JSON.stringify(answers.slice(0, 3))
  );
}
{
  // A different state of the same account (its cooldown ended, it stays off) is said at once.
  const from = lines.length;
  await updateProviderConnection(monthly, {
    rateLimitedUntil: null,
    testStatus: "error",
    lastErrorType: "account_deactivated",
  } as never);
  const answer = await lookupPinned(monthly);
  const warns = count(from, WARN, "AUTH", /^No credentials for kiro/);
  check(
    "the same account moving from rate limited to no credentials warns at once",
    warns === 1 && answer === null,
    `${warns} warn, answer=${JSON.stringify(answer)}`
  );
}

// 4. Without a pin (the whole pool of a provider) the wording stays and the repeats go quiet.
{
  const pool = (await createProviderConnection({
    provider: "openai",
    authType: "apikey",
    name: "pool-a",
    apiKey: "fake-key",
    isActive: true,
  } as never)) as { id: string };
  await updateProviderConnection(pool.id, {
    isActive: false,
    testStatus: "unavailable",
    rateLimitedUntil: in_(2 * HOUR),
  } as never);
  const from = lines.length;
  const answers: unknown[] = [];
  for (let i = 0; i < N; i++)
    answers.push(await getProviderCredentials("openai", null, null, "gpt-5"));
  const warns = count(from, WARN, "AUTH", /^openai \| all 1 accounts rate limited \(reset after/);
  check(
    `an unpinned pool: ${N} lookups, one "all 1 accounts rate limited" warning`,
    warns === 1,
    `${warns} warn`
  );
  check(
    "the unpinned answer is still allRateLimited",
    answers.every((x) => (x as Record<string, unknown> | null)?.allRateLimited === true)
  );
}

// 5. Through /v1/messages: a round-robin combo with one step per account, as the live combos are
//    built. The healthy account answers every request; the others warn once each.
process.env.API_KEY_SECRET ||= "fake-check-secret-0000000000000000";
const CLIENT_KEY = ((await createApiKey("check client", "check-machine")) as { key: string }).key;
const enc = new TextEncoder();
function frame(eventType: string, payload: unknown): Uint8Array {
  const headerBytes: number[] = [];
  for (const [name, value] of [
    [":event-type", eventType],
    [":message-type", "event"],
    [":content-type", "application/json"],
  ]) {
    const n = enc.encode(name);
    const v = enc.encode(value);
    headerBytes.push(n.length, ...n, 7, v.length >> 8, v.length & 0xff, ...v);
  }
  const body = enc.encode(JSON.stringify(payload));
  const total = 12 + headerBytes.length + body.length + 4;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, total);
  view.setUint32(4, headerBytes.length);
  view.setUint32(8, crc32(out.slice(0, 8)));
  out.set(headerBytes, 12);
  out.set(body, 12 + headerBytes.length);
  view.setUint32(total - 4, crc32(out.slice(0, total - 4)));
  return out;
}
const upstream: string[] = [];
globalThis.fetch = (async (input: unknown, init: { headers?: HeadersInit } = {}) => {
  const url = String(input instanceof Request ? input.url : input);
  if (!/generateAssistantResponse/.test(url)) return new Response("{}", { status: 404 });
  const auth = new Headers(init.headers || {}).get("authorization") || "";
  upstream.push(auth.replace(/^Bearer fake-token-/, ""));
  const frames = [
    frame("assistantResponseEvent", { content: "ok" }),
    frame("contextUsageEvent", { contextUsagePercentage: 1 }),
  ];
  return new Response(
    new ReadableStream({
      start(c) {
        for (const f of frames) c.enqueue(f);
        c.close();
      },
    }),
    { status: 200, headers: { "content-type": "application/vnd.amazon.eventstream" } }
  );
}) as never;

const offByHand = await kiro("rr-off-by-hand", { isActive: false, testStatus: "active" });
const rrMonthly = await kiro("rr-quota-monthly", {
  isActive: false,
  testStatus: "unavailable",
  until: in_(364 * HOUR),
});
const rrDaily = await kiro("rr-quota-15h", {
  isActive: false,
  testStatus: "unavailable",
  until: in_(15 * HOUR),
});
const healthy = await kiro("rr-healthy", { isActive: true, testStatus: "active" });
const step = (id: string) => ({
  kind: "model",
  model: "kiro/claude-sonnet-5",
  providerId: "kiro",
  connectionId: id,
});
await createCombo({
  name: "rr-pinned",
  strategy: "round-robin",
  models: [step(offByHand), step(rrMonthly), step(rrDaily), step(healthy)],
});

async function send(i: number) {
  const res = await messagesPost(
    new Request("http://localhost/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "anthropic-version": "2023-06-01",
        authorization: `Bearer ${CLIENT_KEY}`,
        "user-agent": "claude-cli/2.1.333 (external, cli)",
      },
      body: JSON.stringify({
        model: "rr-pinned",
        max_tokens: 64,
        stream: false,
        messages: [{ role: "user", content: `request ${i}` }],
      }),
    }),
    {}
  );
  await res.text();
  return res.status;
}
{
  const R = 8;
  const from = lines.length;
  const statuses: number[] = [];
  for (let i = 1; i <= R; i++) statuses.push(await send(i));
  const others = upstream.filter((a) => a !== "rr-healthy");
  check(
    `all ${R} combo requests answered by the healthy account`,
    statuses.every((s) => s === 200) && upstream.length === R && others.length === 0,
    `statuses=${statuses.join(",")} upstream=${upstream.join(",")}`
  );
  const cooling = count(from, WARN, "AUTH", /rate limited \(reset after/);
  check(
    `two cooling accounts over ${R} requests: two warnings, not ${2 * R}`,
    cooling === 2,
    `${cooling} warn`
  );
  const missing = count(from, WARN, "AUTH", /^No credentials for kiro/);
  check(
    `the account switched off by hand over ${R} requests: at most one "No credentials" warning`,
    missing <= 1,
    `${missing} warn`
  );
  // The combo's availability check took the switched-off account's once-a-minute probe, the
  // dispatch then found it used and failed the step: a 404 fallback row, a "No active
  // credentials" warning and a provider cooldown per minute, nothing sent. Now the check
  // answers "not available" and leaves the probe alone.
  const failedRows = lines
    .slice(from)
    .filter((l) => l.level === WARN && /failed, trying next model/.test(String(l.msg ?? "")));
  const noActive = count(from, WARN, "AUTH", /^No active credentials for provider: kiro/);
  check(
    `the switched-off pinned step makes no fallback row over ${R} requests`,
    failedRows.length === 0,
    failedRows.map((l) => JSON.stringify(l.errorBody)).join("; ")
  );
  check(
    `no "No active credentials" warning over ${R} requests`,
    noActive === 0,
    `${noActive} warn`
  );
  const { lastExplicitProbeTime } = await import("../../src/sse/services/explicitInactiveProbe.ts");
  check(
    "the availability check leaves the switched-off account's recovery probe unused",
    lastExplicitProbeTime(offByHand) === null,
    String(lastExplicitProbeTime(offByHand))
  );
  obs(
    `AUTH warnings in this part: ${lines
      .slice(from)
      .filter((l) => l.level === WARN && l.tag === "AUTH")
      .map((l) => l.msg)
      .join(" | ")}`
  );
}

// 5. A sign-in account is named by its e-mail: the warning names it masked, never in full.
{
  const email = "pinned.owner@example.com";
  const named = await kiro(email, {
    isActive: false,
    testStatus: "unavailable",
    until: in_(15 * HOUR),
  });
  const from = lines.length;
  await lookupPinned(named);
  const said = lines
    .slice(from)
    .filter((l) => l.level === WARN && l.tag === "AUTH" && /rate limited/.test(String(l.msg)));
  check(
    "an account named by its e-mail is masked in the warning",
    said.length === 1 && !said.some((l) => String(l.msg).includes(email)),
    said.map((l) => String(l.msg)).join(" | ")
  );
}

check(
  "the capturing logger saw the app's lines",
  lines.some((l) => l.tag === "AUTH"),
  `${lines.length} lines`
);
print(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
