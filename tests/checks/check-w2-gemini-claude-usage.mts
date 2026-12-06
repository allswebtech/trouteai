// The direct Gemini -> Claude stream writer (open-sse/translator/response/gemini-to-claude.ts):
// Gemini's promptTokenCount holds the cached part (cachedContentTokenCount), while the Messages
// API's input_tokens leaves the cache reads out. A Claude client (Claude Code through a Gemini or
// Antigravity model) gets the same figures streamed as it gets without a stream. No network: the
// translators are called directly. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-gemini-claude-usage.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { translateResponse, initState, initTranslators } =
  await import("../../open-sse/translator/index.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");
const { translateNonStreamingResponse } =
  await import("../../open-sse/handlers/responseTranslator.ts");
await initTranslators();

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

const candidate = (text: string, finishReason?: string) => ({
  content: { role: "model", parts: [{ text }] },
  ...(finishReason ? { finishReason } : {}),
  index: 0,
});

function streamed(format: string, usageMetadata: Record<string, unknown>) {
  const state: any = initState(FORMATS.CLAUDE);
  const wrap = (body: Record<string, unknown>) =>
    format === FORMATS.ANTIGRAVITY ? { response: body } : body;
  const events: any[] = [];
  events.push(
    ...translateResponse(
      format,
      FORMATS.CLAUDE,
      wrap({ candidates: [candidate("Hel")], modelVersion: "gemini-fake", responseId: "r1" }),
      state
    )
  );
  events.push(
    ...translateResponse(
      format,
      FORMATS.CLAUDE,
      wrap({ candidates: [candidate("lo", "STOP")], usageMetadata, modelVersion: "gemini-fake" }),
      state
    )
  );
  return events.find((e) => e.type === "message_delta")?.usage;
}

function whole(usageMetadata: Record<string, unknown>) {
  const body = {
    candidates: [candidate("Hello", "STOP")],
    usageMetadata,
    modelVersion: "gemini-fake",
    responseId: "r1",
  };
  return (translateNonStreamingResponse(body, FORMATS.GEMINI, FORMATS.CLAUDE) as any)?.usage;
}

const CACHED = {
  promptTokenCount: 1000,
  cachedContentTokenCount: 800,
  candidatesTokenCount: 10,
  totalTokenCount: 1010,
};

for (const format of [FORMATS.GEMINI, FORMATS.ANTIGRAVITY]) {
  const u = streamed(format, CACHED);
  check(
    `${format} stream with 800 of 1000 prompt tokens cached: input_tokens 200, cache_read 800`,
    u?.input_tokens === 200 && u?.cache_read_input_tokens === 800 && u?.output_tokens === 10,
    JSON.stringify(u)
  );
}
{
  const s = streamed(FORMATS.GEMINI, CACHED);
  const w = whole(CACHED);
  check(
    "streamed and not streamed: the same input and cache figures",
    s?.input_tokens === w?.input_tokens &&
      s?.cache_read_input_tokens === w?.cache_read_input_tokens,
    `stream ${JSON.stringify(s)}, whole ${JSON.stringify(w)}`
  );
}

// Unchanged: no cache named, thinking tokens counted as output.
{
  const u = streamed(FORMATS.GEMINI, {
    promptTokenCount: 7,
    candidatesTokenCount: 3,
    thoughtsTokenCount: 4,
    totalTokenCount: 14,
  });
  check(
    "no cache named: input_tokens is promptTokenCount, cache_read null, output holds the thinking",
    u?.input_tokens === 7 && u?.cache_read_input_tokens === null && u?.output_tokens === 7,
    JSON.stringify(u)
  );
}
{
  const u = streamed(FORMATS.GEMINI, {
    promptTokenCount: 50,
    cachedContentTokenCount: 0,
    candidatesTokenCount: 2,
    totalTokenCount: 52,
  });
  check(
    "a cached count of 0: input_tokens 50, cache_read 0",
    u?.input_tokens === 50 && u?.cache_read_input_tokens === 0,
    JSON.stringify(u)
  );
}

process.stdout.write(failed ? `${failed} failed\n` : "all passed\n");
process.exit(failed ? 1 : 0);
