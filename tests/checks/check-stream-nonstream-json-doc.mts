// A forced-streaming upstream can answer a non-streaming client with one complete JSON
// document (chat completion, Responses object or Claude message) behind a text/event-stream
// content type, sometimes with a trailing `data: [DONE]`. The buffered-SSE parser finds no
// frames, so without this the request failed as invalid_sse. Only an exact, recognised JSON
// document is read back as an answer. A bare error envelope must stay a failure (invalid_sse,
// so a combo falls back) carrying the upstream's sanitized message; truncated JSON, trailing
// garbage, unknown objects and bare stream chunks must return null.
// Fake data only; no network.
//   sh tests/checks/run.sh check-stream-nonstream-json-doc.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { parseJsonDocumentBehindEventStream } =
  await import("../../open-sse/handlers/chatCore/nonStreamingJsonDocument.ts");
const { parseNonStreamingResponseBody } =
  await import("../../open-sse/handlers/chatCore/nonStreamingResponseParse.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

const chatCompletion = JSON.stringify({
  object: "chat.completion",
  choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
});
const responsesDoc = JSON.stringify({
  object: "response",
  status: "completed",
  output: [{ type: "message", content: [{ type: "output_text", text: "hi" }] }],
});
const claudeMessage = JSON.stringify({
  type: "message",
  role: "assistant",
  content: [{ type: "text", text: "hi" }],
  stop_reason: "end_turn",
});
const errorEnvelope = JSON.stringify({
  error: { type: "invalid_request_error", message: "bad request" },
});

// ── Recognised documents parse back, with the right format label ──
{
  const r = parseJsonDocumentBehindEventStream(chatCompletion, FORMATS.OPENAI);
  check(
    "chat.completion → document, openai",
    r?.kind === "document" && r.format === FORMATS.OPENAI
  );
}
{
  // Trailing `data: [DONE]` glued after the closing brace is tolerated.
  const r = parseJsonDocumentBehindEventStream(`${chatCompletion}\ndata: [DONE]\n`, FORMATS.OPENAI);
  check(
    "chat.completion + trailing [DONE] → document",
    r?.kind === "document" && r.format === FORMATS.OPENAI
  );
}
{
  const r = parseJsonDocumentBehindEventStream(responsesDoc, FORMATS.OPENAI_RESPONSES);
  check(
    "responses object → document, openai-responses",
    r?.kind === "document" && r.format === FORMATS.OPENAI_RESPONSES
  );
}
{
  const r = parseJsonDocumentBehindEventStream(claudeMessage, FORMATS.CLAUDE);
  check("claude message → document, claude", r?.kind === "document" && r.format === FORMATS.CLAUDE);
}
{
  // Document format differs from the requested (target) format: the document's own format wins.
  const r = parseJsonDocumentBehindEventStream(claudeMessage, FORMATS.OPENAI);
  check(
    "claude doc under openai target → labelled claude",
    r?.kind === "document" && r.format === FORMATS.CLAUDE
  );
}
{
  const r = parseJsonDocumentBehindEventStream(errorEnvelope, FORMATS.OPENAI);
  check(
    "error envelope → error with its message",
    r?.kind === "error" && r.message === "bad request",
    JSON.stringify(r)
  );
}
{
  const r = parseJsonDocumentBehindEventStream('{"error":"quota exceeded"}', FORMATS.OPENAI);
  check("string error → error", r?.kind === "error" && r.message === "quota exceeded");
}
{
  // No message field: the error object itself is the message (sanitized, first line only).
  const r = parseJsonDocumentBehindEventStream('{"error":{"code":429}}', FORMATS.OPENAI);
  check("error without message → error", r?.kind === "error" && r.message.includes("429"));
}
{
  // An absolute path in the upstream text never reaches the client.
  const r = parseJsonDocumentBehindEventStream(
    '{"error":{"message":"failed at /srv/app/secret/worker.js line 3"}}',
    FORMATS.OPENAI
  );
  check(
    "error message is sanitized",
    r?.kind === "error" && !r.message.includes("/srv/app"),
    r?.kind === "error" ? r.message : ""
  );
}

// ── Not exactly one recognised document → null (caller keeps invalid_sse) ──
check("empty body → null", parseJsonDocumentBehindEventStream("", FORMATS.OPENAI) === null);
check(
  "whitespace only → null",
  parseJsonDocumentBehindEventStream("   \n  ", FORMATS.OPENAI) === null
);
check(
  "truncated JSON → null",
  parseJsonDocumentBehindEventStream('{"object":"chat.completion","choi', FORMATS.OPENAI) === null
);
check(
  "trailing garbage after doc → null",
  parseJsonDocumentBehindEventStream(`${chatCompletion} trailing`, FORMATS.OPENAI) === null
);
check(
  "unknown object (no known shape, no error) → null",
  parseJsonDocumentBehindEventStream('{"hello":"world"}', FORMATS.OPENAI) === null
);
check(
  "bare stream chunk (data: frame) → null",
  parseJsonDocumentBehindEventStream('data: {"choices":[]}\n\n', FORMATS.OPENAI) === null
);
check(
  "JSON array (not an object) → null",
  parseJsonDocumentBehindEventStream("[1,2,3]", FORMATS.OPENAI) === null
);
check(
  "empty error object → null",
  parseJsonDocumentBehindEventStream('{"error":{}}', FORMATS.OPENAI) === null
);
check(
  "openai choices without a message → null",
  parseJsonDocumentBehindEventStream('{"choices":[{"delta":{}}]}', FORMATS.OPENAI) === null
);

// ── End to end through the non-streaming parser (text/event-stream, stream=false) ──
const parseAs = (body: string) =>
  parseNonStreamingResponseBody({
    providerResponse: new Response(body, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    }),
    upstreamStream: false,
    providerHeaders: {},
    finalBody: { stream: false },
    targetFormat: FORMATS.OPENAI,
    model: "test-model",
    provider: "openai-compatible-test",
    log: null,
  });
{
  const r = await parseAs(`${chatCompletion}\ndata: [DONE]\n`);
  check("e2e: whole chat.completion → ok", r.kind === "ok", r.kind);
}
{
  // The error envelope must stay a failure so the attempt is not recorded as a success and a
  // combo moves to its next target.
  const r = await parseAs(errorEnvelope);
  check(
    "e2e: error envelope → invalid_sse with upstream message",
    r.kind === "invalid_sse" && r.message === "bad request",
    JSON.stringify({ kind: r.kind, message: "message" in r ? r.message : "" })
  );
}
{
  const r = await parseAs('{"hello":"world"}');
  check(
    "e2e: unknown object → invalid_sse generic",
    r.kind === "invalid_sse" && r.message === "Invalid SSE response for non-streaming request"
  );
}

process.stdout.write(failed === 0 ? "PASS  all\n" : `FAIL  ${failed} case(s)\n`);
process.exit(failed === 0 ? 0 : 1);
