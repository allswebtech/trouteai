// A forced-streaming upstream can answer a non-streaming client with one complete JSON
// document (chat completion, Responses object, Claude message or structured error) behind a
// text/event-stream content type, sometimes with a trailing `data: [DONE]`. The buffered-SSE
// parser finds no frames, so without this the request failed as invalid_sse. Only an exact,
// recognised JSON document is read back; truncated JSON, trailing garbage, unknown objects and
// bare stream chunks must return null so the caller keeps its invalid-SSE failure.
// Fake data only; no network.
//   sh tests/checks/run.sh check-stream-nonstream-json-doc.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { parseJsonDocumentBehindEventStream } = await import(
  "../../open-sse/handlers/chatCore/nonStreamingJsonDocument.ts"
);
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
  check("chat.completion → ok, openai", !!r && r.format === FORMATS.OPENAI);
}
{
  // Trailing `data: [DONE]` glued after the closing brace is tolerated.
  const r = parseJsonDocumentBehindEventStream(
    `${chatCompletion}\ndata: [DONE]\n`,
    FORMATS.OPENAI
  );
  check("chat.completion + trailing [DONE] → ok", !!r && r.format === FORMATS.OPENAI);
}
{
  const r = parseJsonDocumentBehindEventStream(responsesDoc, FORMATS.OPENAI_RESPONSES);
  check("responses object → ok, openai-responses", !!r && r.format === FORMATS.OPENAI_RESPONSES);
}
{
  const r = parseJsonDocumentBehindEventStream(claudeMessage, FORMATS.CLAUDE);
  check("claude message → ok, claude", !!r && r.format === FORMATS.CLAUDE);
}
{
  // Document format differs from the requested (target) format: the document's own format wins.
  const r = parseJsonDocumentBehindEventStream(claudeMessage, FORMATS.OPENAI);
  check("claude doc under openai target → labelled claude", !!r && r.format === FORMATS.CLAUDE);
}
{
  const r = parseJsonDocumentBehindEventStream(errorEnvelope, FORMATS.OPENAI);
  check("structured error → ok, keeps target format", !!r && r.format === FORMATS.OPENAI);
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

process.stdout.write(failed === 0 ? "PASS  all\n" : `FAIL  ${failed} case(s)\n`);
process.exit(failed === 0 ? 0 : 1);
