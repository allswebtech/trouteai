// A web-session connection made by the bulk import (POST /api/providers/bulk-web-session) sends
// its cookie to the provider. The import stored a cookie-kind credential only in
// providerSpecificData and left apiKey empty, but the cookie executors (Poe, ChatGPT Web, Claude
// Web and the others) read the cookie from apiKey, as the one-by-one add form stores it: every
// request of an imported connection went out without its cookie (Poe sent "p-b=").
// The connection is built the way the import route builds it, in this check's own DATA_DIR, and
// read back through the normal credential lookup. Fetch is replaced: no request leaves the process.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-bulk-cookie-key.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const write = (line: string) => process.stdout.write(`${line}\n`);

const {
  WEB_SESSION_CREDENTIAL_REQUIREMENTS,
  getWebSessionCredentialRequirement,
  resolveWebSessionImportApiKey,
} = await import("../../src/shared/providers/webSessionCredentials.ts");
const { createProviderConnection } = await import("../../src/lib/db/providers.ts");
const { getProviderCredentials } = await import("../../src/sse/services/auth.ts");
const { PoeWebExecutor } = await import("../../open-sse/executors/poe-web.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

// The same steps as buildProviderSpecificData and the create call of the import route.
async function importLikeTheRoute(provider: string, name: string, credential: string) {
  const requirement = getWebSessionCredentialRequirement(provider);
  if (!requirement || requirement.kind === "none") throw new Error(`no requirement: ${provider}`);
  const data: Record<string, unknown> = {};
  if (requirement.kind === "cookie") {
    data.cookie = credential;
    for (const key of requirement.storageKeys) if (key !== "cookie") data[key] = credential;
  } else {
    for (const key of requirement.storageKeys) data[key] = credential;
  }
  await createProviderConnection({
    provider,
    authType: "cookie",
    name,
    apiKey: resolveWebSessionImportApiKey(requirement, credential),
    priority: 1,
    globalPriority: null,
    defaultModel: null,
    providerSpecificData: data,
    isActive: true,
    testStatus: "unknown",
  });
}

const cookieValue = "made-up-" + "cookie-value";
await importLikeTheRoute("poe-web", "shop", `p-b=${cookieValue}`);
const creds = (await getProviderCredentials("poe-web")) as Record<string, unknown> | null;
check(
  "an imported Poe connection carries its cookie in apiKey",
  creds?.apiKey === `p-b=${cookieValue}`,
  JSON.stringify(creds?.apiKey ?? null)
);

const sentCookies: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
  sentCookies.push(String(new Headers(init?.headers).get("cookie")));
  return new Response(JSON.stringify({ data: { chatWithBot: { text: "hello" } } }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}) as typeof fetch;
try {
  await new PoeWebExecutor().execute({
    model: "poe-default",
    body: { model: "poe-default", messages: [{ role: "user", content: "hi" }] },
    stream: false,
    credentials: creds,
    signal: undefined,
  } as never);
} finally {
  globalThis.fetch = realFetch;
}
check(
  "the Poe request of that connection sends the cookie",
  sentCookies[0] === `p-b=${cookieValue}`,
  JSON.stringify(sentCookies)
);

const ids = Object.keys(WEB_SESSION_CREDENTIAL_REQUIREMENTS);
const wrong = ids.filter((id) => {
  const requirement = getWebSessionCredentialRequirement(id);
  return resolveWebSessionImportApiKey(requirement, `  ${cookieValue}  `) !== cookieValue;
});
check(
  `every one of ${ids.length} web-session providers stores the trimmed credential as apiKey`,
  wrong.length === 0,
  wrong.join(", ")
);
check(
  "no requirement or an empty credential still stores no apiKey",
  resolveWebSessionImportApiKey(null, cookieValue) === null &&
    resolveWebSessionImportApiKey(getWebSessionCredentialRequirement("poe-web"), "   ") === null
);

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
