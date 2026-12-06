// Web tool mode (chatgpt-web, perplexity-web, gemini-web): an upstream error answer stays an
// error. Before, a buffered 502 error body was replayed as a 200 stream with empty content and
// finish_reason "stop", so a coding agent (which always sends tools) got an empty end_turn.
// A normal tool-mode answer still comes back as before.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-web-tools-error.mts
const { buildToolModeResponse } = await import("../../open-sse/executors/chatgptWebTools.ts");
const { ChatGptWebExecutor, __resetChatGptWebCachesForTesting } =
  await import("../../open-sse/executors/chatgpt-web.ts");
const { __setTlsFetchOverrideForTesting } =
  await import("../../open-sse/services/chatgptTlsClient.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const tools = [
  {
    type: "function",
    function: { name: "read_file", parameters: { type: "object", properties: {} } },
  },
];
const meta = { cid: "chatcmpl-example", created: 1, model: "gpt-5.5" };
const errorBody = {
  error: { message: "ChatGPT stream error", type: "upstream_error", code: "CHATGPT_ERROR" },
};
const errorResponse = () =>
  new Response(JSON.stringify(errorBody), {
    status: 502,
    headers: { "Content-Type": "application/json" },
  });
const okResponse = (content: string) =>
  new Response(
    JSON.stringify({
      id: "chatcmpl-example",
      object: "chat.completion",
      created: 1,
      model: "gpt-5.5",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content },
          finish_reason: "stop",
          logprobs: null,
        },
      ],
    }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );

for (const stream of [true, false]) {
  const label = stream ? "stream" : "no stream";
  const response = await buildToolModeResponse(errorResponse(), tools, stream, meta);
  const text = await response.text();
  check(
    `${label}: an upstream error keeps its status`,
    response.status === 502,
    `status ${response.status}`
  );
  check(
    `${label}: no finish_reason stop`,
    !text.includes('"finish_reason":"stop"'),
    text.slice(0, 200)
  );
  check(`${label}: the error message stays`, text.includes("ChatGPT stream error"));
}

{
  const response = await buildToolModeResponse(okResponse("A plain answer."), tools, true, meta);
  const text = await response.text();
  check("normal answer (stream): status 200", response.status === 200);
  check("normal answer (stream): content kept", text.includes("A plain answer."));
  check(
    "normal answer (stream): ends with finish_reason stop",
    text.includes('"finish_reason":"stop"')
  );
  check("normal answer (stream): ends with [DONE]", text.trimEnd().endsWith("data: [DONE]"));
}
{
  const response = await buildToolModeResponse(okResponse("A plain answer."), tools, false, meta);
  const json = await response.json();
  check("normal answer (no stream): status 200", response.status === 200);
  check(
    "normal answer (no stream): content kept",
    json?.choices?.[0]?.message?.content === "A plain answer."
  );
}

// The same through the ChatGPT Web executor: an error event in ChatGPT's stream, with tools.
{
  __resetChatGptWebCachesForTesting();
  __setTlsFetchOverrideForTesting(async (url: string) => {
    const reply = (text: string) => ({ status: 200, headers: new Headers(), text, body: null });
    if (url.endsWith("/api/auth/session")) {
      return reply(
        JSON.stringify({
          accessToken: "made-up-" + "access-value",
          expires: new Date(Date.now() + 3_600_000).toISOString(),
          user: { id: "user-example" },
        })
      );
    }
    if (url.endsWith("/backend-api/f/conversation")) {
      return reply(`data: ${JSON.stringify({ error: "Something went wrong upstream" })}\n\n`);
    }
    if (url === "https://chatgpt.com/") return reply("<html></html>");
    return reply("{}");
  });
  const executor = new ChatGptWebExecutor();
  const { response } = await executor.execute({
    model: "gpt-5.5",
    body: { messages: [{ role: "user", content: "hello" }], tools },
    stream: true,
    credentials: { apiKey: "made-up-" + "session-cookie" },
    signal: new AbortController().signal,
    log: null,
    clientHeaders: {},
  } as never);
  const text = await response.text();
  check(
    "executor with tools: the error is not a 200",
    response.status >= 400,
    `status ${response.status}`
  );
  check("executor with tools: no finish_reason stop", !text.includes('"finish_reason":"stop"'));
  __setTlsFetchOverrideForTesting(null);
}

console.log(failed === 0 ? "web tools error: all passed" : `web tools error: ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
