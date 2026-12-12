// /v1/messages/count_tokens and the caller's key (no network, temporary DATA_DIR, a fake Anthropic
// upstream in-process):
// - a key that may not use the model gets the marked estimate (x-trouteai-count-reason:
//   not-permitted) and its content never goes upstream
// - a key limited to one account counts through that account only; a key whose accounts serve
//   none of the provider gets the error a chat would get, with no upstream call
// - a provider number the content cannot have (0 for a non-empty request, or far above the
//   request's size) is not passed on: the client gets the marked estimate
//   (implausible-provider-count); a plausible number is passed on as it is
// - malformed and empty bodies are answered 400 and never reach the provider
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-count-tokens-scope.mts
process.env.API_KEY_SECRET ||= "fake-check-secret-0000000000000000";
const { POST } = await import("../../src/app/api/v1/messages/count_tokens/route.ts");
const { createApiKey, updateApiKeyPermissions } = await import("../../src/lib/db/apiKeys.ts");
const { createProviderConnection } = await import("../../src/lib/db/providers.ts");

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

let upstreamCount: unknown = 9;
const calls: { key: string | null }[] = [];
const stray: string[] = [];
globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  if (!url.includes("/count_tokens")) {
    stray.push(url);
    throw new Error("no network in this check");
  }
  calls.push({ key: new Headers(init?.headers).get("x-api-key") });
  return new Response(JSON.stringify({ input_tokens: upstreamCount }), {
    headers: { "Content-Type": "application/json" },
  });
}) as typeof fetch;

type Answer = {
  status: number;
  json: Record<string, any>;
  count: string | null;
  reason: string | null;
};
const count = async (body: unknown, key?: string, raw = false): Promise<Answer> => {
  const res = await POST(
    new Request("http://localhost/v1/messages/count_tokens", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(key ? { authorization: `Bearer ${key}` } : {}),
      },
      body: raw ? (body as string) : JSON.stringify(body),
    })
  );
  return {
    status: res.status,
    json: await res.json().catch(() => ({})),
    count: res.headers.get("x-trouteai-count"),
    reason: res.headers.get("x-trouteai-count-reason"),
  };
};
const sayOk = {
  model: "anthropic/claude-sonnet-5",
  messages: [{ role: "user", content: "Say OK" }],
};

const a = (await createProviderConnection({
  provider: "anthropic",
  authType: "apikey",
  name: "scope-a",
  apiKey: "sk-ant-api03-fake-scope-a",
  isActive: true,
  testStatus: "active",
})) as { id: string };
const b = (await createProviderConnection({
  provider: "anthropic",
  authType: "apikey",
  name: "scope-b",
  apiKey: "sk-ant-api03-fake-scope-b",
  isActive: true,
  testStatus: "active",
})) as { id: string };
const other = (await createProviderConnection({
  provider: "openai",
  authType: "apikey",
  name: "scope-openai",
  apiKey: "sk-fake-scope-openai",
  isActive: true,
  testStatus: "active",
})) as { id: string };

// --- The key's model rules -----------------------------------------------------------------
const onlyOpenAiModels = (await createApiKey("count-only-openai", "fake-machine-0101")) as {
  id: string;
  key: string;
};
await updateApiKeyPermissions(onlyOpenAiModels.id, { allowedModels: ["openai/gpt-4o"] });
let before = calls.length;
const denied = await count(sayOk, onlyOpenAiModels.key);
check(
  "a key not allowed the model: the marked estimate, nothing sent upstream",
  denied.status === 200 &&
    denied.count === "estimated" &&
    denied.reason === "not-permitted" &&
    typeof denied.json.input_tokens === "number" &&
    denied.json.input_tokens > 0 &&
    calls.length === before,
  `${denied.status} ${denied.count}/${denied.reason} ${JSON.stringify(denied.json)} calls+${calls.length - before}`
);

