// Two management routes after the 1.2.0 port. The upstream-proxy setting offers only the modes
// TRouteAI has (native, CLIProxyAPI, fallback): the removed Dario backend is refused as a mode and
// its fallback-backend field is never stored or answered. The first-password setup (no password
// yet) is open only to this computer: no header, setup token or otherwise, opens it to another
// caller. In-process, a throwaway database, no network.
//   sh tests/checks/run.sh check-api-mgmt-pass3.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
import { randomUUID } from "node:crypto";

delete process.env.INITIAL_PASSWORD;
// The route trusts the pipeline's locality header only while the socket-stamp token exists, as in
// production (scripts/dev/peer-stamp.mjs sets it at start).
process.env.TROUTEAI_PEER_STAMP_TOKEN = randomUUID();

const proxyRoute = await import("../../src/app/api/upstream-proxy/[providerId]/route.ts");
const loginRoute = await import("../../src/app/api/settings/require-login/route.ts");
const { getSettings } = await import("../../src/lib/db/settings.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

let outbound = 0;
globalThis.fetch = (async () => {
  outbound++;
  throw new Error("no network in this check");
}) as typeof fetch;

const params = (providerId: string) => ({ params: Promise.resolve({ providerId }) });
const put = (providerId: string, body: unknown) =>
  proxyRoute.PUT(
    new Request(`http://localhost/api/upstream-proxy/${providerId}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    params(providerId)
  );
const json = async (res: Response) => JSON.parse(await res.text());

// ── upstream proxy ────────────────────────────────────────────────────────────────────────────
{
  const res = await proxyRoute.GET(new Request("http://localhost/x"), params("claude"));
  const body = await json(res);
  check(
    "no setting yet: native, off, no fallback-backend field",
    body.enabled === false && body.mode === "native" && !("fallbackBackend" in body),
    JSON.stringify(body)
  );
}
for (const mode of ["native", "cliproxyapi", "fallback"]) {
  const res = await put("claude", { mode });
  const body = await json(res);
  check(
    `mode ${mode}: saved`,
    res.status === 200 && body.mode === mode,
    `${res.status} ${body.mode}`
  );
}
for (const [label, body] of [
  ["mode dario", { mode: "dario" }],
  ["mode dario on a non-Claude provider", { mode: "dario" }],
  ["an unknown mode", { mode: "sidecar" }],
  ["mode as a number", { mode: 1 }],
  ["enabled as text", { mode: "native", enabled: "yes" }],
] as const) {
  const provider = label.includes("non-Claude") ? "openai" : "claude";
  const res = await put(provider, body);
  check(`${label}: 400`, res.status === 400, String(res.status));
}
{
  const res = await put("claude", { mode: "fallback", fallbackBackend: "dario" });
  const body = await json(res);
  check(
    "a fallback-backend field is ignored: fallback saved without it",
    res.status === 200 && body.mode === "fallback" && !("fallbackBackend" in body),
    `${res.status} ${JSON.stringify(body)}`
  );
  const again = await json(
    await proxyRoute.GET(new Request("http://localhost/x"), params("claude"))
  );
  check(
    "read back: fallback, no fallback-backend field",
    again.mode === "fallback" && !("fallbackBackend" in again)
  );
}
{
  const res = await proxyRoute.PUT(
    new Request("http://localhost/api/upstream-proxy/claude", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: "[]",
    }),
    params("claude")
  );
  check("a body that is not an object: 400", res.status === 400, String(res.status));
}

// ── first-password setup ──────────────────────────────────────────────────────────────────────
const login = (headers: Record<string, string>) =>
  loginRoute.POST(
    new Request("http://localhost/api/settings/require-login", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ password: "made-up-" + "first-password" }),
    })
  );
for (const [label, headers] of [
  ["no header", {}],
  ["a setup-token header", { "x-trouteai-bootstrap-token": "made-up-token" }],
  ["an empty setup-token header", { "x-trouteai-bootstrap-token": "" }],
] as const) {
  const res = await login(headers);
  const text = await res.text();
  const stored = (await getSettings()) as Record<string, unknown>;
  check(
    `another computer, ${label}: 403, no password set`,
    res.status === 403 && !stored.password,
    `${res.status} ${text.slice(0, 80)}`
  );
  check(`another computer, ${label}: the answer offers no setup token`, !/setup token/i.test(text));
}
{
  const res = await login({ "x-trouteai-peer-locality": "loopback" });
  const stored = (await getSettings()) as Record<string, unknown>;
  check(
    "this computer: the first password is set",
    res.status === 200 && typeof stored.password === "string" && stored.password.length > 0,
    String(res.status)
  );
}

check("no outbound call", outbound === 0, String(outbound));
if (failed) process.exit(1);
