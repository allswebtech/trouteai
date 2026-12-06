// Streaming request answered with a plain JSON body: the body is turned into SSE after it is read
// whole. That read had no byte cap, so a chunked JSON body without Content-Length was held in
// memory however large it grew. It now stops at the same cap as a non-streaming answer
// (TROUTEAI_MAX_NONSTREAMING_RESPONSE_BYTES, 64 MB by default). Bodies under the cap convert as
// before, and an SSE body sent as application/json still passes through as a stream.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-json-to-sse-cap.mts
process.on("warning", () => {});
process.env.TROUTEAI_MAX_NONSTREAMING_RESPONSE_BYTES = "8192";

const { maybeConvertJsonBodyToSse } =
  await import("../../open-sse/handlers/chatCore/jsonBodyToSse.ts");
const { NonStreamingResponseTooLargeError } =
  await import("../../open-sse/handlers/chatCore/nonStreamingResponseBody.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const ctx = { log: null, provider: "p", model: "m" };
const json = (body: BodyInit) =>
  new Response(body, { status: 200, headers: { "content-type": "application/json" } });

{
  // A JSON body that keeps sending 1 KB chunks (no Content-Length) and counts the pulls.
  let pulled = 0;
  const chunk = new TextEncoder().encode(" ".repeat(1024));
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"choices":[{"message":{"content":"'));
    },
    pull(controller) {
      pulled++;
      if (pulled > 200) {
        controller.close();
        return;
      }
      controller.enqueue(chunk);
    },
  });
  let error: unknown = null;
  let length = -1;
  try {
    const res = await maybeConvertJsonBodyToSse(json(body), ctx);
    length = (await res.text()).length;
  } catch (err) {
    error = err;
  }
  check(
    "a chunked JSON body past the cap fails as too large",
    error instanceof NonStreamingResponseTooLargeError,
    error ? String(error) : `read ${length} chars, pulled ${pulled} chunks`
  );
  check("reading stops near the cap", pulled <= 20, `pulled ${pulled} chunks`);
}

{
  const completion = {
    id: "chatcmpl-1",
    object: "chat.completion",
    created: 1,
    model: "m",
    choices: [
      { index: 0, message: { role: "assistant", content: "Grün ist gut." }, finish_reason: "stop" },
    ],
  };
  const res = await maybeConvertJsonBodyToSse(json(JSON.stringify(completion)), ctx);
  const text = await res.text();
  check(
    "a chat completion under the cap still converts to SSE",
    res.headers.get("content-type") === "text/event-stream" &&
      text.includes("data: ") &&
      text.includes("Grün ist gut."),
    `type=${res.headers.get("content-type")} text=${text.slice(0, 80)}`
  );
}

{
  const errorBody = JSON.stringify({
    error: { message: "bad key", type: "invalid_request_error" },
  });
  const res = await maybeConvertJsonBodyToSse(json(errorBody), ctx);
  check(
    "a JSON body that is not a completion is kept byte for byte",
    (await res.text()) === errorBody
  );
}

{
  const sse = 'data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n';
  const res = await maybeConvertJsonBodyToSse(json(sse), ctx);
  check(
    "an SSE body labelled application/json still passes through as a stream",
    res.headers.get("content-type") === "text/event-stream" && (await res.text()) === sse
  );
}

console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
