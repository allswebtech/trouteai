// A provider id that nothing in this release registers (no registry entry, not a custom node, not
// in the dashboard catalog, no executor of its own) must send nothing anywhere. Before, the
// default executor took OpenAI's configuration for such an id, so a request naming it went to
// OpenAI's address with the saved account's key; the same held for the catalog's providers that
// have no registry entry (Azure OpenAI, local servers, ...) when their account had no base URL.
// Now:
//  - a request for an unknown id answers 400 unknown_provider and reaches no address (streamed or
//    not, with or without a base URL on the account), and the dashboard's translator "send" too;
//  - no provider without a registry entry gets OpenAI's address (each one the catalog or the
//    executor table lists, read from the code);
//  - a custom node's account saved without the node's base URL: the translator send and its
//    preview use the node's own address; with no node either, the send is refused before anything
//    goes out, and never goes to OpenAI's or Anthropic's address with that account's key;
//  - the kinds made at run time keep working: OpenAI-compatible nodes (chat and responses),
//    Anthropic-compatible and Claude Code compatible nodes, an executor registered at run time;
//    and so do a registered provider, by id and by alias, a local server with no base URL and
//    Azure OpenAI with its own address.
// Fake data and a fake fetch only; no network. Run from the repository root:
//   sh tests/checks/run.sh check-unknown-provider-closed.mts
import fs from "node:fs";
import path from "node:path";

const dataDir = process.env.DATA_DIR;
if (!dataDir) throw new Error("DATA_DIR must be set");

process.env.API_KEY_SECRET ||= "fake-check-secret-0000000000000000";
const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { REGISTRY } = await import("../../open-sse/config/providerRegistry.ts");
const { PROVIDERS } = await import("../../open-sse/config/constants.ts");
const { getExecutor, listExecutorAliases, registerExecutor } =
  await import("../../open-sse/executors/index.ts");
const { getDefaultExecutor } = await import("../../open-sse/executors/defaultResolver.ts");
const { AI_PROVIDERS } = await import("../../src/shared/constants/providers.ts");
const { createProviderConnection, getProviderConnections } =
  await import("../../src/lib/db/providers.ts");
const { buildProviderUrl } = await import("../../open-sse/services/provider.ts");
const { createProviderNode } = await import("../../src/lib/db/providers/nodes.ts");
const { createApiKey } = await import("../../src/lib/db/apiKeys.ts");
const { POST: chatPost } = await import("../../src/app/api/v1/chat/completions/route.ts");
const { POST: translatorSend } = await import("../../src/app/api/translator/send/route.ts");
const { POST: translatorTranslate } =
  await import("../../src/app/api/translator/translate/route.ts");
const KEY = ((await createApiKey("check client", "check-machine")) as { key: string }).key;

// The fake upstream: records every address asked and answers in the dialect of the path.
const outbound: string[] = [];
globalThis.fetch = (async (input: unknown) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  outbound.push(url.host);
  const json = (body: unknown) =>
    new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  if (url.pathname.endsWith("/messages")) {
    return json({
      id: "msg_check",
      type: "message",
      role: "assistant",
      model: "m",
      content: [{ type: "text", text: "ok" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 1, output_tokens: 1 },
    });
  }
  if (url.pathname.endsWith("/responses")) {
    return json({
      id: "resp_check",
      object: "response",
      status: "completed",
      model: "m",
      output: [
        {
          type: "message",
          id: "msg_check",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: "ok", annotations: [] }],
        },
      ],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    });
  }
  return json({
    id: "chatcmpl-check",
    object: "chat.completion",
    created: 1,
    model: "m",
    choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });
}) as never;

async function ask(model: string, stream = false) {
  const request = new Request("http://localhost/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${KEY}` },
    body: JSON.stringify({ model, stream, messages: [{ role: "user", content: "hi" }] }),
  });
  outbound.length = 0;
  const res = await (chatPost as (r: Request) => Promise<Response>)(request);
  return { status: res.status, text: await res.text(), out: [...outbound] };
}
const outText = (out: string[]) => out.join(",") || "none";
const OPENAI_HOST = "api.openai.com";
// The host an address names, compared whole; "" for no address or one that does not parse.
const urlHost = (url: string) => {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
};

