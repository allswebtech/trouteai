// The provider answers of the management API leave out the GitHub Copilot API token and the
// OAuth client secret a sign-in stored in providerSpecificData, as they leave out the access and
// refresh tokens: GET /api/providers and GET /api/providers/{id} sent both in full. The stored
// values stay, and an edit that sends only other fields keeps them.
// In-process on a throwaway data folder; no server, no network. Made-up values only.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-provider-secrets.mts
const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug"] as const) console[k] = () => {};
globalThis.fetch = (async () => new Response("{}", { status: 404 })) as never;
process.env.API_KEY_SECRET ||= "fake-check-secret-0000000000000000";
process.env.JWT_SECRET ||= "fake-check-jwt-secret-000000000000000000000000";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const COPILOT = "fake-copilot-" + "token-0000";
const SECRET = "fake-client-" + "secret-0000";

const { createProviderConnection, getProviderConnections } =
  await import("../../src/lib/db/providers.ts");
const { signDashboardSession } = await import("../../src/server/auth/dashboardSession.ts");
const cookie = `auth_token=${await signDashboardSession()}`;
const base = "http://localhost";
const req = (method: string, url: string, body?: unknown) =>
  new Request(base + url, {
    method,
    headers: { "content-type": "application/json", origin: base, cookie },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const params = (p: Record<string, string>) => ({ params: Promise.resolve(p) });

const github = await createProviderConnection({
  provider: "github",
  authType: "oauth",
  name: "alpha",
  accessToken: "fake-github-" + "access-0000",
  refreshToken: "fake-github-" + "refresh-0000",
  providerSpecificData: { copilotToken: COPILOT, githubLogin: "alpha" },
  isActive: true,
});
const kiro = await createProviderConnection({
  provider: "kiro",
  authType: "oauth",
  name: "shop",
  accessToken: "fake-kiro-" + "access-0000",
  refreshToken: "fake-kiro-" + "refresh-0000",
  providerSpecificData: { clientId: "fake-client-id", clientSecret: SECRET, region: "us-east-1" },
  isActive: true,
});

const providers = await import("../../src/app/api/providers/route.ts");
const one = await import("../../src/app/api/providers/[id]/route.ts");

const listed = (await (await providers.GET(req("GET", "/api/providers"))).json()) as {
  connections?: Array<Record<string, any>>;
};
const listedGithub = listed.connections?.find((c) => c.id === github.id);
const listedKiro = listed.connections?.find((c) => c.id === kiro.id);
const listText = JSON.stringify(listed);
check("GET /api/providers lists both connections", Boolean(listedGithub && listedKiro));
check(
  "GET /api/providers leaves out the Copilot token and the client secret",
  !listText.includes(COPILOT) && !listText.includes(SECRET)
);
check(
  "GET /api/providers keeps the plain fields (githubLogin, clientId, region)",
  listedGithub?.providerSpecificData?.githubLogin === "alpha" &&
    listedKiro?.providerSpecificData?.clientId === "fake-client-id" &&
    listedKiro?.providerSpecificData?.region === "us-east-1"
);

for (const [label, id, value] of [
  ["github", github.id, COPILOT],
  ["kiro", kiro.id, SECRET],
] as const) {
  const res = await one.GET(req("GET", `/api/providers/${id}`), params({ id }));
  const text = await res.text();
  check(`GET /api/providers/{id} (${label}) answers 200`, res.status === 200, String(res.status));
  check(`GET /api/providers/{id} (${label}) leaves the secret out`, !text.includes(value));
}

// An edit that sends other fields only (as the dashboard does) keeps the stored values.
const put = await one.PUT(
  req("PUT", `/api/providers/${github.id}`, { providerSpecificData: { tag: "alpha" } }),
  params({ id: github.id })
);
const putText = await put.text();
check(
  "PUT /api/providers/{id} with other fields answers 200",
  put.status === 200,
  String(put.status)
);
check("PUT /api/providers/{id} answer leaves the Copilot token out", !putText.includes(COPILOT));
const stored = (await getProviderConnections({ provider: "github" })) as Array<Record<string, any>>;
const storedKiro = (await getProviderConnections({ provider: "kiro" })) as Array<
  Record<string, any>
>;
check(
  "the stored Copilot token and client secret stay after the edit",
  stored[0]?.providerSpecificData?.copilotToken === COPILOT &&
    stored[0]?.providerSpecificData?.tag === "alpha" &&
    storedKiro[0]?.providerSpecificData?.clientSecret === SECRET
);

write(failed ? `${failed} failed` : "all passed");
