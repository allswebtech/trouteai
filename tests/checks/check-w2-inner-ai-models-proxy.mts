// GET /api/providers/[id]/models for an Inner.ai account asks the Inner.ai models API. Like every
// other model list of the gateway, that request must go out through the proxy the owner set for
// the provider (a server without direct egress, or an owner who keeps the provider behind one
// address), with the model-list timeout. The list itself stays as it was. In-process, no network:
// fetch is replaced after the imports, private URLs are allowed so no DNS lookup runs, and the
// proxy is a listener of this check on a port the system picked (it only answers the reachability
// check; the replaced fetch never dials it).
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-inner-ai-models-proxy.mts
import net from "node:net";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

process.env.TROUTEAI_ALLOW_PRIVATE_PROVIDER_URLS = "true";
// Any loopback call of a background job goes to a port that was free a moment ago, never 20017.
{
  const probe = net.createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", () => done()));
  const { port } = probe.address() as { port: number };
  await new Promise<void>((done) => probe.close(() => done()));
  process.env.DASHBOARD_PORT = String(port);
  delete process.env.TROUTEAI_PORT;
}

const { GET } = await import("../../src/app/api/providers/[id]/models/route.ts");
const { createProviderConnection } = await import("../../src/lib/db/providers.ts");
const { setProxyForLevel } = await import("../../src/lib/db/settings.ts");
const { runWithAppliedProxyCapture } = await import("../../open-sse/utils/proxyFetch.ts");

// The stand-in proxy: accepts the reachability check's connection and closes it.
const proxyServer = net.createServer((socket) => socket.destroy());
await new Promise<void>((done) => proxyServer.listen(0, "127.0.0.1", () => done()));
const proxyPort = (proxyServer.address() as { port: number }).port;

type Seen = { url: string; token: string | null; email: string | null };
const seen: Seen[] = [];
globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
  const headers = new Headers(init?.headers);
  seen.push({
    url: String(url),
    token: headers.get("user-token"),
    email: headers.get("user-email"),
  });
  return new Response(
    JSON.stringify({
      ai_models: [
        {
          llm_model: "made-up-inner-text",
          name: "Made-up Inner text model",
          ai_model_categories: [{ unique_identifier: "text" }],
        },
        {
          llm_model: "made-up-inner-image",
          name: "Made-up Inner image model",
          ai_model_categories: [{ unique_identifier: "image" }],
        },
      ],
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}) as typeof fetch;

const TOKEN = "made-up-" + "inner-" + "token-0042";
const row = (await createProviderConnection({
  provider: "inner-ai",
  authType: "apikey",
  name: "shop-inner",
  apiKey: `${TOKEN} shop@example.invalid`,
  isActive: true,
})) as { id: string };

await setProxyForLevel("provider", "inner-ai", {
  type: "http",
  host: "127.0.0.1",
  port: proxyPort,
});

const sink: { proxy: unknown } = { proxy: null };
const res = await runWithAppliedProxyCapture(sink, () =>
  GET(new Request(`http://localhost/api/providers/${row.id}/models?refresh=true`), {
    params: { id: row.id },
  })
);
const text = await res.text();
let json: any = null;
try {
  json = JSON.parse(text);
} catch {
  /* checked below */
}
const ids: string[] = Array.isArray(json?.models) ? json.models.map((m: any) => String(m?.id)) : [];

function hostOf(u: string | undefined): string {
  try {
    return new URL(String(u)).hostname;
  } catch {
    return "";
  }
}
const ask = seen.find((s) => hostOf(s.url) === "platformapi.innerai.com");
check(
  "the Inner.ai models API is asked with the account token and e-mail",
  Boolean(ask) && ask!.token === TOKEN && ask!.email === "shop@example.invalid",
  seen.map((s) => s.url).join(", ")
);
const applied = sink.proxy as { host?: unknown; port?: unknown } | null;
check(
  "the request goes through the proxy set for the provider",
  Boolean(applied) && applied!.host === "127.0.0.1" && Number(applied!.port) === proxyPort,
  JSON.stringify(applied)
);
check(
  "the live text models come back, the image model is left out",
  res.status === 200 &&
    json?.source === "api" &&
    ids.includes("made-up-inner-text") &&
    !ids.includes("made-up-inner-image"),
  `status ${res.status} source ${json?.source} ${ids.slice(0, 4).join(",")}`
);

await new Promise<void>((done) => proxyServer.close(() => done()));
write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
