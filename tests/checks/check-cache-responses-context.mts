// Responses clients read input_tokens as the whole context. A Chat usage that marks its cache writes
// as left out of prompt_tokens (prompt_tokens_details.cache_creation_in_prompt: false, as the Claude
// translation writes it) gets those writes added back to input_tokens and total_tokens at the
// Responses boundary, named as a cache write inside the prompt total; the marker never reaches the
// client, a second pass adds nothing, and a usage without the marker is unchanged.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-cache-responses-context.mts
process.on("warning", () => {});
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};

const { normalizeResponsesContextUsage, excludedCacheWriteTokens } =
  await import("../../open-sse/utils/normalizeResponsesContextUsage.ts");
const { openaiToOpenAIResponsesResponse } =
  await import("../../open-sse/translator/response/openai-responses.ts");
const { initState } = await import("../../open-sse/translator/index.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");
const { extractUsageFromResponse } = await import("../../open-sse/handlers/usageExtractor.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
type Rec = Record<string, any>;

const marked = {
  prompt_tokens: 910,
  completion_tokens: 135,
  prompt_tokens_details: {
    cached_tokens: 900,
    cache_creation_tokens: 713_119,
    cache_creation_in_prompt: false,
  },
};
const responses = {
  input_tokens: 910,
  output_tokens: 135,
  total_tokens: 1045,
  input_tokens_details: { cached_tokens: 900 },
};

const out = normalizeResponsesContextUsage(responses, marked) as Rec;
check(
  "input_tokens holds the whole context",
  out.input_tokens === 714_029,
  String(out.input_tokens)
);
check("total_tokens follows", out.total_tokens === 714_164, String(out.total_tokens));
check(
  "the write is named inside the prompt total, cached kept",
  out.input_tokens_details.cache_creation_input_tokens === 713_119 &&
    out.input_tokens_details.cached_tokens === 900
);
check(
  "the marker does not reach the client",
  !JSON.stringify(out).includes("cache_creation_in_prompt")
);
check(
  "a second pass adds nothing",
  JSON.stringify(normalizeResponsesContextUsage(out, out)) === JSON.stringify(out)
);
check(
  "the input is not mutated",
  responses.input_tokens === 910 &&
    !("cache_creation_input_tokens" in responses.input_tokens_details)
);

const unmarked = {
  ...marked,
  prompt_tokens_details: { cached_tokens: 900, cache_creation_tokens: 50 },
};
check("no marker: unchanged", normalizeResponsesContextUsage(responses, unmarked) === responses);
check(
  "marker true: unchanged",
  excludedCacheWriteTokens({
    prompt_tokens_details: { cache_creation_tokens: 5, cache_creation_in_prompt: true },
  }) === 0
);
for (const bad of [
  null,
  undefined,
  3,
  "x",
  [],
  { prompt_tokens_details: { cache_creation_tokens: -1, cache_creation_in_prompt: false } },
  { prompt_tokens_details: { cache_creation_tokens: "9", cache_creation_in_prompt: false } },
]) {
  check(`odd chat usage ${JSON.stringify(bad)} adds nothing`, excludedCacheWriteTokens(bad) === 0);
}
check(
  "a Responses usage without a number input is left alone",
  normalizeResponsesContextUsage({ output_tokens: 1 } as Rec, marked).input_tokens === undefined
);
check(
  "no total: input + output + write",
  (
    normalizeResponsesContextUsage(
      { input_tokens: 10, output_tokens: 2 },
      { prompt_tokens_details: { cache_creation_tokens: 5, cache_creation_in_prompt: false } }
    ) as Rec
  ).total_tokens === 17
);

// The streamed Chat -> Responses translation applies it.
const state = initState(FORMATS.OPENAI_RESPONSES) as Rec;
openaiToOpenAIResponsesResponse(
  { id: "c", object: "chat.completion.chunk", choices: [], usage: marked },
  state
);
check(
  "streamed: state usage carries the whole context",
  state.usage?.input_tokens === 714_029,
  JSON.stringify(state.usage)
);
const state2 = initState(FORMATS.OPENAI_RESPONSES) as Rec;
openaiToOpenAIResponsesResponse(
  { id: "c", object: "chat.completion.chunk", choices: [], usage: unmarked },
  state2
);
check(
  "streamed without the marker: as before",
  state2.usage?.input_tokens === 910 && state2.usage?.total_tokens === 1045
);

// The streamed hop keeps the cache write next to the read, in the spelling that keeps its meaning.
const { getPromptCacheCreationTokens, getPromptCacheReadTokens } =
  await import("../../src/lib/usage/tokenAccounting.ts");
const streamUsage = (usage: Rec) => {
  const s = initState(FORMATS.OPENAI_RESPONSES) as Rec;
  openaiToOpenAIResponsesResponse(
    { id: "c", object: "chat.completion.chunk", choices: [], usage },
    s
  );
  return s.usage as Rec;
};
const writeOutside = streamUsage({
  prompt_tokens: 5000,
  completion_tokens: 20,
  total_tokens: 5020,
  prompt_tokens_details: { cached_tokens: 0, cache_creation_tokens: 4800 },
});
check(
  "streamed, write without the marker: the write is logged",
  getPromptCacheCreationTokens(writeOutside) === 4800 &&
    writeOutside.input_tokens_details?.cache_creation_tokens === 4800 &&
    writeOutside.input_tokens === 5000,
  JSON.stringify(writeOutside)
);
const writeInside = streamUsage({
  prompt_tokens: 5000,
  completion_tokens: 20,
  prompt_tokens_details: { cached_tokens: 100, cache_creation_input_tokens: 4800 },
});
check(
  "streamed, nested write inside the prompt (Bedrock, Command Code): write and read kept",
  getPromptCacheCreationTokens(writeInside) === 4800 &&
    getPromptCacheReadTokens(writeInside) === 100 &&
    writeInside.input_tokens_details?.cache_creation_input_tokens === 4800 &&
    writeInside.input_tokens === 5000,
  JSON.stringify(writeInside)
);
check(
  "streamed, nested write: the extractor prices it once, inside the prompt",
  (() => {
    const e = extractUsageFromResponse({ object: "response", usage: writeInside }, "openai") as Rec;
    return e.prompt_tokens === 5000 && e.cache_creation_input_tokens === 4800;
  })()
);
const aliasWrite = streamUsage({
  prompt_tokens: 300,
  completion_tokens: 1,
  prompt_tokens_details: { cache_creation_input_tokens: 0, cache_write_tokens: 250 },
});
check(
  "streamed, cache_write_tokens alias behind a 0: the real count wins",
  aliasWrite.input_tokens_details?.cache_creation_input_tokens === 250,
  JSON.stringify(aliasWrite)
);
const topLevel = streamUsage({
  prompt_tokens: 40,
  completion_tokens: 1,
  cache_creation_input_tokens: 2000,
});
check(
  "streamed, top-level write (left out of the prompt): kept as cache_creation_tokens",
  topLevel.input_tokens_details?.cache_creation_tokens === 2000 && topLevel.input_tokens === 40,
  JSON.stringify(topLevel)
);
const markedStream = streamUsage(marked);
check(
  "streamed, marked write: named once, inside the prompt total",
  markedStream.input_tokens_details?.cache_creation_input_tokens === 713_119 &&
    !("cache_creation_tokens" in markedStream.input_tokens_details) &&
    markedStream.input_tokens_details?.cached_tokens === 900,
  JSON.stringify(markedStream)
);
const readBehindZero = streamUsage({
  prompt_tokens: 10,
  completion_tokens: 1,
  input_tokens_details: { cached_tokens: 0 },
  prompt_tokens_details: { cached_tokens: 8 },
});
check(
  "streamed, a 0 read in one spelling does not hide the real read",
  readBehindZero.input_tokens_details?.cached_tokens === 8
);
for (const odd of [
  { prompt_tokens: 3, completion_tokens: 1 },
  { prompt_tokens: 3, completion_tokens: 1, prompt_tokens_details: null },
  { prompt_tokens: 3, completion_tokens: 1, prompt_tokens_details: [] },
  {
    prompt_tokens: 3,
    completion_tokens: 1,
    prompt_tokens_details: { cache_creation_tokens: -5, cached_tokens: "7" },
  },
  {
    prompt_tokens: 3,
    completion_tokens: 1,
    prompt_tokens_details: { cache_creation_input_tokens: Number.NaN, cache_write_tokens: 0 },
  },
]) {
  const r = streamUsage(odd as Rec);
  check(
    `streamed, no usable cache figure ${JSON.stringify(odd.prompt_tokens_details)}: no details`,
    r.input_tokens === 3 && r.input_tokens_details === undefined,
    JSON.stringify(r)
  );
}

// The non-streamed Chat -> Responses conversion applies it too, and never shows the marker.
const { sanitizeResponsesApiResponse } =
  await import("../../open-sse/handlers/responseSanitizer.ts");
const chatBody = (usage: Rec) => ({
  id: "chatcmpl-1",
  object: "chat.completion",
  created: 1,
  model: "claude-x",
  choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
  usage,
});
const nonStream = sanitizeResponsesApiResponse(chatBody(marked)) as Rec;
check(
  "non-streamed: input_tokens holds the whole context",
  nonStream.usage?.input_tokens === 714_029 && nonStream.usage?.total_tokens === 714_164,
  JSON.stringify(nonStream.usage)
);
check(
  "non-streamed: no marker in the answer",
  !JSON.stringify(nonStream).includes("cache_creation_in_prompt")
);
const nonStreamPlain = sanitizeResponsesApiResponse(chatBody(unmarked)) as Rec;
check(
  "non-streamed without the marker: input as before",
  nonStreamPlain.usage?.input_tokens === 910
);
const markerTrue = sanitizeResponsesApiResponse(
  chatBody({
    prompt_tokens: 5,
    completion_tokens: 1,
    prompt_tokens_details: { cache_creation_tokens: 2, cache_creation_in_prompt: true },
  })
) as Rec;
check(
  "a marker saying the write is inside adds nothing and is not shown",
  markerTrue.usage?.input_tokens === 5 &&
    !JSON.stringify(markerTrue).includes("cache_creation_in_prompt")
);

// Billing reads the folded usage consistently: the write is priced once, not as plain input.
const ex = extractUsageFromResponse({ object: "response", usage: out }, "openai") as Rec;
check(
  "the extractor sees prompt = whole context and the write",
  ex.prompt_tokens === 714_029 && ex.cache_creation_input_tokens === 713_119
);

process.stdout.write(failed ? `\n${failed} check(s) FAILED\n` : "\nAll checks passed\n");
process.exit(failed ? 1 : 0);
