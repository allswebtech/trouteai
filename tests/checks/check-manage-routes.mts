// The routes the managing program (Hoprig) uses must stay: each one (method and path, as data)
// matches a route file under src/app with that exported method. Then, in-process on a throwaway
// data folder (no server, no network), the answer FIELDS that program keeps for accounts, keys,
// combos, limits and the free-tier figure are there.
//
//   npx tsx --tsconfig tsconfig.json tests/checks/check-manage-routes.mts
import fs from "node:fs";
import path from "node:path";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

const USED: Array<[string, string]> = [
  ["GET", "/api/providers"],
  ["POST", "/api/providers"],
  ["PATCH", "/api/providers"],
  ["DELETE", "/api/providers/{id}"],
  ["POST", "/api/providers/{id}/test"],
  ["GET", "/api/providers/catalog"],
  ["GET", "/api/usage/provider-limits"],
  ["GET", "/api/usage/{id}"],
  ["GET", "/api/combos"],
  ["POST", "/api/combos"],
  ["PUT", "/api/combos/{id}"],
  ["DELETE", "/api/combos/{id}"],
  ["GET", "/api/combos/builder/options"],
  ["GET", "/api/free-tier/summary"],
  ["GET", "/api/keys"],
  ["POST", "/api/keys"],
  ["DELETE", "/api/keys/{id}"],
  ["GET", "/api/settings/require-login"],
  ["POST", "/api/auth/link"],
  ["GET", "/api/oauth/{provider}/device-code"],
  ["POST", "/api/oauth/{provider}/poll"],
  ["GET", "/api/oauth/{provider}/authorize"],
  ["POST", "/api/oauth/{provider}/exchange"],
  ["GET", "/healthz"],
  ["GET", "/v1/models"],
];

// A route file for the path: a folder per segment (a [param] folder when no folder is named so).
function findRoute(root: string, segments: string[]): string | null {
  if (segments.length === 0) {
    const file = path.join(root, "route.ts");
    return fs.existsSync(file) ? file : null;
  }
  const [head, ...rest] = segments;
  if (!fs.existsSync(root)) return null;
  const dirs = fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  const exact = dirs.find((entry) => entry.name === head);
  if (exact) {
    const found = findRoute(path.join(root, exact.name), rest);
    if (found) return found;
  }
  {
    for (const dir of dirs.filter((entry) => /^\[[^\]]+\]$/.test(entry.name))) {
      const found = findRoute(path.join(root, dir.name), rest);
      if (found) return found;
    }
  }
  return null;
}

const apiRoot = path.resolve("src/app");
for (const [method, route] of USED) {
  const segments = route.split("/").filter(Boolean);
  // /v1/* is rewritten to /api/v1/* in next.config.mjs
  const mapped = segments[0] === "v1" ? ["api", ...segments] : segments;
  const file = findRoute(apiRoot, mapped);
  let ok = false;
  if (file) {
    const source = fs.readFileSync(file, "utf8");
    ok = new RegExp(`export\\s+(?:async\\s+function|const|\\{[^}]*\\b)\\s*${method}\\b`).test(source) ||
      new RegExp(`export\\s*\\{[^}]*\\b${method}\\b`).test(source) ||
      new RegExp(`export\\s+(?:async\\s+)?function\\s+${method}\\b`).test(source);
  }
  check(`${method} ${route}`, ok, file ? "" : "no route file");
}

