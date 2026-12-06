// Poe Web (poe-web, a poe.com session cookie) had the alias "poe", which is the id of the
// separate Poe API-key provider. The account lookup searches a provider's id and its alias, so a
// Poe Web request also picked Poe API-key accounts and sent their key to poe.com as the session
// cookie. An alias now never names another provider.
// Connections are made in this check's own DATA_DIR with made-up values; no request is sent.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-poe-alias.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const write = (line: string) => process.stdout.write(`${line}\n`);

const { AI_PROVIDERS, ALIAS_TO_ID, getProviderAlias, resolveProviderId } =
  await import("../../src/shared/constants/providers.ts");
const { buildAliasMaps } = await import("../../src/app/api/v1/models/catalogProviderMaps.ts");
const { parseModel } = await import("../../open-sse/services/model.ts");
const { createProviderConnection } = await import("../../src/lib/db/providers.ts");
const { getProviderCredentials, getProviderSearchPool } =
  await import("../../src/sse/services/auth.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const providers = Object.values(AI_PROVIDERS) as Array<{ id: string; alias?: string }>;
const ids = new Set(providers.map((p) => p.id));
const clashes = providers
  .filter((p) => p.alias && p.alias !== p.id && ids.has(p.alias))
  .map((p) => `${p.id} -> ${p.alias}`);
check("no provider alias is the id of another provider", clashes.length === 0, clashes.join(", "));

const pool = await getProviderSearchPool("poe-web");
check(
  "a Poe Web request searches no Poe API-key accounts",
  !pool.includes("poe"),
  JSON.stringify(pool)
);

const apiKeyValue = "made-up-" + "poe-api-key";
await createProviderConnection({
  provider: "poe",
  authType: "apikey",
  name: "shop",
  apiKey: apiKeyValue,
  priority: 1,
  globalPriority: null,
  defaultModel: null,
  providerSpecificData: {},
  isActive: true,
  testStatus: "unknown",
});
const webOnlyApiKey = (await getProviderCredentials("poe-web")) as Record<string, unknown> | null;
check(
  "with only a Poe API-key account, a Poe Web request gets no account",
  webOnlyApiKey?.apiKey !== apiKeyValue,
  `apiKey ${webOnlyApiKey?.apiKey === apiKeyValue ? "of the Poe API-key account" : "none"}`
);

const cookieValue = "p-b=" + "made-up-" + "cookie-value";
await createProviderConnection({
  provider: "poe-web",
  authType: "cookie",
  name: "alpha",
  apiKey: cookieValue,
  priority: 1,
  globalPriority: null,
  defaultModel: null,
  providerSpecificData: { cookie: cookieValue },
  isActive: true,
  testStatus: "unknown",
});
const web = (await getProviderCredentials("poe-web")) as Record<string, unknown> | null;
check("a Poe Web request still gets its own account", web?.apiKey === cookieValue);
const api = (await getProviderCredentials("poe")) as Record<string, unknown> | null;
check("a Poe API-key request still gets its own account", api?.apiKey === apiKeyValue);
check("the prefix poe still names the Poe API-key provider", resolveProviderId("poe") === "poe");
check("the Poe API-key provider keeps its alias poe", getProviderAlias("poe") === "poe");

// The router sends a "poe/" model to the Poe API-key provider; the model list and the playground
// must give the prefix the same meaning, and Poe Web models a prefix that reaches Poe Web.
check(
  "the router sends poe/ models to the Poe API-key provider",
  parseModel("poe/x").provider === "poe"
);
const { aliasToProviderId, providerIdToAlias } = buildAliasMaps();
check(
  "the model list reads the prefix poe as the Poe API-key provider, as the router does",
  aliasToProviderId.poe === "poe",
  String(aliasToProviderId.poe)
);
check(
  "the model list names Poe Web models with a prefix the router sends to Poe Web",
  parseModel(`${providerIdToAlias["poe-web"]}/x`).provider === "poe-web",
  `prefix ${providerIdToAlias["poe-web"]}, routed to ${parseModel(`${providerIdToAlias["poe-web"]}/x`).provider}`
);
check(
  "the playground reads the prefix poe as the Poe API-key provider",
  ALIAS_TO_ID.poe === "poe",
  String(ALIAS_TO_ID.poe)
);

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