// --- The key's accounts ----------------------------------------------------------------------
const onlyB = (await createApiKey("count-scope-only-b", "fake-machine-0102")) as {
  id: string;
  key: string;
};
await updateApiKeyPermissions(onlyB.id, { allowedConnections: [b.id] });
before = calls.length;
const viaB: Answer[] = [];
for (let i = 0; i < 3; i++) viaB.push(await count(sayOk, onlyB.key));
const usedB = calls.slice(before);
check(
  "a key limited to one account counts through that account only",
  viaB.every((r) => r.status === 200 && r.count === "provider" && r.json.input_tokens === 9) &&
    usedB.length === 3 &&
    usedB.every((c) => c.key === "sk-ant-api03-fake-scope-b"),
  `${viaB.map((r) => r.status).join(",")} ${usedB.map((c) => c.key).join(",")}`
);

const onlyOpenAiAccount = (await createApiKey("count-scope-openai-acct", "fake-machine-0103")) as {
  id: string;
  key: string;
};
await updateApiKeyPermissions(onlyOpenAiAccount.id, { allowedConnections: [other.id] });
before = calls.length;
const noneOfProvider = await count(sayOk, onlyOpenAiAccount.key);
check(
  "a key whose accounts serve none of the provider: an error as for a chat, no upstream call",
  noneOfProvider.status >= 400 &&
    noneOfProvider.json?.type === "error" &&
    noneOfProvider.json?.input_tokens === undefined &&
    noneOfProvider.count === null &&
    calls.length === before,
  `${noneOfProvider.status} ${JSON.stringify(noneOfProvider.json).slice(0, 160)}`
);

// --- The provider's number must fit the content ----------------------------------------------
upstreamCount = 0;
const zero = await count(sayOk);
check(
  "a provider count of 0 for a non-empty request: the marked estimate",
  zero.status === 200 &&
    zero.count === "estimated" &&
    zero.reason === "implausible-provider-count" &&
    zero.json.input_tokens > 0,
  `${zero.status} ${zero.count}/${zero.reason} ${JSON.stringify(zero.json)}`
);
upstreamCount = 50_000_000;
const huge = await count(sayOk);
check(
  "a provider count far above the request's size: the marked estimate",
  huge.status === 200 &&
    huge.count === "estimated" &&
    huge.reason === "implausible-provider-count" &&
    huge.json.input_tokens < 100,
  `${huge.status} ${huge.count}/${huge.reason} ${JSON.stringify(huge.json)}`
);
// The shared executor reads the provider's input_tokens with Number(): a numeric string is that
// number, and a value that is no number at all fails the count (502), never a made-up figure.
upstreamCount = "12";
const numericText = await count(sayOk);
check(
  "a provider count sent as numeric text is passed on as that number",
  numericText.status === 200 &&
    numericText.count === "provider" &&
    numericText.json.input_tokens === 12,
  `${numericText.status} ${numericText.count} ${JSON.stringify(numericText.json)}`
);
upstreamCount = "many";
const notNumber = await count(sayOk);
check(
  "a provider count that is not a number fails the count with 502",
  notNumber.status === 502 && notNumber.json.input_tokens === undefined,
  `${notNumber.status} ${JSON.stringify(notNumber.json).slice(0, 160)}`
);
upstreamCount = 8000;
const big = await count({
  ...sayOk,
  messages: [{ role: "user", content: "word ".repeat(6000) }],
});
check(
  "a plausible large provider count is passed on as it is",
  big.status === 200 && big.count === "provider" && big.json.input_tokens === 8000,
  `${big.status} ${big.count} ${JSON.stringify(big.json)}`
);

// --- Malformed input ------------------------------------------------------------------------
before = calls.length;
const badJson = await count("{not json", undefined, true);
const noMessages = await count({ model: "anthropic/claude-sonnet-5", messages: "Say OK" });
check(
  "a body that is not JSON or not a Messages request: 400, nothing sent upstream",
  badJson.status === 400 && noMessages.status === 400 && calls.length === before,
  `${badJson.status} ${noMessages.status} calls+${calls.length - before}`
);

check("no request left the process", stray.length === 0, stray.join(" "));
void a;
process.exit(failed ? 1 : 0);