// ── An id nobody registered ──────────────────────────────────────────────────────────────────
const UNKNOWN = "nobody-registered";
const UNKNOWN_WITH_URL = "nobody-registered-with-url";
for (const [provider, psd] of [
  [UNKNOWN, undefined],
  [UNKNOWN_WITH_URL, { baseUrl: "https://own-address.example/v1" }],
] as const) {
  await createProviderConnection({
    provider,
    authType: "apikey",
    name: `saved ${provider}`,
    apiKey: "sk-saved-fake-000000000000",
    isActive: true,
    ...(psd ? { providerSpecificData: psd } : {}),
  });
}

{
  let error: (Error & { status?: number; code?: string }) | null = null;
  try {
    await getExecutor(UNKNOWN);
  } catch (e) {
    error = e as Error & { status?: number; code?: string };
  }
  check(
    "getExecutor of an unknown id fails with 400 unknown_provider",
    error?.status === 400 && error?.code === "unknown_provider",
    error ? `${error.status} ${error.code} ${error.message}` : "no error"
  );
  // Token refresh asks for the default executor directly: it is built, without an address.
  let defaultError: (Error & { code?: string }) | null = null;
  let defaultExecutor: { config?: { baseUrl?: string } } | null = null;
  try {
    defaultExecutor = getDefaultExecutor(UNKNOWN) as typeof defaultExecutor;
  } catch (e) {
    defaultError = e as Error & { code?: string };
  }
  check(
    "the default executor of an unknown id has no address",
    !defaultError && !defaultExecutor?.config?.baseUrl,
    defaultError ? String(defaultError.message) : `config ${defaultExecutor?.config?.baseUrl}`
  );
}

for (const provider of [UNKNOWN, UNKNOWN_WITH_URL]) {
  for (const stream of [false, true]) {
    const res = await ask(`${provider}/some-model`, stream);
    check(
      `${provider}/some-model${stream ? " (streamed)" : ""}: 400 unknown_provider, no request out`,
      res.status === 400 && res.text.includes("unknown_provider") && res.out.length === 0,
      `status ${res.status}, out ${outText(res.out)}, ${res.text.slice(0, 120)}`
    );
  }
}

// The dashboard translator sends with the saved account too (through safeOutboundFetch, which
// the fake fetch does not see: a refusal answers 400 with its reason before anything is sent).
async function send(provider: string) {
  outbound.length = 0;
  const res = await (translatorSend as (r: Request) => Promise<Response>)(
    new Request("http://localhost/api/translator/send", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        provider,
        body: { model: "some-model", messages: [{ role: "user", content: "hi" }] },
      }),
    })
  );
  return { status: res.status, text: await res.text(), out: [...outbound] };
}
for (const provider of [UNKNOWN, UNKNOWN_WITH_URL]) {
  const res = await send(provider);
  check(
    `translator send for ${provider}: refused before sending`,
    res.status === 400 && res.text.includes("Nothing was sent") && res.out.length === 0,
    `status ${res.status}, out ${outText(res.out)}, ${res.text.slice(0, 120)}`
  );
}

// ── No provider without a registry entry gets OpenAI's address ───────────────────────────────
const registered = new Set(Object.keys(REGISTRY));
const ids = new Set<string>([...Object.keys(AI_PROVIDERS), ...listExecutorAliases()]);
let looked = 0;
for (const id of [...ids].sort()) {
  if (registered.has(id)) continue;
  let executor: { config?: { baseUrl?: string }; buildUrl?: (...a: unknown[]) => unknown } | null =
    null;
  try {
    executor = (await getExecutor(id)) as typeof executor;
  } catch {
    continue; // refused at once (search-only, cloud-agent, retired): sends nothing
  }
  looked++;
  let url = "";
  try {
    url = String(executor?.buildUrl?.("m", false, 0, { providerSpecificData: {} }) ?? "");
  } catch {
    url = "(refused)";
  }
  check(
    `${id}: no OpenAI address without its own`,
    executor?.config?.baseUrl !== PROVIDERS.openai.baseUrl && urlHost(url) !== OPENAI_HOST,
    `config ${executor?.config?.baseUrl ?? "none"}, url ${url || "none"}`
  );
}
check("the catalog and the executor table were read", looked >= 50, `${looked} ids`);

// An address-less catalog provider asked for a chat: refused, nothing out.
await createProviderConnection({
  provider: "azure-openai",
  authType: "apikey",
  name: "azure without address",
  apiKey: "azure-fake-key-0000",
  isActive: true,
});
{
  const res = await send("azure-openai");
  check(
    "translator send for Azure OpenAI with no address: refused before sending",
    res.status === 400 && res.text.includes("Nothing was sent") && res.out.length === 0,
    `status ${res.status}, out ${outText(res.out)}, ${res.text.slice(0, 120)}`
  );
}