// ---- the answer fields, in-process ------------------------------------------------------------
{
  for (const k of ["log", "info", "warn", "debug"] as const) console[k] = () => {};
  globalThis.fetch = (async () => new Response("{}", { status: 404 })) as never;
  process.env.API_KEY_SECRET ||= "fake-check-secret-0000000000000000";
  process.env.JWT_SECRET ||= "fake-check-jwt-secret-000000000000000000000000";
  // signed in to the dashboard, as the managing program is through its session or token
  const { signDashboardSession } = await import("../../src/server/auth/dashboardSession.ts");
  const cookie = `auth_token=${await signDashboardSession()}`;
  const base = "http://localhost";
  const req = (method: string, url: string, body?: unknown) =>
    new Request(base + url, {
      method,
      headers: { "content-type": "application/json", origin: base, cookie },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const json = async (res: Response) => {
    const text = await res.text();
    try {
      return { status: res.status, body: JSON.parse(text) };
    } catch {
      return { status: res.status, body: text as unknown };
    }
  };
  const has = (o: unknown, keys: string[]) =>
    !!o && typeof o === "object" && keys.every((k) => k in (o as Record<string, unknown>));
  const params = (p: Record<string, string>) => ({ params: Promise.resolve(p) });

  const providers = await import("../../src/app/api/providers/route.ts");
  const created = await json(
    await providers.POST(req("POST", "/api/providers", { provider: "openai", apiKey: "sk-fake-manage-0000", name: "fields" }))
  );
  const connId = (created.body as any)?.connection?.id ?? (created.body as any)?.id;
  check("POST /api/providers answers {connection:{id}} or {id}", typeof connId === "string", JSON.stringify(created).slice(0, 200));
  // the state an account carries after a failure, as the managing program reads it
  const { updateProviderConnection } = await import("../../src/lib/db/providers.ts");
  if (typeof connId === "string") {
    await updateProviderConnection(connId, {
      lastTested: new Date().toISOString(),
      lastError: "fake failure",
      errorCode: 429,
      rateLimitedUntil: new Date(Date.now() + 60_000).toISOString(),
      testStatus: "unavailable",
    });
  }
  const listed = await json(await providers.GET(req("GET", "/api/providers")));
  const conn = ((listed.body as any)?.connections ?? []).find((c: any) => c?.id === connId);
  check(
    "GET /api/providers answers connections with the fields kept (id, provider, a name, isActive, testStatus, authType)",
    has(conn, ["id", "provider", "isActive", "authType"]) && ("displayName" in conn || "name" in conn || "email" in conn) && "testStatus" in conn,
    JSON.stringify(conn ?? listed.body).slice(0, 240)
  );
  check(
    "GET /api/providers carries an account's state as lastTested, lastError, errorCode, rateLimitedUntil",
    has(conn, ["lastTested", "lastError", "errorCode", "rateLimitedUntil"]),
    JSON.stringify(Object.keys(conn ?? {}))
  );

  const keys = await import("../../src/app/api/keys/route.ts");
  const newKey = await json(await keys.POST(req("POST", "/api/keys", { name: "manage-fields", scopes: ["manage"] })));
  check(
    "POST /api/keys {name, scopes:[manage]} answers 201 {id, key}",
    newKey.status === 201 && has(newKey.body, ["id", "key"]),
    `${newKey.status} ${JSON.stringify(Object.keys((newKey.body as object) ?? {}))}`
  );
  const keyList = await json(await keys.GET(req("GET", "/api/keys")));
  const firstKey = ((keyList.body as any)?.keys ?? [])[0];
  check("GET /api/keys answers {keys:[{id, name, scopes, createdAt}]}", has(firstKey, ["id", "name", "scopes", "createdAt"]), JSON.stringify(firstKey ?? keyList.body).slice(0, 200));

  const combos = await import("../../src/app/api/combos/route.ts");
  const combo = await json(
    await combos.POST(req("POST", "/api/combos", { name: "fields-combo", models: ["openai/gpt-5.5"], strategy: "priority" }))
  );
  const comboId = (combo.body as any)?.combo?.id ?? (combo.body as any)?.id;
  check("POST /api/combos answers {combo:{id}} or {id}", typeof comboId === "string", JSON.stringify(combo).slice(0, 200));
  const comboById = await import("../../src/app/api/combos/[id]/route.ts");
  const put = await comboById.PUT(
    req("PUT", `/api/combos/${comboId}`, { models: ["openai/gpt-5.5", "openai/gpt-5.4"], strategy: "priority" }),
    params({ id: String(comboId) })
  );
  check("PUT /api/combos/{id} {models, strategy} is taken", put.status >= 200 && put.status < 300, String(put.status));
  const comboList = await json(await combos.GET(req("GET", "/api/combos")));
  const listedCombo = ((comboList.body as any)?.combos ?? []).find((c: any) => c?.id === comboId);
  check(
    "GET /api/combos answers {combos:[{id, name, strategy, models}]} and shows the PUT",
    has(listedCombo, ["id", "name", "strategy", "models"]) && Array.isArray(listedCombo.models) && listedCombo.models.length === 2,
    JSON.stringify(listedCombo ?? comboList.body).slice(0, 240)
  );

  const options = await import("../../src/app/api/combos/builder/options/route.ts");
  const opts = await json(await options.GET(req("GET", "/api/combos/builder/options")));
  const openaiOpt = ((opts.body as any)?.providers ?? []).find((p: any) => p?.providerId === "openai");
  check(
    "GET /api/combos/builder/options answers providers [{providerId, displayName, activeConnectionCount, models:[{id, qualifiedModel, name}]}]",
    has(openaiOpt, ["providerId", "displayName", "activeConnectionCount", "models"]) && has(openaiOpt.models?.[0], ["id", "qualifiedModel", "name"]),
    JSON.stringify(openaiOpt ?? opts.body).slice(0, 240)
  );

  // the Free combo offer: the one figure with its day, and the rows whose free tier may use prompts
  const freeSummary = await import("../../src/app/api/free-tier/summary/route.ts");
  const fs1 = await json(await freeSummary.GET(req("GET", "/api/free-tier/summary")));
  const fsBody = fs1.body as any;
  const trainRows = (Array.isArray(fsBody?.perModel) ? fsBody.perModel : []).filter((r: any) => r?.trainsOnPrompts === true);
  check(
    "GET /api/free-tier/summary answers {headline, headlineAsOf, perModel:[{provider, modelId, displayName, trainsOnPrompts}]}",
    fs1.status === 200 &&
      typeof fsBody?.headline === "string" &&
      /^\d{4}-\d{2}-\d{2}$/.test(String(fsBody?.headlineAsOf)) &&
      fsBody.headline.includes(fsBody.headlineAsOf) &&
      trainRows.length > 0 &&
      trainRows.every((r: any) => has(r, ["provider", "modelId", "displayName"])),
    JSON.stringify({ status: fs1.status, asOf: fsBody?.headlineAsOf, trains: trainRows.length }).slice(0, 200)
  );

  const limits = await import("../../src/app/api/usage/provider-limits/route.ts");
  const lim = await json(await limits.GET(req("GET", "/api/usage/provider-limits")));
  check("GET /api/usage/provider-limits answers {caches:{...}}", has(lim.body, ["caches"]) && typeof (lim.body as any).caches === "object", JSON.stringify(lim.body).slice(0, 200));

  const requireLogin = await import("../../src/app/api/settings/require-login/route.ts");
  const rl = await json(await requireLogin.GET(req("GET", "/api/settings/require-login")));
  check("GET /api/settings/require-login answers {requireLogin, hasPassword, oidcEnabled}", has(rl.body, ["requireLogin", "hasPassword", "oidcEnabled"]), JSON.stringify(rl.body).slice(0, 200));
}

process.exit(failed ? 1 : 0);
