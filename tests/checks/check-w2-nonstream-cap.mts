// Non-streaming answers: the byte cap holds for a plain JSON body sent without Content-Length
// (chunked), not only for one that declares its size or for an SSE body. Before, such a body was
// read whole with response.text(), however large. Bodies under the cap read as before.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-nonstream-cap.mts
process.on("warning", () => {});

const { readNonStreamingResponseBody, NonStreamingResponseTooLargeError } =
  await import("../../open-sse/handlers/chatCore/nonStreamingResponseBody.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const CAP = 1024;

// A body that keeps sending 256-byte chunks and counts how many were pulled.
function endless(type: string) {
  let pulled = 0;
  const chunk = new TextEncoder().encode("x".repeat(256));
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled++;
      if (pulled > 200) {
        controller.close();
        return;
      }
      controller.enqueue(chunk);
    },
  });
  const res = new Response(body, { headers: { "content-type": type } });
  return { res, pulledCount: () => pulled };
}

for (const [label, type, upstreamStream] of [
  ["JSON body, no Content-Length", "application/json", false],
  ["JSON body when the upstream was asked to stream", "application/json", true],
  ["SSE body", "text/event-stream", true],
] as Array<[string, string, boolean]>) {
  const { res, pulledCount } = endless(type);
  let error: unknown = null;
  let length = -1;
  try {
    length = (await readNonStreamingResponseBody(res, type, upstreamStream, CAP)).length;
  } catch (err) {
    error = err;
  }
  check(
    `${label}: past the cap it fails as too large`,
    error instanceof NonStreamingResponseTooLargeError,
    error ? String(error) : `read ${length} chars, pulled ${pulledCount()} chunks`
  );
  check(
    `${label}: reading stops near the cap`,
    pulledCount() <= 10,
    `pulled ${pulledCount()} chunks`
  );
}

{
  const text = JSON.stringify({ id: "small", choices: [{ message: { content: "é ok" } }] });
  const res = new Response(new TextEncoder().encode(text), {
    headers: { "content-type": "application/json" },
  });
  const read = await readNonStreamingResponseBody(res, "application/json", false, CAP);
  check("a JSON body under the cap reads unchanged", read === text, read);
}

{
  // Multi-byte characters split across chunks still decode.
  const bytes = new TextEncoder().encode('{"t":"äöü€"}');
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const b of bytes) controller.enqueue(new Uint8Array([b]));
      controller.close();
    },
  });
  const res = new Response(body, { headers: { "content-type": "application/json" } });
  const read = await readNonStreamingResponseBody(res, "application/json", false, CAP);
  check("a body sent byte by byte decodes whole", read === '{"t":"äöü€"}', read);
}

{
  const res = new Response("x".repeat(10), {
    headers: { "content-type": "application/json", "content-length": String(CAP + 1) },
  });
  let error: unknown = null;
  try {
    await readNonStreamingResponseBody(res, "application/json", false, CAP);
  } catch (err) {
    error = err;
  }
  check(
    "a declared size above the cap still fails before reading",
    error instanceof NonStreamingResponseTooLargeError
  );
}

console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
