// Kiro API keys and their region.
// 1. POST /api/oauth/kiro/api-key without a region (or with an empty one) finds the key's region
//    itself ("auto", as the dashboard form sends), instead of assuming us-east-1; a region other
//    than auto, us-east-1 or eu-central-1 is a 400 before any request to AWS.
// 2. The key test of a saved connection asks the region its chat requests use: the profile's
//    region, else a stored Q region, else us-east-1. An older connection that holds another AWS
//    region (us-west-2) is tested in us-east-1 and stays valid.
// Fake key only, offline (fetch is replaced). Run from the repository root:
//   sh tests/checks/run.sh check-handoff-src-kiro-api-key-region.mts
import { kiroApiKeyImportSchema } from "../../src/shared/validation/schemas/auth.ts";
import { validateKiroProvider } from "../../src/lib/providers/validation/specialtyInline.ts";
// Loaded before fetch is replaced below: these modules wrap fetch for proxies when they load.
import { POST } from "../../src/app/api/oauth/kiro/api-key/route.ts";
import { updateSettings } from "../../src/lib/db/settings.ts";
import { getProviderConnections } from "../../src/lib/db/providers.ts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const KEY = "ksk_fake-api-key-for-checks-0003";

// ── 1a. The schema ──────────────────────────────────────────────────────────────────────
const region = (body: Record<string, unknown>) => {
  const r = kiroApiKeyImportSchema.safeParse({ apiKey: KEY, ...body });
  return r.success ? r.data.region : "refused";
};
check("no region means auto", region({}) === "auto");
check("an empty region means auto", region({ region: "" }) === "auto");
check("a blank region means auto", region({ region: "   " }) === "auto");
check("auto stays auto", region({ region: "auto" }) === "auto");
check("AUTO is read as auto", region({ region: " AUTO " }) === "auto");
check("us-east-1 stays", region({ region: "us-east-1" }) === "us-east-1");
check(
  "eu-central-1 is trimmed and lower-cased",
  region({ region: " EU-Central-1 " }) === "eu-central-1"
);
for (const bad of ["us-west-2", "ap-south-1", "evil.example.com", "__proto__", "us-east-1 x"]) {
  check(`region ${JSON.stringify(bad)} is refused`, region({ region: bad }) === "refused");
}
for (const bad of [42, null, true, ["us-east-1"], { region: "us-east-1" }]) {
  check(
    `region ${JSON.stringify(bad)} (not a string) is refused`,
    region({ region: bad }) === "refused"
  );
}

// ── Fake AWS ────────────────────────────────────────────────────────────────────────────
const urls: string[] = [];
let modelsOk = (url: string) => url.includes("eu-central-1");
globalThis.fetch = (async (input: unknown) => {
  const url = typeof input === "string" ? input : String((input as { url?: string })?.url || input);
  urls.push(url);
  if (url.includes("ListAvailableModels")) {
    return new Response("{}", { status: modelsOk(url) ? 200 : 403 });
  }
  // The profile lookup (a POST to the host root): API keys are often refused there.
  if (new URL(url).pathname === "/") {
    return new Response(JSON.stringify({ __type: "AccessDeniedException" }), { status: 400 });
  }
  return new Response("{}", { status: 200 });
}) as typeof fetch;

// ── 1b. The import route ────────────────────────────────────────────────────────────────
await updateSettings({ requireLogin: false });
const post = (body: unknown) =>
  POST(
    new Request("http://localhost/api/oauth/kiro/api-key", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  );

urls.length = 0;
const imported = await post({ apiKey: KEY });
const importedBody = (await imported.json()) as Record<string, unknown>;
const modelCalls = urls.filter((u) => u.includes("ListAvailableModels"));
check(
  "an import without a region tries us-east-1, then eu-central-1",
  modelCalls.length === 2 &&
    modelCalls[0].startsWith("https://q.us-east-1.amazonaws.com/") &&
    modelCalls[1].startsWith("https://q.eu-central-1.amazonaws.com/"),
  modelCalls.join(" ")
);
check("…and the EU key is saved", imported.status === 200, JSON.stringify(importedBody));
const saved = (await getProviderConnections({ provider: "kiro" })) as Array<{
  providerSpecificData?: { region?: string };
}>;
check(
  "…with region eu-central-1",
  saved.length === 1 && saved[0].providerSpecificData?.region === "eu-central-1",
  JSON.stringify(saved.map((c) => c.providerSpecificData?.region))
);

urls.length = 0;
const refused = await post({ apiKey: KEY, region: "us-west-2" });
check(
  "a region outside the Q regions is a 400 before any request",
  refused.status === 400 && urls.length === 0,
  `status ${refused.status}, ${urls.length} requests`
);

// ── 2. The key test of a saved connection ───────────────────────────────────────────────
modelsOk = () => true;
const EU_ARN = "arn:aws:codewhisperer:eu-central-1:000000000000:profile/FAKEPROFILE";
const cases: Array<[string, Record<string, unknown> | undefined, string]> = [
  ["an old us-west-2 region", { region: "us-west-2", authMethod: "api_key" }, "us-east-1"],
  ["no region at all", { authMethod: "api_key" }, "us-east-1"],
  ["no provider data", undefined, "us-east-1"],
  ["a stored eu-central-1", { region: "eu-central-1", authMethod: "api_key" }, "eu-central-1"],
  [
    "an eu-central-1 profile with an older us-west-2 region",
    { region: "us-west-2", profileArn: EU_ARN, authMethod: "api_key" },
    "eu-central-1",
  ],
  ["a host trick in the region", { region: "x.evil.example.com#" }, "us-east-1"],
];
for (const [name, providerSpecificData, expected] of cases) {
  urls.length = 0;
  const result = (await validateKiroProvider({ apiKey: KEY, providerSpecificData })) as {
    valid: boolean;
    error?: unknown;
  };
  // The profile lookup afterwards is best-effort discovery on its own host; the key test is the
  // model list and the chat probe.
  const tested = urls.filter((u) => /\/(ListAvailableModels|generateAssistantResponse)\b/.test(u));
  const hosts = [...new Set(tested.map((u) => new URL(u).host))];
  check(
    `key test with ${name}: asks ${expected} only and is valid`,
    result.valid === true &&
      hosts.length > 0 &&
      hosts.every((h) => h === `q.${expected}.amazonaws.com`),
    `${JSON.stringify(result)} ${hosts.join(",")}`
  );
}
modelsOk = () => false;
const bad = (await validateKiroProvider({
  apiKey: KEY,
  providerSpecificData: { region: "us-west-2" },
})) as { valid: boolean };
check("key test: a key the model list refuses is still invalid", bad.valid === false);

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
