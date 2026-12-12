// The Ollama chat route (/api/chat) turns the chat handler's answer into Ollama's format with
// transformToOllama (open-sse/utils/ollamaTransform.ts). It read every answer as an event stream:
// an error answer (a refused key, a rate limit) became a 200 with an empty message, so the client
// never learnt of the error, and the answer to `stream: false` (one JSON completion) lost its
// text. An error now keeps its status, headers and body; a JSON completion becomes one Ollama
// object with its text. A streamed answer ends with exactly one done line, as Ollama's own stream
// does (the one that carries the tool calls when there are any).
// Fake answers only; no server, no network. Run from the repository root:
//   sh tests/checks/run.sh check-w2-ollama-answers.mts
import { transformToOllama } from "../../open-sse/utils/ollamaTransform.ts";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

const sse = (events: unknown[]) =>
  new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n", {
    headers: { "Content-Type": "text/event-stream" },
  });
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
const line = (o: unknown) => JSON.stringify(o) + "\n";
const doneLine = line({ model: "m", message: { role: "assistant", content: "" }, done: true });

// A streamed answer: the same lines as before.
{
  const res = transformToOllama(
    sse([
      { choices: [{ index: 0, delta: { role: "assistant", content: "Hello" } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    ]),
    "m"
  );
  const text = await res.text();
  const want =
    line({ model: "m", message: { role: "assistant", content: "Hello" }, done: false }) +
    doneLine;
  check(
    "a streamed text answer: its text, then one done line",
    res.status === 200 &&
      res.headers.get("content-type") === "application/x-ndjson" &&
      text === want,
    `${res.status} ${JSON.stringify(text)}`
  );
}
{
  const res = transformToOllama(
    sse([
      {
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                { index: 0, id: "call_1", function: { name: "get", arguments: '{"a":' } },
              ],
            },
          },
        ],
      },
      {
        choices: [
          { index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "1}" } }] } },
        ],
      },
      { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
    ]),
    "m"
  );
  const text = await res.text();
  const want =
    line({
      model: "m",
      message: {
        role: "assistant",
        content: "",
        tool_calls: [{ function: { name: "get", arguments: { a: 1 } } }],
      },
      done: true,
    });
  check(
    "a streamed tool call: one done line that carries the call",
    res.status === 200 && text === want,
    JSON.stringify(text)
  );
}

// An error answer keeps its status, its headers and its body.
{
  const body = {
    error: { message: "Invalid API key", type: "authentication_error", code: "invalid_api_key" },
  };
  const res = transformToOllama(json(401, body), "m");
  const text = await res.text();
  check(
    "a refused key: the Ollama answer is a 401 with the error",
    res.status === 401 && text === JSON.stringify(body),
    `${res.status} ${JSON.stringify(text)}`
  );
}
{
  const res = transformToOllama(
    json(429, { error: { message: "Rate limited" } }, { "Retry-After": "30" }),
    "m"
  );
  await res.text();
  check(
    "a rate limit: the Ollama answer is a 429 with its Retry-After",
    res.status === 429 && res.headers.get("retry-after") === "30",
    `${res.status} retry-after ${res.headers.get("retry-after")}`
  );
}

// An answer to stream: false (one JSON completion) becomes one Ollama object with its text.
{
  const res = transformToOllama(
    json(200, {
      id: "c1",
      object: "chat.completion",
      choices: [
        { index: 0, message: { role: "assistant", content: "Hello" }, finish_reason: "stop" },
      ],
    }),
    "m"
  );
  const text = await res.text();
  check(
    "a JSON completion: one Ollama object with its text and done",
    res.status === 200 &&
      text ===
        JSON.stringify({
          model: "m",
          message: { role: "assistant", content: "Hello" },
          done: true,
        }),
    JSON.stringify(text)
  );
}
{
  const res = transformToOllama(
    json(200, {
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              { id: "call_1", type: "function", function: { name: "get", arguments: '{"a":1}' } },
            ],
          },
          finish_reason: "tool_calls",
        },
      ],
    }),
    "m"
  );
  const text = await res.text();
  check(
    "a JSON completion with a tool call: Ollama tool_calls with object arguments",
    text ===
      JSON.stringify({
        model: "m",
        message: {
          role: "assistant",
          content: "",
          tool_calls: [{ function: { name: "get", arguments: { a: 1 } } }],
        },
        done: true,
      }),
    JSON.stringify(text)
  );
}

// A failure after the stream started comes as an `error` chunk (contextOverflowError.ts
// inbandStreamErrorFrame and contextOverflowStreamFrame). The Ollama answer carries Ollama's
// error line, so the client does not take the cut answer for a whole one.
const rawSse = (text: string) =>
  new Response(text, { headers: { "Content-Type": "text/event-stream" } });
const errorLines = (text: string) =>
  text
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .filter((o) => typeof o.error === "string")
    .map((o) => o.error);
{
  const half = { choices: [{ index: 0, delta: { content: "Half" } }] };
  const failure = {
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta: {}, finish_reason: "error" }],
    error: { message: "Upstream stream failed", type: "server_error", code: "server_error" },
  };
  const res = transformToOllama(
    rawSse(`data: ${JSON.stringify(half)}\n\ndata: ${JSON.stringify(failure)}\n\ndata: [DONE]\n\n`),
    "m"
  );
  const text = await res.text();
  const errors = errorLines(text);
  check(
    "a stream that fails after its start: the text so far, then the error line",
    text.startsWith(
      line({ model: "m", message: { role: "assistant", content: "Half" }, done: false })
    ) &&
      errors.length === 1 &&
      errors[0] === "Upstream stream failed" &&
      !text.includes('"done":true'),
    JSON.stringify(text)
  );
}
{
  const overflow = {
    error: {
      message: "prompt is too long",
      type: "invalid_request_error",
      code: "context_length_exceeded",
    },
  };
  const res = transformToOllama(rawSse(`data: ${JSON.stringify(overflow)}\n\n`), "m");
  const errors = errorLines(await res.text());
  check(
    "a context overflow inside the stream: the error line",
    errors.length === 1 && errors[0] === "prompt is too long",
    JSON.stringify(errors)
  );
}

// A completion with reasoning keeps it as Ollama's thinking; a body that is not JSON is an empty answer.
{
  const res = transformToOllama(
    json(200, {
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "Hi", reasoning_content: "Think" },
          finish_reason: "stop",
        },
      ],
    }),
    "m"
  );
  const o = JSON.parse(await res.text());
  check(
    "a JSON completion with reasoning: thinking next to the text",
    o.message.content === "Hi" && o.message.thinking === "Think" && o.done === true,
    JSON.stringify(o)
  );
}
{
  const res = transformToOllama(
    new Response("not json", { headers: { "Content-Type": "application/json" } }),
    "m"
  );
  const text = await res.text();
  check(
    "a malformed JSON body: one empty Ollama object",
    text === JSON.stringify({ model: "m", message: { role: "assistant", content: "" }, done: true }),
    JSON.stringify(text)
  );
}
{
  const res = transformToOllama(
    json(200, {
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: "",
            tool_calls: [{ function: { name: "get", arguments: '{"a":' } }],
          },
        },
      ],
    }),
    "m"
  );
  const o = JSON.parse(await res.text());
  check(
    "a JSON completion with cut tool arguments: an empty arguments object, no throw",
    JSON.stringify(o.message.tool_calls) === JSON.stringify([{ function: { name: "get", arguments: {} } }]),
    JSON.stringify(o)
  );
}

if (failed) process.exitCode = 1;
