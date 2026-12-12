// The web search and web fetch emulation of src/lib/skills, and what a plugin hook may see:
// - a failed web search or web fetch reaches the model, the client and the log with its error
//   sanitized (a key-bearing provider URL does not come back);
// - a handled trouteai_web_search goes back to a Claude client as a server_tool_use plus
//   web_search_tool_result pair (Claude Code's WebSearch reads only these) and to a Responses
//   client as a web_search_call item with action.sources beside the function_call round-trip;
//   a failed search and every other result keep the text or function_call_output shape;
// - web fetch takes a usable credential only (diagnostic objects and an unavailable model are
//   none), keeps only apiKey, connectionId, baseUrl and providerSpecificData, never picks an
//   explicit-only provider by itself, and a pinned anonymous-capable provider runs keyless;
// - plugin hooks (onRequest, onResponse, onError) never get the client's Authorization,
//   x-api-key, proxy-authorization or cookie header, nor the API key value or its hash, and the
//   caller's own context is left as it was.
// Offline, in the check's own data folder (run.sh). Run from the repository root:
//   sh tests/checks/run.sh check-lib-b-skills-plugins.mts
process.env.TROUTEAI_DISABLE_BACKGROUND_SERVICES = "1";

const write = (line: string) => process.stdout.write(line + "\n");
// Everything the code logs is kept, to look for the key in it.
const logged: string[] = [];
for (const k of ["log", "info", "warn", "debug", "error"] as const) {
  console[k] = (...args: unknown[]) => {
    logged.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
  };
}

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

const { builtinSkills } = await import("../../src/lib/skills/builtins.ts");
const { interceptToolCalls, handleToolCallExecution } = await import(
  "../../src/lib/skills/interception.ts"
);
const SEARCH = "trouteai_web_search";
const FETCH = "trouteai_web_fetch";
const context = {
  apiKeyId: "made-up-key-id",
  sessionId: "made-up-session",
  requestId: "made-up-request",
  builtinToolNames: [SEARCH, FETCH],
};
const SECRET = "sk-madeup0123456789abcdef0123456789";

