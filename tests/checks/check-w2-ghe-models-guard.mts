// GET /api/providers/[id]/models for a GitHub Enterprise Copilot account asks <copilotApiUrl>/models
// with the account's GitHub token as bearer (the stored Copilot token only when the account has
// none). copilotApiUrl is not typed by the owner: it comes from the answer
// of the GHE token endpoint (endpoints.api). Like every other model list of the gateway, this request
// must refuse a cloud-metadata or link-local address, while a public host and an enterprise host on
// the LAN keep working. In-process, no network: fetch is replaced after the imports and every
// address is a literal IP, so no DNS lookup runs.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-ghe-models-guard.mts
const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

delete process.env.TROUTEAI_ALLOW_PRIVATE_PROVIDER_URLS;
delete process.env.TROUTEAI_ALLOW_LOCAL_PROVIDER_URLS;
delete process.env.OUTBOUND_SSRF_GUARD_ENABLED;

const { GET } = await import("../../src/app/api/providers/[id]/models/route.ts");
const { createProviderConnection } = await import("../../src/lib/db/providers.ts");

const TOKEN = "made-up-" + "copilot-" + "token-0042";
type Seen = { url: string; auth: string | null };
const seen: Seen[] = [];
globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
  seen.push({ url: String(url), auth: new Headers(init?.headers).get("authorization") });
  return new Response(
    JSON.stringify({ data: [{ id: "gpt-made-up-ghe", name: "Made-up GHE model" }] }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}) as typeof fetch;

const accessTokenOf = (name: string) => "made-up-" + "ghe-access-" + name;
const make = async (name: string, copilotApiUrl: string) => {
  const row = (await createProviderConnection({
    provider: "ghe-copilot",
    authType: "oauth",
    name,
    email: `${name}@example.invalid`,
    accessToken: accessTokenOf(name),
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    isActive: true,
    providerSpecificData: {
      gheUrl: "https://203.0.113.10",
      copilotApiUrl,
      copilotToken: TOKEN,
      copilotTokenExpiresAt: Math.floor(Date.now() / 1000) + 86_400,
    },
  })) as { id: string };
  return row.id;
};

const ask = async (id: string) => {
  const res = await GET(new Request(`http://localhost/api/providers/${id}/models?refresh=true`), {
    params: { id },
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* checked below */
  }
  return { status: res.status, json, text };
};

const ids = (json: any): string[] =>
  Array.isArray(json?.models) ? json.models.map((m: any) => String(m?.id)) : [];

// A metadata address named by the token endpoint's answer.
let id = await make("shop-meta", "http://169.254.169.254/latest");
let r = await ask(id);
const toMeta = seen.filter((s) => s.url.includes("169.254.169.254"));
check(
  "the Copilot token is not sent to a cloud-metadata address",
  toMeta.length === 0,
  toMeta.map((s) => `${s.url} auth=${s.auth ? "yes" : "no"}`).join(", ")
);
check(
  "the model list still answers (local catalog) instead of failing",
  r.status === 200,
  `status ${r.status} ${r.text.slice(0, 120)}`
);

seen.length = 0;
id = await make("shop-mapped", "http://[::ffff:a9fe:a9fe]");
r = await ask(id);
check(
  "an IPv4-mapped metadata address is refused too",
  !seen.some((s) => s.url.includes("a9fe")),
  seen.map((s) => s.url).join(", ")
);

// A public host keeps working, with the account's token.
seen.length = 0;
id = await make("shop-public", "https://203.0.113.7/");
r = await ask(id);
check(
  "a public Copilot API host is asked with the account's token",
  seen.some(
    (s) =>
      s.url === "https://203.0.113.7/models" && s.auth === `Bearer ${accessTokenOf("shop-public")}`
  ),
  seen
    .map(
      (s) =>
        `${s.url} ${s.auth === `Bearer ${TOKEN}` ? "copilot-token" : s.auth ? "other" : "none"}`
    )
    .join(", ")
);
check(
  "its live model list comes back",
  r.status === 200 && r.json?.source === "api" && ids(r.json).includes("gpt-made-up-ghe"),
  `status ${r.status} source ${r.json?.source} ${ids(r.json).slice(0, 3).join(",")}`
);

// An enterprise host on the LAN keeps working (the local-first default).
seen.length = 0;
id = await make("shop-lan", "http://10.20.30.40:8443");
r = await ask(id);
check(
  "a Copilot API host on the LAN is still asked",
  seen.some((s) => s.url === "http://10.20.30.40:8443/models"),
  seen.map((s) => s.url).join(", ")
);
check(
  "its live model list comes back",
  r.status === 200 && ids(r.json).includes("gpt-made-up-ghe"),
  `status ${r.status} source ${r.json?.source}`
);

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
