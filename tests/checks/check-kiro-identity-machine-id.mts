// Kiro machine id: one account sends one machine id on every Kiro call. A long-lived API key
// seeds from the key itself, so the import (which knows only the key) and the later chat, model
// and quota calls (which also know the stored profile) send the same id. OAuth accounts keep
// their client-id / profile seed. Fake values only, offline (fetch is replaced).
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-kiro-identity-machine-id.mts
import { KiroExecutor } from "../../open-sse/executors/kiro.ts";
import { getKiroMachineId } from "../../open-sse/config/kiroIdentity.ts";
import { fetchKiroAvailableModels } from "../../open-sse/services/kiroModels.ts";
import { getKiroUsage } from "../../open-sse/services/usage/kiro.ts";
import { validateKiroApiKeyRuntimeProbe } from "../../src/lib/providers/validation/kiro.ts";
import { KiroService } from "../../src/lib/oauth/services/kiro.ts";

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) pass++;
  else fail++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`);
}

const ID_RE = /KiroIDE-[0-9.]+-([0-9a-f]{64})\b/;
function idOf(headers: Record<string, string> | Headers | undefined): string {
  if (!headers) return "";
  const ua =
    headers instanceof Headers
      ? headers.get("user-agent") || ""
      : headers["User-Agent"] || headers["user-agent"] || "";
  return ID_RE.exec(ua)?.[1] || "";
}

const KEY = "ksk_fake-api-key-for-checks-0001";
const PROFILE = "arn:aws:codewhisperer:us-east-1:000000000000:profile/FAKEPROFILE";
const apiKeyPsd = { authMethod: "api_key", region: "us-east-1", profileArn: PROFILE };

// 1. The helper itself.
const atImport = getKiroMachineId(undefined, KEY);
const atChat = getKiroMachineId(apiKeyPsd, KEY);
check("API key: import id equals chat id with a stored profile", atImport === atChat);
check(
  "API key: surrounding spaces do not change the id",
  getKiroMachineId(apiKeyPsd, `  ${KEY}\n`) === atChat
);
check(
  "API key: two keys on one shared profile get two ids",
  getKiroMachineId(apiKeyPsd, `${KEY}-other`) !== atChat
);
check(
  "API key: the profile seed is used when no key is passed",
  getKiroMachineId(apiKeyPsd, undefined) === getKiroMachineId({ profileArn: PROFILE }) &&
    getKiroMachineId(apiKeyPsd, "   ") === getKiroMachineId({ profileArn: PROFILE })
);
check(
  "API key: a non-string key is ignored",
  getKiroMachineId(apiKeyPsd, 12345 as unknown) === getKiroMachineId({ profileArn: PROFILE })
);
const oauthPsd = { authMethod: "builder-id", clientId: "fake-client", profileArn: PROFILE };
check(
  "OAuth: the client id stays the seed, not the hourly access token",
  getKiroMachineId(oauthPsd, "token-1") === getKiroMachineId(oauthPsd, "token-2") &&
    getKiroMachineId(oauthPsd, "token-1") === getKiroMachineId({ clientId: "fake-client" })
);
check(
  "OAuth without client id or profile: token fallback still works",
  getKiroMachineId({ authMethod: "social" }, "tok") === getKiroMachineId(undefined, "tok") &&
    getKiroMachineId({}, undefined) === getKiroMachineId(undefined, undefined)
);
check("id has Kiro IDE's shape (64 hex)", /^[0-9a-f]{64}$/.test(atChat));

// 2. Every call an API-key connection makes carries that one id.
const executor = new KiroExecutor();
const chatHeaders = executor.buildHeaders(
  { apiKey: KEY, accessToken: KEY, providerSpecificData: apiKeyPsd } as never,
  true
) as Record<string, string>;
check("chat request sends the key's id", idOf(chatHeaders) === atImport, idOf(chatHeaders));

const realFetch = globalThis.fetch;
const seen: Array<{ url: string; id: string }> = [];
const recordingFetch = (async (input: unknown, init?: RequestInit) => {
  const url = typeof input === "string" ? input : String((input as { url?: string })?.url || input);
  seen.push({ url, id: idOf(init?.headers as Record<string, string>) });
  return new Response(JSON.stringify({ models: [] }), { status: 200 });
}) as typeof fetch;

await fetchKiroAvailableModels({
  accessToken: KEY,
  providerSpecificData: apiKeyPsd,
  fetchImpl: recordingFetch,
} as never);
const modelCall = seen.find((s) => s.url.includes("ListAvailableModels"));
check("model list sends the key's id", modelCall?.id === atImport, modelCall?.id || "no call");

seen.length = 0;
globalThis.fetch = recordingFetch;
try {
  await getKiroUsage(KEY, apiKeyPsd);
  check(
    "quota calls send the key's id",
    seen.length > 0 && seen.every((s) => s.id === atImport),
    seen.map((s) => s.id.slice(0, 8)).join(",")
  );

  seen.length = 0;
  await validateKiroApiKeyRuntimeProbe({ apiKey: KEY, region: "us-east-1", profileArn: PROFILE });
  check("key test sends the key's id", seen[0]?.id === atImport, seen[0]?.id || "no call");

  seen.length = 0;
  await new KiroService().probeApiKeyModels(KEY, "us-east-1");
  check("import probe sends the key's id", seen[0]?.id === atImport, seen[0]?.id || "no call");
} finally {
  globalThis.fetch = realFetch;
}

// 3. Cost: one more property read and one comparison per call (sha256 as before).
const N = 50_000;
const t0 = performance.now();
for (let i = 0; i < N; i++) getKiroMachineId(apiKeyPsd, KEY);
const perCallUs = ((performance.now() - t0) * 1000) / N;
console.log(`info getKiroMachineId: ${perCallUs.toFixed(2)} us per call (${N} calls)`);
check(
  "machine id stays cheap (under 50 us per call)",
  perCallUs < 50,
  `${perCallUs.toFixed(2)} us`
);

console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
