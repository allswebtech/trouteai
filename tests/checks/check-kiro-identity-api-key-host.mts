// Kiro API keys: their requests go to the regional Amazon Q host q.<region> (us-east-1 included,
// where the CodeWhisperer host answers 400 REQUEST_BODY_INVALID to API-key chat requests), only
// a Q profile region ever reaches the host name, and the import finds the key's region itself
// ("auto", the default of the dashboard form). Fake key only, offline (fetch is replaced).
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-kiro-identity-api-key-host.mts
import {
  kiroApiKeyRuntimeHost,
  kiroRuntimeHost,
  resolveKiroApiKeyRegion,
  resolveKiroRuntimeRegion,
} from "../../open-sse/services/kiroRegion.ts";
import { validateKiroApiKeyRuntimeProbe } from "../../src/lib/providers/validation/kiro.ts";
import { KIRO_API_KEY_AUTO_REGION, KiroService } from "../../src/lib/oauth/services/kiro.ts";
import { isKiroApiKeyImportClientError } from "../../src/app/api/oauth/kiro/api-key/helpers.ts";
// Loaded before fetch is replaced below: these modules wrap fetch for proxies when they load.
import { POST } from "../../src/app/api/oauth/kiro/api-key/route.ts";
import { updateSettings } from "../../src/lib/db/settings.ts";
import { getProviderConnections } from "../../src/lib/db/providers.ts";

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) pass++;
  else fail++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`);
}

const KEY = "ksk_fake-api-key-for-checks-0002";

// 1. Region and host.
check("us-east-1 stays", resolveKiroApiKeyRegion("us-east-1") === "us-east-1");
check(
  "eu-central-1 is trimmed and lower-cased",
  resolveKiroApiKeyRegion(" EU-Central-1 ") === "eu-central-1"
);
for (const bad of [
  "ap-south-1",
  "evil.example.com/",
  "us-east-1.evil.example.com",
  "us-east-1/../x",
  "__proto__",
  "",
  undefined,
  null,
  42,
  { toString: () => "eu-central-1" },
]) {
  check(
    `region ${JSON.stringify(String(bad))} falls back to us-east-1`,
    resolveKiroApiKeyRegion(bad) === "us-east-1"
  );
}
check(
  "API key host in us-east-1 is q.us-east-1",
  kiroApiKeyRuntimeHost("us-east-1") === "https://q.us-east-1.amazonaws.com"
);
check(
  "API key host in eu-central-1 is q.eu-central-1",
  kiroApiKeyRuntimeHost("eu-central-1") === "https://q.eu-central-1.amazonaws.com"
);
check(
  "a host trick never leaves amazonaws.com",
  kiroApiKeyRuntimeHost("x.evil.example.com#") === "https://q.us-east-1.amazonaws.com"
);
check(
  "sign-in tokens keep the CodeWhisperer host in us-east-1",
  kiroRuntimeHost("us-east-1") === "https://codewhisperer.us-east-1.amazonaws.com"
);

// The local test host (loopback only) wins for API keys too, a remote one is ignored.
process.env.TROUTEAI_KIRO_RUNTIME_URL = "http://127.0.0.1:65530/x";
check(
  "loopback test host is used",
  kiroApiKeyRuntimeHost("eu-central-1") === "http://127.0.0.1:65530"
);
process.env.TROUTEAI_KIRO_RUNTIME_URL = "https://evil.example.com";
check(
  "a remote test host is ignored",
  kiroApiKeyRuntimeHost("eu-central-1") === "https://q.eu-central-1.amazonaws.com"
);
delete process.env.TROUTEAI_KIRO_RUNTIME_URL;

// 2. The key test of a saved connection uses the same host as its chat requests.
const realFetch = globalThis.fetch;
const urls: string[] = [];
let answer: (url: string) => Response | Promise<Response> = () =>
  new Response("{}", { status: 200 });
globalThis.fetch = (async (input: unknown) => {
  const url = typeof input === "string" ? input : String((input as { url?: string })?.url || input);
  urls.push(url);
  return answer(url);
}) as typeof fetch;

try {
  urls.length = 0;
  const us = await validateKiroApiKeyRuntimeProbe({ apiKey: KEY, region: "us-east-1" });
  check(
    "key test in us-east-1 goes to q.us-east-1",
    urls[0] === "https://q.us-east-1.amazonaws.com/generateAssistantResponse" && us.valid === true,
    urls[0]
  );
  urls.length = 0;
  await validateKiroApiKeyRuntimeProbe({ apiKey: KEY, region: "eu-central-1" });
  check(
    "key test in eu-central-1 goes to q.eu-central-1",
    urls[0] === "https://q.eu-central-1.amazonaws.com/generateAssistantResponse",
    urls[0]
  );
  answer = () => new Response("{}", { status: 403 });
  const refused = await validateKiroApiKeyRuntimeProbe({ apiKey: KEY, region: "us-east-1" });
  check("key test: a refused key is invalid", refused.valid === false);

  // 3. Import: "auto" finds the region, a named region outside the two is refused.
  const service = new KiroService();
  check("the form's default is auto", KIRO_API_KEY_AUTO_REGION === "auto");

  urls.length = 0;
  answer = (url) => {
    if (url.includes("ListAvailableModels")) {
      return new Response("{}", { status: url.includes("eu-central-1") ? 200 : 403 });
    }
    // ListAvailableProfiles: API keys are often refused there; the import must still pass.
    return new Response(
      JSON.stringify({
        __type: "AccessDeniedException",
        message: "API key authentication is not supported for this operation",
      }),
      { status: 400 }
    );
  };
  const eu = await service.validateApiKey(KEY, "auto");
  check(
    "auto: an EU key is kept with eu-central-1",
    eu.region === "eu-central-1" && eu.authMethod === "api_key" && eu.profileArn === null,
    JSON.stringify({ region: eu.region, urls })
  );
  check(
    "auto: us-east-1 is tried first, then eu-central-1",
    urls[0]?.startsWith("https://q.us-east-1.amazonaws.com/ListAvailableModels") &&
      urls[1]?.startsWith("https://q.eu-central-1.amazonaws.com/ListAvailableModels")
  );

  answer = (url) =>
    url.includes("ListAvailableModels")
      ? new Response("{}", { status: 200 })
      : new Response(JSON.stringify({ profiles: [] }), { status: 200 });
  const auto = await service.validateApiKey(KEY, " AUTO ");
  check("auto in any case: a US key is kept with us-east-1", auto.region === "us-east-1");

  answer = () => new Response("{}", { status: 403 });
  let rejected = "";
  try {
    await service.validateApiKey(KEY, "auto");
  } catch (error) {
    rejected = String((error as Error).message);
  }
  check(
    "auto: a key no region accepts is reported as invalid (400 to the dashboard)",
    rejected.startsWith("Invalid Kiro API key") &&
      isKiroApiKeyImportClientError(new Error(rejected)),
    rejected
  );

  answer = () => {
    throw new TypeError("fetch failed");
  };
  let unreachable = "";
  try {
    await service.validateApiKey(KEY, "auto");
  } catch (error) {
    unreachable = String((error as Error).message);
  }
  check(
    "auto: Kiro unreachable is not called an invalid key",
    unreachable.includes("Kiro unavailable") && !unreachable.startsWith("Invalid"),
    unreachable
  );

  urls.length = 0;
  let wrongRegion = "";
  try {
    await service.validateApiKey(KEY, "ap-south-1");
  } catch (error) {
    wrongRegion = String((error as Error).message);
  }
  check(
    "a named region outside the Q regions is refused before any request",
    wrongRegion.startsWith("Invalid region") &&
      urls.length === 0 &&
      isKiroApiKeyImportClientError(new Error(wrongRegion)),
    wrongRegion
  );

  let hostTrick = "";
  try {
    await service.validateApiKey(KEY, "evil.example.com#");
  } catch (error) {
    hostTrick = String((error as Error).message);
  }
  check(
    "a host trick as region is refused",
    hostTrick.startsWith("Invalid region") && urls.length === 0
  );

  answer = (url) =>
    url.includes("ListAvailableModels")
      ? new Response("{}", { status: 200 })
      : new Response(
          JSON.stringify({
            profiles: [{ arn: "arn:aws:codewhisperer:eu-central-1:000000000000:profile/FAKE" }],
          }),
          { status: 200 }
        );
  urls.length = 0;
  const named = await service.validateApiKey(KEY, " EU-CENTRAL-1 ");
  const namedModelCalls = urls.filter((u) => u.includes("ListAvailableModels"));
  check(
    "a named Q region is checked on its own model list only (no region search)",
    named.region === "eu-central-1" &&
      named.profileArn === "arn:aws:codewhisperer:eu-central-1:000000000000:profile/FAKE" &&
      namedModelCalls.length === 1 &&
      namedModelCalls[0].startsWith("https://q.eu-central-1.amazonaws.com/ListAvailableModels"),
    JSON.stringify({ region: named.region, urls })
  );

  // An EU key imported as us-east-1 (a form without the field, an old API client): refused,
  // not saved in a region where every chat would fail.
  urls.length = 0;
  answer = (url) => {
    if (url.includes("ListAvailableModels")) {
      return new Response("{}", { status: url.includes("eu-central-1") ? 200 : 403 });
    }
    return new Response(JSON.stringify({ profiles: [] }), { status: 200 });
  };
  let namedRefused = "";
  try {
    await service.validateApiKey(KEY, "us-east-1");
  } catch (error) {
    namedRefused = String((error as Error).message);
  }
  check(
    "a named region whose model list refuses the key is refused (400 to the dashboard)",
    namedRefused.startsWith("Invalid Kiro API key") &&
      isKiroApiKeyImportClientError(new Error(namedRefused)) &&
      urls.length === 1 &&
      urls[0].startsWith("https://q.us-east-1.amazonaws.com/ListAvailableModels"),
    `${namedRefused} ${JSON.stringify(urls)}`
  );

  answer = (url) =>
    url.includes("ListAvailableModels") ? new Response("{}", { status: 502 }) : new Response("{}");
  let namedDown = "";
  try {
    await service.validateApiKey(KEY, "eu-central-1");
  } catch (error) {
    namedDown = String((error as Error).message);
  }
  check(
    "a named region that is down is not called an invalid key",
    namedDown.includes("Kiro unavailable") && !namedDown.startsWith("Invalid"),
    namedDown
  );

  // After the model list took the key, any profile-list failure is only a missing profile ARN.
  answer = (url) =>
    url.includes("ListAvailableModels")
      ? new Response("{}", { status: 200 })
      : new Response("internal error", { status: 500 });
  const noProfile = await service.validateApiKey(KEY, "us-east-1");
  check(
    "a named region: a failing profile list leaves the ARN empty, the key is kept",
    noProfile.region === "us-east-1" && noProfile.profileArn === null
  );

  // The key test of a saved connection asks the region its chat requests go to: the profile
  // ARN's region first, else a stored Q region, else us-east-1 (an old free-text region such as
  // us-west-2 is not refused, it is the region chat uses).
  const keyTestRegion = (psd: { region?: unknown; profileArn?: unknown }) =>
    resolveKiroApiKeyRegion(resolveKiroRuntimeRegion(psd));
  answer = (url) =>
    url.includes("ListAvailableModels")
      ? new Response("{}", { status: 200 })
      : new Response(JSON.stringify({ profiles: [] }), { status: 200 });
  for (const [psd, want] of [
    [{ region: "us-west-2" }, "us-east-1"],
    [{ region: " EU-CENTRAL-1 " }, "eu-central-1"],
    [
      {
        region: "us-east-1",
        profileArn: "arn:aws:codewhisperer:eu-central-1:000000000000:profile/FAKE",
      },
      "eu-central-1",
    ],
    [{}, "us-east-1"],
  ] as const) {
    urls.length = 0;
    const tested = await service.validateApiKey(KEY, keyTestRegion(psd));
    check(
      `key test of ${JSON.stringify(psd)} asks q.${want}`,
      tested.region === want &&
        urls[0]?.startsWith(`https://q.${want}.amazonaws.com/ListAvailableModels`),
      JSON.stringify(urls)
    );
  }

  // 4. The dashboard route: a form without a region looks for the key's region.
  await updateSettings({ requireLogin: false });
  urls.length = 0;
  answer = (url) => {
    if (url.includes("ListAvailableModels")) {
      return new Response("{}", { status: url.includes("eu-central-1") ? 200 : 403 });
    }
    return new Response(JSON.stringify({ profiles: [] }), { status: 200 });
  };
  const res = await POST(
    new Request("http://127.0.0.1/api/oauth/kiro/api-key", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ apiKey: KEY, region: "" }),
    })
  );
  const body = (await res.json()) as { success?: boolean; connection?: { id?: string } };
  const saved = (await getProviderConnections({ provider: "kiro" })) as Array<{
    id: string;
    providerSpecificData?: { region?: string; authMethod?: string };
  }>;
  const row = saved.find((c) => c.id === body.connection?.id);
  check(
    "route: an empty region searches and saves eu-central-1",
    res.status === 200 &&
      body.success === true &&
      row?.providerSpecificData?.region === "eu-central-1" &&
      row?.providerSpecificData?.authMethod === "api_key",
    `${res.status} ${JSON.stringify(row?.providerSpecificData)}`
  );
  check(
    "route: the search went through both regions",
    urls.filter((u) => u.includes("ListAvailableModels")).length === 2
  );

  const bad = await POST(
    new Request("http://127.0.0.1/api/oauth/kiro/api-key", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ apiKey: KEY, region: "ap-south-1" }),
    })
  );
  check("route: a region outside the Q regions is a 400", bad.status === 400, String(bad.status));
} finally {
  globalThis.fetch = realFetch;
}

console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