{
  const res = await ask("azure-openai/gpt-4o");
  check(
    "a chat for Azure OpenAI with no address: refused, nothing out",
    res.status === 400 && res.out.length === 0,
    `status ${res.status}, out ${outText(res.out)}, ${res.text.slice(0, 160)}`
  );
}

// ── The kinds made at run time keep working ──────────────────────────────────────────────────
const nodes = [
  {
    id: "openai-compatible-chat-checkchat",
    type: "openai-compatible",
    apiType: "chat",
    prefix: "checkchat",
    baseUrl: "https://compat-chat.example/v1",
  },
  {
    id: "openai-compatible-responses-checkresp",
    type: "openai-compatible",
    apiType: "responses",
    prefix: "checkresp",
    baseUrl: "https://compat-responses.example/v1",
  },
  {
    id: "anthropic-compatible-checkanth",
    type: "anthropic-compatible",
    prefix: "checkanth",
    baseUrl: "https://compat-anthropic.example/v1",
  },
  {
    id: "anthropic-compatible-cc-checkcc",
    type: "anthropic-compatible",
    prefix: "checkcc",
    baseUrl: "https://compat-cc.example",
  },
];
for (const node of nodes) {
  await createProviderNode({ ...node, name: node.prefix });
  await createProviderConnection({
    provider: node.id,
    authType: "apikey",
    name: node.prefix,
    apiKey: `sk-${node.prefix}-fake-0000`,
    isActive: true,
    providerSpecificData: {
      prefix: node.prefix,
      ...(node.apiType ? { apiType: node.apiType } : {}),
      baseUrl: node.baseUrl,
      nodeName: node.prefix,
    },
  });
  const res = await ask(`${node.prefix}/some-model`);
  const host = new URL(node.baseUrl).host;
  check(
    `${node.id}: answered by its own address`,
    res.status === 200 && res.out.length > 0 && res.out.every((h) => h === host),
    `status ${res.status}, out ${outText(res.out)}, ${res.status === 200 ? "" : res.text.slice(0, 120)}`
  );
}

// A custom node's account saved without the node's base URL (an older row, or one written to the
// database directly): the translator send and its preview take the address from the node, as the
// chat path does; when there is no node either, the send is refused before anything goes out.
// Before, both went to OpenAI's or Anthropic's own address with this account's key. The send goes
// through safeOutboundFetch, so the hosts it looked up are read from the offline guard's log.
const netLog = path.join(dataDir, "unknown-provider-net.log");
process.env.NO_NETWORK_LOG = netLog;
const lookedUp = () =>
  (fs.existsSync(netLog) ? fs.readFileSync(netLog, "utf8") : "")
    .split("\n")
    .map((line) => line.match(/^no-network: (?:dns|connect) (\S+) refused/)?.[1])
    .filter((host): host is string => Boolean(host));
async function sendSeen(provider: string) {
  fs.rmSync(netLog, { force: true });
  const res = await send(provider);
  return { ...res, hosts: lookedUp() };
}
async function previewUrl(provider: string) {
  const res = await (translatorTranslate as (r: Request) => Promise<Response>)(
    new Request("http://localhost/api/translator/translate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        step: 4,
        provider,
        body: { model: "some-model", messages: [{ role: "user", content: "hi" }] },
      }),
    })
  );
  const json = (await res.json()) as { result?: { url?: string } };
  return String(json.result?.url ?? "");
}
const ANTHROPIC_HOST = "api.anthropic.com";
const otherProviderHost = (hosts: string[]) =>
  hosts.some((h) => h === OPENAI_HOST || h === ANTHROPIC_HOST);

