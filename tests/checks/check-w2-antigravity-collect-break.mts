// Antigravity, a client without streaming: when the upstream stream breaks in the middle of the
// answer, the collected answer is an error. Before, the half answer came back as 200 with
// finish_reason "stop", so a client took it for a whole answer. A whole stream still comes
// back as before.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-antigravity-collect-break.mts
const { AntigravityExecutor } = await import("../../open-sse/executors/antigravity.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const frame = (text: string, finishReason?: string) =>
  `data: ${JSON.stringify({
    response: {
      candidates: [{ content: { parts: [{ text }] }, ...(finishReason ? { finishReason } : {}) }],
    },
  })}\n\n`;

function upstream(frames: string[], breakAfter: boolean): Response {
  let index = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < frames.length) {
        controller.enqueue(new TextEncoder().encode(frames[index++]));
        return;
      }
      if (breakAfter) controller.error(new Error("made-up connection reset"));
      else controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

async function collect(response: Response) {
  const executor = new AntigravityExecutor();
  const result = await executor.collectStreamToResponse(
    response,
    "gemini-example",
    "https://example.invalid/v1internal:streamGenerateContent?alt=sse",
    {},
    {},
    null,
    null
  );
  const text = await result.response.text();
  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: result.response.status, json, text };
}

{
  const { status, json, text } = await collect(upstream([frame("Half of an ans")], true));
  const choice = (json?.choices as Array<Record<string, unknown>> | undefined)?.[0];
  check("broken stream: not answered as 200", status !== 200, `status ${status}`);
  check(
    "broken stream: no finish_reason stop",
    choice?.finish_reason !== "stop",
    String(choice?.finish_reason)
  );
  check("broken stream: an error body", !!(json?.error as Record<string, unknown>)?.message, text);
}

{
  const { status, json } = await collect(
    upstream([frame("A whole "), frame("answer.", "STOP")], false)
  );
  const choice = (json?.choices as Array<Record<string, unknown>> | undefined)?.[0];
  const message = choice?.message as Record<string, unknown> | undefined;
  check("whole stream: status 200", status === 200, `status ${status}`);
  check("whole stream: content kept", message?.content === "A whole answer.");
  check("whole stream: finish_reason stop", choice?.finish_reason === "stop");
}

console.log(
  failed === 0
    ? "antigravity collect break: all passed"
    : `antigravity collect break: ${failed} failed`
);
process.exit(failed === 0 ? 0 : 1);