// 1. A failed skill: the error is sanitized everywhere it goes.
const realSearch = builtinSkills.web_search;
const realFetch = builtinSkills.web_fetch;
builtinSkills.web_search = async () => {
  throw new Error(`GET https://search.example.invalid/v1?api_key=${SECRET} failed: 401 Bearer ${SECRET}`);
};
builtinSkills.web_fetch = async () => {
  throw new Error(`upstream said: Authorization: Bearer ${SECRET}`);
};
const failedResults = await interceptToolCalls(
  [
    { id: "s1", name: SEARCH, arguments: { query: "x" } },
    { id: "f1", name: FETCH, arguments: { url: "https://example.invalid/" } },
  ],
  context
);
for (const r of failedResults) {
  const text = JSON.stringify(r.result);
  check(`a failed ${r.id === "s1" ? "web search" : "web fetch"} returns an error`, /"error":"/.test(text), text);
  check(
    `a failed ${r.id === "s1" ? "web search" : "web fetch"} does not return the key`,
    !text.includes(SECRET),
    text
  );
}
check(
  "the failure is logged without the key",
  logged.some((l) => l.includes("execution_failed")) && !logged.join("\n").includes(SECRET),
  `${logged.length} log lines`
);

// A failed search for a Claude client keeps the text shape.
const failedClaude = await handleToolCallExecution(
  {
    type: "message",
    role: "assistant",
    content: [{ type: "tool_use", id: "s1", name: SEARCH, input: { query: "x" } }],
    stop_reason: "tool_use",
  },
  "claude-sonnet-4-5",
  context
);
check(
  "a failed search for a Claude client is one text block without the key",
  failedClaude.content.length === 1 &&
    failedClaude.content[0].type === "text" &&
    !failedClaude.content[0].text.includes(SECRET),
  JSON.stringify(failedClaude.content)
);

// 2. A handled search for a Claude client and for a Responses client.
builtinSkills.web_search = async (input) => ({
  success: true,
  provider: "made-up",
  query: (input as { query: string }).query,
  results: [
    { url: "https://a.example/one", title: "One", snippet: "first hit" },
    { url: "https://a.example/one", title: "One again" },
    { url: "https://b.example/two", display_url: "b.example/two" },
    { title: "no url" },
  ],
});
builtinSkills.web_fetch = async () => ({ success: true, url: "https://example.invalid/", content: "page" });

const claudeOnlySearch = await handleToolCallExecution(
  {
    type: "message",
    role: "assistant",
    content: [
      { type: "text", text: "Let me look." },
      { type: "tool_use", id: "s2", name: SEARCH, input: { query: "weather" } },
    ],
    stop_reason: "tool_use",
    stop_sequence: null,
  },
  "claude-sonnet-4-5",
  context
);
const blocks = claudeOnlySearch.content;
const pairOk =
  blocks.length === 3 &&
  blocks[0].type === "text" &&
  blocks[1].type === "server_tool_use" &&
  blocks[1].name === "web_search" &&
  blocks[1].input?.query === "weather" &&
  blocks[2].type === "web_search_tool_result" &&
  blocks[2].tool_use_id === blocks[1].id;
check("a Claude client gets server_tool_use + web_search_tool_result", pairOk, JSON.stringify(blocks));
const urls = (blocks[2]?.content || []).map((r: { url: string }) => r.url);
check(
  "the search result blocks have each URL once, entries without a URL dropped",
  JSON.stringify(urls) === JSON.stringify(["https://a.example/one", "https://b.example/two"]) &&
    blocks[2].content.every((r: { type: string }) => r.type === "web_search_result"),
  JSON.stringify(urls)
);
check(
  "with no client tool left the stop reason is end_turn",
  claudeOnlySearch.stop_reason === "end_turn" && claudeOnlySearch.stop_sequence === null
);
check("no text block reads like an empty search", !blocks.some((b: { text?: string }) => b.text?.startsWith("[Skill result")));

const claudeMixed = await handleToolCallExecution(
  {
    type: "message",
    role: "assistant",
    content: [
      { type: "tool_use", id: "s3", name: SEARCH, input: { query: "q" } },
      { type: "tool_use", id: "f3", name: FETCH, input: { url: "https://example.invalid/" } },
      { type: "tool_use", id: "bash1", name: "Bash", input: { command: "ls" } },
    ],
    stop_reason: "tool_use",
  },
  "claude-opus-4-5",
  context
);
const mixedTypes = claudeMixed.content.map((b: { type: string }) => b.type);
check(
  "a Claude client with a native tool: search pair, fetch text, then the native tool_use",
  JSON.stringify(mixedTypes) ===
    JSON.stringify(["server_tool_use", "web_search_tool_result", "text", "tool_use"]) &&
    claudeMixed.content[3].name === "Bash" &&
    claudeMixed.stop_reason === "tool_use",
  JSON.stringify(mixedTypes)
);

const responsesOut = await handleToolCallExecution(
  {
    object: "response",
    output: [
      { type: "function_call", call_id: "c1", name: SEARCH, arguments: '{"query":"news"}' },
      { type: "function_call", call_id: "c2", name: FETCH, arguments: '{"url":"https://example.invalid/"}' },
    ],
  },
  "gpt-5",
  context
);
const items = responsesOut.output as Array<Record<string, any>>;
const wsCalls = items.filter((i) => i.type === "web_search_call");
check(
  "a Responses client keeps the function_call round-trip",
  items.filter((i) => i.type === "function_call_output").length === 2,
  JSON.stringify(items.map((i) => i.type))
);
check(
  "a Responses client gets one web_search_call with the query and sources",
  wsCalls.length === 1 &&
    wsCalls[0].status === "completed" &&
    wsCalls[0].action?.type === "web_search" &&
    wsCalls[0].action?.query === "news" &&
    wsCalls[0].action?.sources?.length === 3 &&
    wsCalls[0].action.sources[0].caption === "first hit" &&
    wsCalls[0].action.sources[2].caption === "b.example/two",
  JSON.stringify(wsCalls)
);

const nested = await handleToolCallExecution(
  {
    type: "response.completed",
    response: {
      output: [{ type: "function_call", call_id: "c4", name: SEARCH, arguments: '{"query":"n"}' }],
    },
  },
  "gpt-5",
  context
);
check(
  "a nested Responses payload gets the web_search_call inside response.output",
  nested.response.output.some((i: { type: string }) => i.type === "web_search_call")
);

builtinSkills.web_search = async () => ({ success: false, error: "no provider" });
const failedResponses = await handleToolCallExecution(
  { output: [{ type: "function_call", call_id: "c5", name: SEARCH, arguments: '{"query":"n"}' }] },
  "gpt-5",
  context
);
check(
  "an unsuccessful search adds no web_search_call",
  !failedResponses.output.some((i: { type: string }) => i.type === "web_search_call")
);
builtinSkills.web_search = realSearch;
builtinSkills.web_fetch = realFetch;

// 3. Web fetch credentials and provider choice.
const { normalizeWebFetchCredentials, executeWebFetch } = await import(
  "../../src/lib/skills/webFetchExecution.ts"
);
check("no credential object is none", normalizeWebFetchCredentials(null) === null);
check("an array is none", normalizeWebFetchCredentials([]) === null);
for (const field of ["allRateLimited", "allExpired", "blockedByKeyPolicy", "leaseConnectionMismatch"]) {
  check(`a ${field} diagnostic is none`, normalizeWebFetchCredentials({ [field]: true }) === null);
}
check("an unavailable model is none", normalizeWebFetchCredentials({ apiKey: "k", modelUnavailable: true }) === null);
const kept = normalizeWebFetchCredentials({
  apiKey: "k",
  connectionId: "c",
  baseUrl: "https://x.example",
  providerSpecificData: { region: "eu" },
  accessToken: "other-secret",
  refreshToken: "other-refresh",
  email: "a@example.invalid",
});
check(
  "a credential keeps only apiKey, connectionId, baseUrl and providerSpecificData",
  JSON.stringify(Object.keys(kept || {}).sort()) ===
    JSON.stringify(["apiKey", "baseUrl", "connectionId", "providerSpecificData"]),
  JSON.stringify(kept)
);
check(
  "a providerSpecificData that is an array is dropped",
  !("providerSpecificData" in (normalizeWebFetchCredentials({ apiKey: "k", providerSpecificData: [1] }) || {}))
);

const fetchedUrls: string[] = [];
const realGlobalFetch = globalThis.fetch;
globalThis.fetch = (async (input: unknown) => {
  fetchedUrls.push(String(input instanceof Request ? input.url : input));
  return new Response(JSON.stringify({ error: "offline stand-in" }), { status: 503 });
}) as typeof fetch;

const { createProviderConnection } = await import("../../src/lib/db/providers.ts");
await createProviderConnection({ provider: "context7", authType: "apikey", name: "c7", apiKey: "made-up-c7-key" });
let autoError = "";
try {
  await executeWebFetch({ url: "https://example.invalid/page" });
} catch (err) {
  autoError = (err as Error).message;
}
check(
  "an explicit-only provider (context7) is never picked by itself",
  /No credentials configured/.test(autoError) && fetchedUrls.length === 0,
  `${autoError}; fetched ${fetchedUrls.join(" ")}`
);

let anonError = "";
try {
  await executeWebFetch({ url: "https://example.invalid/page", provider: "keenable-search" });
} catch (err) {
  anonError = (err as Error).message;
}
check(
  "a pinned anonymous-capable provider without a key runs keyless instead of failing on credentials",
  !/No credentials configured/.test(anonError),
  anonError
);
globalThis.fetch = realGlobalFetch;

// 4. Plugin hooks see no client credential.
const hooks = await import("../../src/lib/plugins/hooks.ts");
const seen: Record<string, any> = {};
hooks.registerHook("onRequest", "made-up-plugin", (ctx: any) => {
  seen.request = ctx;
  return { metadata: { saw: true } };
});
hooks.registerHook("onResponse", "made-up-plugin", (ctx: any) => {
  seen.response = ctx;
  return { response: { changed: true } };
});
hooks.registerHook("onError", "made-up-plugin", (ctx: any) => {
  seen.error = ctx;
});
const pluginCtx = () => ({
  requestId: "r1",
  body: { model: "m" },
  model: "m",
  provider: "p",
  apiKeyInfo: { id: "key-id", name: "my key", key: SECRET, apiKey: SECRET, rawKey: SECRET, keyHash: "hash" },
  headers: {
    Authorization: `Bearer ${SECRET}`,
    "X-Api-Key": SECRET,
    "proxy-authorization": `Basic ${SECRET}`,
    Cookie: `auth_token=${SECRET}`,
    "x-request-id": "trace-1",
  },
  metadata: {},
});
const original = pluginCtx();
const reqResult = await hooks.runOnRequest(original);
const changed = await hooks.runOnResponse(original, { ok: true });
await hooks.runOnError(original, new Error("boom"));
for (const [name, ctx] of Object.entries(seen)) {
  const text = JSON.stringify(ctx);
  check(`the ${name} hook gets no client credential`, !text.includes(SECRET) && !text.includes('"hash"'), text);
  check(
    `the ${name} hook still gets the other headers and key fields`,
    ctx.headers?.["x-request-id"] === "trace-1" && ctx.apiKeyInfo?.id === "key-id" && ctx.apiKeyInfo?.name === "my key"
  );
}
check("all three hooks ran", Object.keys(seen).length === 3, Object.keys(seen).join(","));
check("the onRequest result still comes back", (reqResult.metadata as any)?.saw === true);
check("the onResponse hook can still change the response", (changed as any)?.changed === true);
check("the onError hook still gets the error", seen.error?.error?.message === "boom");
check(
  "the caller's context keeps its own headers and key",
  JSON.stringify(original) === JSON.stringify(pluginCtx())
);
hooks.resetHooks();

process.exit(failed > 0 ? 1 : 0);
