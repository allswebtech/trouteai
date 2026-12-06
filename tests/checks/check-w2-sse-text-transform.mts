// The SSE text transform hands every string of a JSON data line to its processor, treats a data
// line that is not JSON as raw text, and drops a data line that starts like JSON but does not
// parse (with the event line before it), so a broken chunk never reaches the client half-read.
// No server, no network.
import { createSseTextTransform } from "../../src/lib/sseTextTransform.ts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

async function run(input: string): Promise<string> {
  const transform = createSseTextTransform((text) => `<${text}>`);
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(input));
      controller.close();
    },
  });
  const reader = source.pipeThrough(transform).getReader();
  const decoder = new TextDecoder();
  let out = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    out += decoder.decode(value, { stream: true });
  }
  return out + decoder.decode();
}

const json = await run('data: {"choices":[{"index":0,"delta":{"content":"hi"}}]}\n\n');
check(
  "a JSON data line has its text processed",
  json.includes('"content":"<hi>"'),
  JSON.stringify(json)
);

const raw = await run("data: hello\n\n");
check(
  "a data line that is not JSON is processed as raw text",
  raw === "data: <hello>\n\n",
  JSON.stringify(raw)
);

const brokenObject = await run('event: delta\ndata: {"broken":\n\n');
check(
  "a data line that starts like an object but does not parse is dropped with its event line",
  brokenObject === "\n",
  JSON.stringify(brokenObject)
);

const brokenArray = await run("data: [not json\n\n");
check(
  "a data line that starts like an array but does not parse is dropped",
  brokenArray === "\n",
  JSON.stringify(brokenArray)
);

const after = await run(
  'data: {"broken":\ndata: {"choices":[{"index":0,"delta":{"content":"ok"}}]}\n\n'
);
check(
  "the stream goes on after a dropped line",
  !after.includes("broken") && after.includes('"content":"<ok>"'),
  JSON.stringify(after)
);

process.exit(failed ? 1 : 0);
