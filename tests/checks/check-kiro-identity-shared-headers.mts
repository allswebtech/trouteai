// Kiro identity headers built from a connection's credentials (open-sse/shared/kiroIdentity.ts,
// used by buildProviderHeaders for provider "kiro"): the same User-Agent and machine id as the
// Kiro executor sends for the same connection, for every login kind, and nothing for other
// providers. Fake values only, offline.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-kiro-identity-shared-headers.mts
import { buildKiroIdentityHeaders } from "../../open-sse/shared/kiroIdentity.ts";
import { KiroExecutor } from "../../open-sse/executors/kiro.ts";
import { buildProviderHeaders } from "../../open-sse/services/provider.ts";
import { KIRO_IDE_VERSION } from "../../open-sse/config/kiroIdentity.ts";

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) pass++;
  else fail++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`);
}

const ID_RE = /KiroIDE-([0-9.]+)-([0-9a-f]{64})$/;
const lower = (h: Record<string, string>) =>
  Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]));

const KEY = "ksk_fake-api-key-for-checks-0002";
const PROFILE = "arn:aws:codewhisperer:us-east-1:000000000000:profile/FAKEPROFILE";
const cases: Array<[string, Record<string, unknown>]> = [
  ["Builder ID", { accessToken: "aoa-fake-1", providerSpecificData: { authMethod: "builder-id", clientId: "client-a" } }],
  ["IAM Identity Center", { accessToken: "aoa-fake-2", providerSpecificData: { authMethod: "idc", clientId: "client-b", profileArn: PROFILE } }],
  ["social login", { accessToken: "aoa-fake-3", providerSpecificData: { authMethod: "social", profileArn: PROFILE } }],
  ["API key in apiKey", { apiKey: KEY, providerSpecificData: { authMethod: "api_key", profileArn: PROFILE } }],
  ["API key stored as accessToken", { accessToken: KEY, providerSpecificData: { authMethod: "api_key", profileArn: PROFILE } }],
  ["token only, no data", { accessToken: "aoa-fake-4" }],
  ["nothing at all", {}],
];

const executor = new KiroExecutor();
for (const [label, creds] of cases) {
  const shared = lower(buildKiroIdentityHeaders(creds as never, "streaming"));
  const chat = lower(executor.buildHeaders(creds as never, true) as Record<string, string>);
  check(`${label}: User-Agent equals the executor's`, shared["user-agent"] === chat["user-agent"], shared["user-agent"]);
  check(`${label}: X-Amz-User-Agent equals the executor's`, shared["x-amz-user-agent"] === chat["x-amz-user-agent"]);
  const m = ID_RE.exec(shared["user-agent"] || "");
  check(`${label}: current Kiro IDE version and a 64-hex machine id`, m?.[1] === KIRO_IDE_VERSION && !!m?.[2]);
  check(`${label}: no token or key in the headers`, !JSON.stringify(shared).includes(String(creds.accessToken ?? creds.apiKey ?? "\u0000")));
}

// An API key seeds from the key: the same id whether it sits in apiKey or in accessToken.
const inApiKey = buildKiroIdentityHeaders(cases[3][1] as never)["User-Agent"];
const inAccess = buildKiroIdentityHeaders(cases[4][1] as never)["User-Agent"];
check("API key: one machine id wherever the key is stored", inApiKey === inAccess);
// Two OAuth accounts never share an id.
check(
  "two accounts get two machine ids",
  buildKiroIdentityHeaders(cases[0][1] as never)["User-Agent"] !==
    buildKiroIdentityHeaders(cases[1][1] as never)["User-Agent"]
);
// The runtime client (model list, quota) names its own API.
const runtime = buildKiroIdentityHeaders(cases[0][1] as never, "runtime")["User-Agent"];
check("runtime client: codewhispererruntime API", /api\/codewhispererruntime#/.test(runtime), runtime);
check(
  "streaming client: codewhispererstreaming API",
  /api\/codewhispererstreaming#/.test(buildKiroIdentityHeaders(cases[0][1] as never, "streaming")["User-Agent"])
);

// buildProviderHeaders: Kiro gets the identity, another provider does not.
const kiroHeaders = lower(buildProviderHeaders("kiro", cases[1][1], true) as Record<string, string>);
check(
  "buildProviderHeaders(kiro) carries the Kiro identity",
  kiroHeaders["user-agent"] === lower(executor.buildHeaders(cases[1][1] as never, true) as Record<string, string>)["user-agent"],
  kiroHeaders["user-agent"]
);
const other = lower(buildProviderHeaders("openai", { apiKey: "sk-fake" }, true) as Record<string, string>);
check("buildProviderHeaders(openai) has no Kiro identity", !/KiroIDE-/.test(JSON.stringify(other)));

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
