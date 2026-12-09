// When a Claude passthrough stream opens its message lifecycle but ends with no content and no
// finish reason, the gateway injects an in-band error frame so the client retries instead of
// seeing a silent empty 200. That frame is emitted in Anthropic Messages format, so its error
// must carry an Anthropic error type ("api_error" for the 502), not the OpenAI-style
// "server_error" — otherwise Claude clients cannot classify it. Fake data only; no network.
//   sh tests/checks/run.sh check-stream-claude-empty-error-type.mts
import { createPassthroughStreamWithLogger } from "../../open-sse/utils/stream.ts";

for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

const enc = new TextEncoder();
const ev = (type: string, data: Record<string, unknown>) =>
  enc.encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);

const START = {
  message: {
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude-sonnet-4-6",
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 3, output_tokens: 0 },
  },
};

// The error path aborts the stream, so the error frame bytes are not readable from the piped
// output. The converted-chunk logger receives every emitted frame, so capture it there.
const converted: string[] = [];
const reqLogger = {
  appendConvertedChunk: (s: string) => {
    converted.push(s);
  },
} as never;

const source = new ReadableStream<Uint8Array>({
  start(c) {
    c.enqueue(ev("message_start", START));
    c.enqueue(ev("message_stop", {}));
    c.close();
  },
});

let failure: { code?: string } | null = null;
const stream = createPassthroughStreamWithLogger(
  "anthropic",
  reqLogger,
  null,
  "claude-sonnet-4-6",
  "conn-1",
  { messages: [{ role: "user", content: "hi" }] },
  null,
  null,
  (p) => {
    failure = p as { code?: string };
  },
  "claude"
);

try {
  await new Response(source.pipeThrough(stream as never)).text();
} catch {
  // the in-band error aborts the stream after the frame was emitted
}

check("empty-no-finish surfaces the in-band error", (failure as { code?: string } | null)?.code === "empty_response");

const errorFrame = converted.find((c) => /event:\s*error/.test(c)) || "";
let parsedType: string | undefined;
const m = errorFrame.match(/data:\s*(\{.*\})/);
if (m) {
  try {
    parsedType = (JSON.parse(m[1]) as { error?: { type?: string } }).error?.type;
  } catch {
    parsedType = undefined;
  }
}

check("an error frame was emitted", errorFrame.length > 0, errorFrame.slice(0, 80));
check(
  "the Claude error type is an Anthropic type (api_error)",
  parsedType === "api_error",
  `type=${parsedType ?? "none"}`
);
check(
  "the Claude error type is not the OpenAI-style server_error",
  parsedType !== "server_error",
  `type=${parsedType ?? "none"}`
);

process.stdout.write(failed === 0 ? "PASS  all\n" : `FAIL  ${failed} case(s)\n`);
process.exit(failed === 0 ? 0 : 1);
