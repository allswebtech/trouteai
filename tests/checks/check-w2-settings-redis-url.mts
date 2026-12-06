// The quota store Redis URL holds the Redis password. GET /api/settings/quota-store never returns
// it (only redisUrlConfigured), but GET /api/settings and the PATCH /api/settings reply returned
// the whole stored quotaStore object, URL and password included. Both now give redisUrl as null,
// like the quota-store route; the stored value and the quota store that reads it are unchanged.
// In-process, no server, no network (the driver stays sqlite: no Redis is reached).
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-settings-redis-url.mts
process.env.JWT_SECRET ||= "fake-check-jwt-secret-" + "000000000000000000000000";
const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const settingsRoute = await import("../../src/app/api/settings/route.ts");
const quotaStoreRoute = await import("../../src/app/api/settings/quota-store/route.ts");
const { getSettings, updateSettings } = await import("../../src/lib/db/settings.ts");
const { signDashboardSession } = await import("../../src/server/auth/dashboardSession.ts");

const secretPart = "made-up-" + "redis-pass";
const redisUrl = `redis://shop:${secretPart}@redis.shop.example:6379`;
await updateSettings({ quotaStore: { driver: "sqlite", redisUrl } });

const cookie = `auth_token=${await signDashboardSession()}`;
const headers = { "content-type": "application/json", origin: "http://localhost", cookie };

// GET /api/settings
let res = await settingsRoute.GET(new Request("http://localhost/api/settings", { headers }));
let text = await res.text();
check("GET /api/settings answers 200", res.status === 200, `status ${res.status}`);
check("GET /api/settings does not carry the Redis password", !text.includes(secretPart));
let body = JSON.parse(text) as { quotaStore?: { driver?: string; redisUrl?: unknown } };
check("GET /api/settings still shows the quota store driver", body.quotaStore?.driver === "sqlite", JSON.stringify(body.quotaStore?.driver));
check("GET /api/settings gives redisUrl as null", body.quotaStore?.redisUrl === null, typeof body.quotaStore?.redisUrl);

// The PATCH reply
res = await settingsRoute.PATCH(
  new Request("http://localhost/api/settings", {
    method: "PATCH",
    headers,
    body: JSON.stringify({ theme: "dark" }),
  })
);
text = await res.text();
check("PATCH /api/settings answers 200", res.status === 200, `status ${res.status} ${text.slice(0, 100)}`);
check("the PATCH reply does not carry the Redis password", !text.includes(secretPart));
body = JSON.parse(text);
check("the PATCH reply gives redisUrl as null", body.quotaStore?.redisUrl === null, typeof body.quotaStore?.redisUrl);

// Nothing else changes: the stored value, and the quota-store route.
const stored = (await getSettings()) as { quotaStore?: { redisUrl?: string }; theme?: string };
check("the stored Redis URL is unchanged", stored.quotaStore?.redisUrl === redisUrl);
check("the PATCH was saved", stored.theme === "dark", String(stored.theme));
res = await quotaStoreRoute.GET(new Request("http://localhost/api/settings/quota-store", { headers }));
const qs = (await res.json()) as { redisUrlConfigured?: boolean; redisUrl?: unknown };
check("the quota-store route still says a URL is configured", qs.redisUrlConfigured === true && qs.redisUrl === null, JSON.stringify(qs));

// No quota store setting at all: the answer has none either.
await updateSettings({ quotaStore: null });
res = await settingsRoute.GET(new Request("http://localhost/api/settings", { headers }));
body = JSON.parse(await res.text());
check("without a quota store setting the answer has none", body.quotaStore == null, JSON.stringify(body.quotaStore ?? null));

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