const unstampedNodes = [
  {
    id: "openai-compatible-chat-unstamped",
    type: "openai-compatible",
    apiType: "chat",
    prefix: "unstampedchat",
    baseUrl: "https://unstamped-chat.example/v1",
  },
  {
    id: "anthropic-compatible-unstamped",
    type: "anthropic-compatible",
    prefix: "unstampedanth",
    baseUrl: "https://unstamped-anthropic.example/v1",
  },
];
for (const node of unstampedNodes) {
  await createProviderNode({ ...node, name: node.prefix });
  await createProviderConnection({
    provider: node.id,
    authType: "apikey",
    name: `${node.prefix} without base URL`,
    apiKey: `sk-${node.prefix}-fake-0000`,
    isActive: true,
  });
  const saved = (await getProviderConnections({ provider: node.id })) as Array<{
    providerSpecificData?: { baseUrl?: unknown };
  }>;
  check(
    `${node.id}: the account itself has no base URL`,
    saved.length === 1 && !saved[0].providerSpecificData?.baseUrl,
    JSON.stringify(saved[0]?.providerSpecificData ?? null)
  );
  const host = new URL(node.baseUrl).host;
  const res = await sendSeen(node.id);
  check(
    `translator send for ${node.id} (account without the node's base URL): only its node's address`,
    res.hosts.length > 0 && res.hosts.every((h) => h === host),
    `status ${res.status}, looked up ${res.hosts.join(",") || "none"}`
  );
  const url = await previewUrl(node.id);
  check(
    `translator preview for ${node.id}: the node's address`,
    url.startsWith(node.baseUrl),
    url || "no url"
  );
}

for (const provider of [
  "openai-compatible-chat-nonode",
  "openai-compatible-responses-nonode",
  "anthropic-compatible-nonode",
  "anthropic-compatible-cc-nonode",
]) {
  await createProviderConnection({
    provider,
    authType: "apikey",
    name: `${provider} without node`,
    apiKey: "sk-nonode-fake-0000",
    isActive: true,
  });
  const res = await sendSeen(provider);
  check(
    `translator send for ${provider} (no node, no base URL): refused before sending`,
    res.status === 400 && res.text.includes("Nothing was sent") && res.hosts.length === 0,
    `status ${res.status}, looked up ${res.hosts.join(",") || "none"}, ${res.text.slice(0, 120)}`
  );
  check(
    `translator send for ${provider}: never OpenAI's or Anthropic's address`,
    !otherProviderHost(res.hosts),
    res.hosts.join(",") || "none"
  );
  const url = await previewUrl(provider);
  check(
    `translator preview for ${provider}: no other provider's address`,
    !otherProviderHost([urlHost(url)]),
    url || "no url"
  );
  const built = buildProviderUrl(provider, "m", true, {});
  check(
    `buildProviderUrl for ${provider} without a base URL: no address`,
    !built,
    String(built)
  );
}
delete process.env.NO_NETWORK_LOG;

// Registered providers, a local server and Azure OpenAI with its own address.
await createProviderConnection({
  provider: "openai",
  authType: "apikey",
  name: "openai",
  apiKey: "sk-openai-fake-0000",
  isActive: true,
});
await createProviderConnection({
  provider: "ollama-local",
  authType: "apikey",
  name: "local",
  apiKey: "local",
  isActive: true,
});
await createProviderConnection({
  provider: "deepseek",
  authType: "apikey",
  name: "deepseek",
  apiKey: "sk-deepseek-fake-0000",
  isActive: true,
});
const deepseekHost = new URL(String((REGISTRY as Record<string, { baseUrl?: string }>).deepseek?.baseUrl)).host;
const deepseekAlias = (REGISTRY as Record<string, { alias?: string }>).deepseek?.alias;
const working: Array<[string, string]> = [
  ["openai/gpt-4o-mini", OPENAI_HOST],
  ...(deepseekAlias && deepseekAlias !== "deepseek"
    ? ([[`${deepseekAlias}/deepseek-chat`, deepseekHost]] as Array<[string, string]>)
    : []),
  ["ollama-local/llama3", "localhost:11434"],
];
for (const [model, host] of working) {
  const res = await ask(model);
  check(
    `${model}: answered by ${host}`,
    res.status === 200 && res.out.length > 0 && res.out.every((h) => h === host),
    `status ${res.status}, out ${outText(res.out)}, ${res.status === 200 ? "" : res.text.slice(0, 120)}`
  );
}
{
  const azure = (await getExecutor("azure-openai")) as {
    buildUrl: (...a: unknown[]) => string;
  };
  const url = azure.buildUrl("gpt-4o", false, 0, {
    providerSpecificData: { baseUrl: "https://res.openai.azure.com" },
  });
  check(
    "Azure OpenAI with its own address builds that address",
    url.startsWith("https://res.openai.azure.com/openai/deployments/gpt-4o/chat/completions"),
    url
  );
}

// An executor registered at run time is used as it is.
{
  const runtime = { provider: "check-runtime-kind" } as never;
  registerExecutor("check-runtime-kind", runtime);
  check(
    "an executor registered at run time is returned for its id",
    (await getExecutor("check-runtime-kind")) === runtime
  );
}

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
