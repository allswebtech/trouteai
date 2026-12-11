// ChatGPT Web: a turn that fails inside ChatGPT's page ends the answer as an error, never as a
// normal finish_reason "stop" (a Claude client would read end_turn on a failed answer). The turn
// runs in the logged-in browser page; the stand-in session below plays that page: its stream
// fails, its read breaks, or it shows the whole answer. The real turn runner and executor run.
// A normal answer still ends with finish_reason "stop", [DONE], and end_turn for a Claude client.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-cgpt-stream-error.mts
const { ChatGptWebExecutor } = await import("../../open-sse/executors/chatgpt-web.ts");
const { CHATGPT_WEB_PAGE_URL } = await import("../../open-sse/utils/chatgptWebExecutorAdapter.ts");
const { openaiToClaudeResponse, flushTruncatedClaudeStream } =
  await import("../../open-sse/translator/response/openai-to-claude.ts");
const { initState } = await import("../../open-sse/translator/index.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const STORAGE_STATE = JSON.stringify({
  cookies: [
    {
      name: "__Secure-next-auth.session-token",
      value: "made-up-" + "session-cookie",
      domain: ".chatgpt.com",
      path: "/",
      expires: -1,
      httpOnly: true,
      secure: true,
      sameSite: "Lax",
    },
  ],
  origins: [],
});

type Handlers = { onError(error: Error): void };
type Page = "stream-error" | "broken-read" | "answer";

// The stand-in for ChatGPT's page, on the composer path the runner prefers.
function session(page: Page) {
  let handlers: Handlers | null = null;
  return {
    url: () => CHATGPT_WEB_PAGE_URL,
    async start(h: Handlers) {
      handlers = h;
      return async () => {};
    },
    async submitPrompt() {},
    async submitPromptViaComposer() {
      if (page === "broken-read") throw new Error("made-up connection reset");
    },
    async awaitRenderedAssistantText() {
      if (page === "answer") return "A whole answer.";
      // The page's own stream fails after part of the answer was shown.
      handlers?.onError(new Error("Something went wrong upstream"));
      return "Half of an ans";
    },
  };
}

async function run(page: Page, stream: boolean) {
  let turns = 0;
  const executor = new ChatGptWebExecutor({
    createSession: async () => {
      turns++;
      return session(page) as never;
    },
  });
  // An executor answers with a bare Response or with { response, ... } (normalizeExecutorResult).
  const result = await executor.execute({
    model: "gpt-5.5",
    body: { messages: [{ role: "user", content: "hello" }] },
    stream,
    credentials: { apiKey: STORAGE_STATE, connectionId: "conn-example" },
    signal: new AbortController().signal,
    log: null,
    clientHeaders: {},
  } as never);
  const response = result instanceof Response ? result : result.response;
  const text = await response.text();
  const chunks = stream
    ? text
        .split("\n\n")
        .map((frame) => frame.replace(/^data: /, "").trim())
        .filter((data) => data && data !== "[DONE]")
        .map((data) => JSON.parse(data))
    : [];
  const state = initState("claude") as Record<string, unknown>;
  const claudeEvents: Array<Record<string, unknown>> = [];
  for (const chunk of chunks) {
    for (const item of openaiToClaudeResponse(chunk, state) || []) claudeEvents.push(item);
  }
  if (chunks.length > 0) {
    for (const item of openaiToClaudeResponse(null, state) || []) claudeEvents.push(item);
    if (!state.upstreamError) {
      for (const item of flushTruncatedClaudeStream(state) || []) claudeEvents.push(item);
    }
  }
  const stopReasons = claudeEvents
    .filter((e) => e.type === "message_delta")
    .map((e) => (e.delta as Record<string, unknown>)?.stop_reason);
  const finishes = chunks.map((c) => c.choices?.[0]?.finish_reason).filter(Boolean);
  const content = chunks.map((c) => c.choices?.[0]?.delta?.content ?? "").join("");
  return { status: response.status, text, content, finishes, stopReasons, turns };
}

for (const stream of [true, false]) {
  const mode = stream ? "streamed" : "not streamed";
  for (const [page, reason] of [
    ["stream-error", "first-party browser session failed"],
    ["broken-read", "made-up connection reset"],
  ] as const) {
    const r = await run(page, stream);
    check(
      `${page} (${mode}): the answer is an error status`,
      r.status >= 400,
      `status ${r.status}`
    );
    check(
      `${page} (${mode}): the error keeps its reason`,
      r.text.includes(reason),
      r.text.slice(0, 160)
    );
    check(
      `${page} (${mode}): no finish_reason stop and no answer text`,
      !r.text.includes('"finish_reason":"stop"') && !r.text.includes("Half of an ans"),
      r.text.slice(0, 160)
    );
    check(
      `${page} (${mode}): a Claude client gets no end_turn`,
      !r.stopReasons.includes("end_turn"),
      JSON.stringify(r.stopReasons)
    );
    check(`${page} (${mode}): the turn is not retried`, r.turns === 1, `${r.turns} turns`);
  }
}

{
  const r = await run("answer", true);
  check("normal answer (streamed): content streamed", r.content === "A whole answer.", r.content);
  check("normal answer (streamed): ends with finish_reason stop", r.finishes.at(-1) === "stop");
  check("normal answer (streamed): no error chunk", !r.text.includes('"error"'));
  check("normal answer (streamed): ends with [DONE]", r.text.trimEnd().endsWith("data: [DONE]"));
  check(
    "normal answer (streamed): a Claude client gets end_turn",
    r.stopReasons.includes("end_turn")
  );
}
{
  const r = await run("answer", false);
  const body = JSON.parse(r.text) as { choices?: Array<Record<string, any>> };
  check("normal answer (not streamed): 200", r.status === 200, `status ${r.status}`);
  check(
    "normal answer (not streamed): the text and finish_reason stop",
    body.choices?.[0]?.message?.content === "A whole answer." &&
      body.choices?.[0]?.finish_reason === "stop",
    r.text.slice(0, 160)
  );
}

console.log(failed === 0 ? "cgpt stream error: all passed" : `cgpt stream error: ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
