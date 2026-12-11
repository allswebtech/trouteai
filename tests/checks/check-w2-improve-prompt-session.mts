// The Playground's "Improve prompt" button posts to /api/playground/improve-prompt with the
// dashboard sign-in cookie only (hooks/useImprovePrompt.ts sends no API key). The route asks the
// gateway's own /v1/chat/completions for the improved text. Under the default REQUIRE_API_KEY=true
// the route must accept the dashboard session, as /api/playground/presets does. Its own /v1 call
// then carries the per-process self-loop key (which /v1 accepts), never the session cookie, and
// only to an address on this computer or the private network (or https). A caller with an API key
// keeps its old request; a caller without a session or a key, or with a wrong key, stays refused.
// In-process (the route handler), fetch replaced after the imports, no network.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-improve-prompt-session.mts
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
  // The route's own /v1 call is built from API_PORT (default 20017): the same free port.
  process.env.API_PORT = String(port);
  delete process.env.TROUTEAI_PORT;
  delete process.env.TROUTEAI_BASE_URL;
}

const { POST } = await import("../../src/app/api/playground/improve-prompt/route.ts");
const { signDashboardSession } = await import("../../src/server/auth/dashboardSession.ts");
const { updateSettings } = await import("../../src/lib/db/settings.ts");
const { hashManagementPassword } = await import("../../src/lib/auth/managementPassword.ts");
const { createApiKey } = await import("../../src/lib/db/apiKeys.ts");
const { isRequireApiKeyEnabled } = await import("../../src/shared/utils/featureFlags.ts");
const { resolveSelfLoopBearer } =
  await import("../../src/shared/middleware/chatAdmissionIdentity.ts");

// The stand-in goes in before the settings write, so the readiness probe it starts is caught
// here too; it is kept apart from the route's own call.
type Seen = { url: string; headers: Headers };
let seen: Seen[] = [];
const probes: string[] = [];
globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
  if (String(url).includes("__readiness_probe__")) {
    probes.push(String(url));
    return new Response("{}", { status: 404 });
  }
  seen.push({ url: String(url), headers: new Headers(init?.headers) });
  return new Response(
    JSON.stringify({
      choices: [{ message: { content: "Answer in two short sentences." } }],
      usage: { prompt_tokens: 12, completion_tokens: 6 },
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}) as typeof fetch;

await updateSettings({
  password: await hashManagementPassword("made-up-" + "improve-password"),
  setupComplete: true,
  requireLogin: true,
});
const session = await signDashboardSession();
const clientKey = (await createApiKey("shop client", "shop-machine", [])) as { key: string };

type Opts = { cookie?: boolean; key?: string };
const ask = async (opts: Opts) => {
  seen = [];
  const h: Record<string, string> = {
    host: "localhost:20340",
    "content-type": "application/json",
  };
  if (opts.cookie) h.cookie = `auth_token=${session}`;
  if (opts.key) h.authorization = `Bearer ${opts.key}`;
  const res = await POST(
    new Request("http://localhost:20340/api/playground/improve-prompt", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ prompt: "answer short", model: "openai/gpt-made-up-mini" }),
    })
  );
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* checked below */
  }
  return { status: res.status, json, text };
};

check("REQUIRE_API_KEY is on by default", isRequireApiKeyEnabled() === true);

let r = await ask({ cookie: true });
check(
  "the dashboard session gets an improved prompt",
  r.status === 200 && r.json?.improvedPrompt === "Answer in two short sentences.",
  `status ${r.status} ${r.text.slice(0, 120)}`
);
const own = seen[0];
check(
  "the call to the gateway's own /v1 carries the self-loop key, not the session",
  Boolean(own) &&
    own.url.endsWith("/v1/chat/completions") &&
    own.headers.get("authorization") === `Bearer ${resolveSelfLoopBearer()}` &&
    !own.headers.has("cookie"),
  own ? own.url : "no call"
);

process.env.TROUTEAI_BASE_URL = "http://203.0.113.7:20340";
r = await ask({ cookie: true });
check(
  "a plain-http base URL off the private network never gets the self-loop key",
  seen.length === 1 &&
    seen[0].headers.get("authorization") !== `Bearer ${resolveSelfLoopBearer()}` &&
    !seen[0].headers.has("cookie"),
  `${seen.length} calls`
);
delete process.env.TROUTEAI_BASE_URL;

r = await ask({});
check(
  "a caller without a session or key is refused before any call",
  r.status === 401 && seen.length === 0,
  `status ${r.status}, ${seen.length} calls`
);

r = await ask({ key: "sk-" + "made-up-wrong-key" });
check(
  "a caller with a wrong API key is refused",
  r.status === 401 && seen.length === 0,
  `status ${r.status}`
);

r = await ask({ key: clientKey.key });
check(
  "a caller with an API key keeps its request: the key goes on, no cookie",
  r.status === 200 &&
    seen[0]?.headers.get("authorization") === `Bearer ${clientKey.key}` &&
    !seen[0]?.headers.has("cookie"),
  `status ${r.status}`
);

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
