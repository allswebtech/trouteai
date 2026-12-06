// GET /api/providers/client feeds the dashboard's account lists (Runtime, Playground API tab,
// quota overview, quota share, the Home quota widget). None of them reads a credential, and
// GET /api/providers shows the same rows with the key masked and the tokens left out. This
// route must not hand out the stored API keys and OAuth tokens either, while every field the
// pages read stays in the answer. In-process, no network.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-providers-client-secrets.mts
const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { GET } = await import("../../src/app/api/providers/client/route.ts");
const { createProviderConnection } = await import("../../src/lib/db/providers.ts");

const KEY = "made-up-" + "client-" + "api-key-0042";
const ACCESS = "made-up-" + "client-" + "access-0042";
const REFRESH = "made-up-" + "client-" + "refresh-0042";
const ID_TOKEN = "made-up-" + "client-" + "idtoken-0042";

const keyed = (await createProviderConnection({
  provider: "openai",
  authType: "apikey",
  name: "shop-key",
  apiKey: KEY,
  isActive: true,
  providerSpecificData: { tag: "shop", plan: "pro" },
})) as { id: string };
const oauth = (await createProviderConnection({
  provider: "kiro",
  authType: "oauth",
  name: "alpha",
  email: "alpha@example.invalid",
  accessToken: ACCESS,
  refreshToken: REFRESH,
  idToken: ID_TOKEN,
  expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  isActive: true,
})) as { id: string };

const res = await GET();
const text = await res.text();
let body: { connections?: Array<Record<string, any>> } = {};
try {
  body = JSON.parse(text);
} catch {
  /* checked below */
}
const rows = Array.isArray(body.connections) ? body.connections : [];
const byId = new Map(rows.map((row) => [row.id, row]));

check(
  "the route answers 200 with both accounts",
  res.status === 200 && rows.length === 2,
  `status ${res.status}, ${rows.length} rows`
);
check("the stored API key is not in the answer", !text.includes(KEY), text.slice(0, 160));
check("the OAuth access token is not in the answer", !text.includes(ACCESS));
check("the OAuth refresh token is not in the answer", !text.includes(REFRESH));
check("the OAuth ID token is not in the answer", !text.includes(ID_TOKEN));

const a = byId.get(keyed.id) || {};
const b = byId.get(oauth.id) || {};
check(
  "the fields the pages read are still there",
  a.provider === "openai" &&
    a.name === "shop-key" &&
    a.authType === "apikey" &&
    a.isActive === true &&
    b.provider === "kiro" &&
    b.email === "alpha@example.invalid" &&
    b.authType === "oauth" &&
    typeof b.expiresAt === "string",
  JSON.stringify({
    a: [a.provider, a.name, a.authType, a.isActive],
    b: [b.provider, b.email, b.authType],
  })
);
check(
  "the plan and tag the quota overview reads are still there",
  a.providerSpecificData?.tag === "shop" && a.providerSpecificData?.plan === "pro",
  JSON.stringify(a.providerSpecificData ?? null)
);

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
