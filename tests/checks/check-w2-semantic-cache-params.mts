// Semantic cache: a stored temperature-0 answer is served only to the same request. The key read
// only the messages (or the Responses input), so a request with the same messages but another
// top-level system prompt, instructions, tool list or token limit got the first one's answer.
// A plain chat request keeps the key it had, and the same request still hits.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-semantic-cache-params.mts
process.on("warning", () => {});

const storeModule =
  (await import("../../open-sse/handlers/chatCore/semanticCacheStore.ts")) as Record<
    string,
    unknown
  >;
const storeSemanticCacheResponse =
  storeModule.storeSemanticCacheResponse as typeof import("../../open-sse/handlers/chatCore/semanticCacheStore.ts").storeSemanticCacheResponse;
// Before the mend there is no helper: the key read only messages or input.
const semanticCacheConversation =
  (storeModule.semanticCacheConversation as ((body: unknown) => unknown) | undefined) ??
  ((body: unknown) =>
    (body as { messages?: unknown; input?: unknown }).messages ??
    (body as { input?: unknown }).input);
const { storeStreamingSemanticCacheResponse } =
  await import("../../open-sse/handlers/chatCore/streamingSemanticCacheStore.ts");
const { checkSemanticCache } = await import("../../open-sse/handlers/chatCore/semanticCache.ts");
const { generateSignature } = await import("../../src/lib/semanticCache.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const answer = (id: string) => ({
  id,
  model: "m",
  choices: [{ message: { role: "assistant", content: "Red" } }],
  usage: { prompt_tokens: 5, completion_tokens: 1 },
});

let keyNo = 0;
const ask = async (body: Record<string, unknown>, apiKeyId: string) => {
  const hit = await checkSemanticCache({
    semanticCacheEnabled: true,
    body: body as Record<string, unknown> & { temperature?: number },
    clientRawRequest: { headers: {} },
    model: "m",
    provider: "p",
    stream: false,
    reqLogger: { logConvertedResponse: () => {} },
    effectiveServiceTier: null,
    connectionId: null,
    startTime: Date.now(),
    log: null,
    persistAttemptLogs: () => {},
    apiKeyId,
  });
  return hit ? ((JSON.parse(await hit.response.text()) as { id?: string }).id ?? "") : null;
};

const messages = [{ role: "user", content: "Name one colour." }];
const cases: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
  ["system", { system: "Answer in English." }, { system: "Antworte nur auf Deutsch." }],
  ["instructions", { instructions: "Be short." }, { instructions: "Write a long essay." }],
  ["tools", {}, { tools: [{ name: "lookup", input_schema: { type: "object" } }] }],
  ["max_tokens", { max_tokens: 1 }, { max_tokens: 4096 }],
  ["response_format", {}, { response_format: { type: "json_object" } }],
];

for (const streamed of [false, true]) {
  for (const [field, a, b] of cases) {
    const apiKeyId = `key-${++keyNo}`;
    const first = { messages, temperature: 0, ...a };
    if (streamed) {
      storeStreamingSemanticCacheResponse({
        enabled: true,
        streamStatus: 200,
        streamResponseBody: answer("first"),
        body: first,
        headers: {},
        model: "m",
        apiKeyId,
        streamUsage: { prompt_tokens: 5, completion_tokens: 1 },
      });
    } else {
      storeSemanticCacheResponse({
        enabled: true,
        body: first,
        headers: {},
        translatedResponse: answer("first"),
        model: "m",
        apiKeyId,
        usage: { prompt_tokens: 5, completion_tokens: 1 },
      });
    }
    const way = streamed ? "streamed" : "plain";
    const other = await ask({ messages, temperature: 0, ...b }, apiKeyId);
    check(
      `${way}: another ${field} is not served the first answer`,
      other === null,
      `hit=${other}`
    );
    const same = await ask({ ...first }, apiKeyId);
    check(`${way}: the same request with ${field} still hits`, same === "first", `hit=${same}`);
  }
}

{
  const body = { messages, temperature: 0, top_p: 1, stream: false, user: "alpha" };
  check(
    "a chat request without those fields keeps its old key",
    generateSignature("m", semanticCacheConversation(body), 0, 1, "key-x") ===
      generateSignature("m", messages, 0, 1, "key-x")
  );
  const responses = { input: "hi", temperature: 0 };
  check(
    "a Responses request without those fields keeps its old key",
    generateSignature("m", semanticCacheConversation(responses), 0, 1, "key-x") ===
      generateSignature("m", "hi", 0, 1, "key-x")
  );
}

console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
