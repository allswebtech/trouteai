// The Playground page reads, renames and deletes a saved preset through /api/playground/presets/[id]
// with the dashboard sign-in cookie only (hooks/usePresets.ts sends no API key). The list route
// /api/playground/presets accepts that session in place of a key; the single-preset route must
// accept it too, under the default REQUIRE_API_KEY=true. A caller without a session or a key, and
// a caller with a wrong key, stay refused. In-process (the route handlers), no server, no network.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-preset-session.mts
import { randomUUID } from "node:crypto";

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

const list = await import("../../src/app/api/playground/presets/route.ts");
const one = await import("../../src/app/api/playground/presets/[id]/route.ts");
const { createPlaygroundPreset, getPlaygroundPreset } =
  await import("../../src/lib/db/playgroundPresets.ts");
const { signDashboardSession } = await import("../../src/server/auth/dashboardSession.ts");
const { updateSettings } = await import("../../src/lib/db/settings.ts");
const { hashManagementPassword } = await import("../../src/lib/auth/managementPassword.ts");
const { isRequireApiKeyEnabled } = await import("../../src/shared/utils/featureFlags.ts");

await updateSettings({
  password: await hashManagementPassword("made-up-" + "preset-password"),
  setupComplete: true,
  requireLogin: true,
});
const session = await signDashboardSession();

const base = "http://localhost:20340";
type Opts = { cookie?: boolean; key?: string };
function req(path: string, method: string, opts: Opts, body?: unknown) {
  const h: Record<string, string> = { host: "localhost:20340" };
  if (body !== undefined) h["content-type"] = "application/json";
  if (opts.cookie) h.cookie = `auth_token=${session}`;
  if (opts.key) h.authorization = `Bearer ${opts.key}`;
  return new Request(base + path, {
    method,
    headers: h,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

check("REQUIRE_API_KEY is on by default", isRequireApiKeyEnabled() === true);

const preset = createPlaygroundPreset({
  name: "shop preset",
  endpoint: "chat",
  model: "openai/gpt-made-up-mini",
  system: null,
  params: { temperature: 0.2 },
});
const path = `/api/playground/presets/${preset.id}`;

let res = await list.GET(req("/api/playground/presets", "GET", { cookie: true }));
check("the list route accepts the dashboard session", res.status === 200, `status ${res.status}`);

res = await one.GET(req(path, "GET", { cookie: true }), ctx(preset.id));
check(
  "a preset can be read with the dashboard session",
  res.status === 200,
  `status ${res.status}`
);

res = await one.PUT(req(path, "PUT", { cookie: true }, { name: "shop preset 2" }), ctx(preset.id));
const renamed = getPlaygroundPreset(preset.id);
check(
  "a preset can be renamed with the dashboard session",
  res.status === 200 && renamed?.name === "shop preset 2",
  `status ${res.status}, name ${renamed?.name}`
);

res = await one.GET(req(path, "GET", {}), ctx(preset.id));
check("a read without a session or key is refused", res.status === 401, `status ${res.status}`);

res = await one.PUT(req(path, "PUT", {}, { name: "taken over" }), ctx(preset.id));
check(
  "a rename without a session or key is refused and changes nothing",
  res.status === 401 && getPlaygroundPreset(preset.id)?.name === "shop preset 2",
  `status ${res.status}`
);

res = await one.DELETE(req(path, "DELETE", { key: "sk-" + "made-up-wrong-key" }), ctx(preset.id));
check(
  "a delete with a wrong API key is refused",
  res.status === 401 && getPlaygroundPreset(preset.id) !== null,
  `status ${res.status}`
);

res = await one.DELETE(req(path, "DELETE", { cookie: true }), ctx(preset.id));
check(
  "a preset can be deleted with the dashboard session",
  res.status === 204 && getPlaygroundPreset(preset.id) === null,
  `status ${res.status}`
);

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
