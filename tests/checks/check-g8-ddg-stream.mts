// The DuckDuckGo AI Chat stream keeps its text whole however the upstream bytes are cut into
// chunks: a data line split across two chunks, a character whose bytes are split, and a last line
// without a newline. The answer read in one piece (not streamed) is the control. Fake data only;
// no network. Run from the repository root:
//   sh tests/checks/run.sh check-g8-ddg-stream.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { DuckDuckGoWebExecutor } = await import("../../open-sse/executors/duckduckgo-web.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

const encoder = new TextEncoder();
// DuckDuckGo's own shape: one `data: {...}` line per piece of text, `data: [DONE]` at the end.
const ddgBytes = (pieces: string[], end = "data: [DONE]\n") =>
  encoder.encode(
    pieces
      .map(
        (message) => `data: ${JSON.stringify({ role: "assistant", message, action: "success" })}\n`
      )
      .join("") + end
  );

/** Split the bytes at the given offsets and send each part as its own chunk. */
function upstream(bytes: Uint8Array, cuts: number[]): Response {
  const parts: Uint8Array[] = [];
  let start = 0;
  for (const cut of [...cuts, bytes.length]) {
    parts.push(bytes.slice(start, cut));
    start = cut;
  }
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i < parts.length) controller.enqueue(parts[i++]);
      else controller.close();
    },
  });
  return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
}

const executor = new DuckDuckGoWebExecutor() as unknown as {
  processResponse(response: Response, streaming: boolean): Promise<Response>;
};

async function streamed(res: Response): Promise<string> {
  const out = await (await executor.processResponse(res, true)).text();
  let content = "";
  for (const line of out.split("\n")) {
    if (!line.startsWith("data: {")) continue;
    content += JSON.parse(line.slice(6)).choices?.[0]?.delta?.content ?? "";
  }
  return content;
}
async function whole(res: Response): Promise<string> {
  const out = await (await executor.processResponse(res, false)).json();
  return out.choices?.[0]?.message?.content ?? "";
}

const pieces = ["Hello, ", "café ", "and 🙂 ", "done."];
const want = pieces.join("");
const bytes = ddgBytes(pieces);
const firstLineEnd = bytes.indexOf(0x0a);

{
  const got = await streamed(upstream(bytes, []));
  check("one chunk: the whole answer", got === want, JSON.stringify(got));
}
{
  // Cut in the middle of the first data line (inside its JSON).
  const got = await streamed(upstream(bytes, [Math.floor(firstLineEnd / 2)]));
  check("a data line cut between two chunks is not dropped", got === want, JSON.stringify(got));
}
{
  // Cut inside the two bytes of "é" and inside the four bytes of the emoji.
  const text = new TextDecoder().decode(bytes);
  const at = (s: string, plus: number) =>
    encoder.encode(text.slice(0, text.indexOf(s))).length + plus;
  const got = await streamed(upstream(bytes, [at("é", 1), at("🙂", 2)]));
  check("a character whose bytes are split stays whole", got === want, JSON.stringify(got));
}
{
  // One byte per chunk.
  const cuts = Array.from({ length: bytes.length - 1 }, (_, i) => i + 1);
  const got = await streamed(upstream(bytes, cuts));
  check("one byte per chunk: the whole answer", got === want, JSON.stringify(got));
}
{
  // The last data line has no newline and no [DONE] follows.
  const noEnd = ddgBytes(pieces, "");
  const trimmed = noEnd.slice(0, noEnd.length - 1);
  const got = await streamed(upstream(trimmed, [10]));
  check("a last line without a newline is still read", got === want, JSON.stringify(got));
}
{
  const got = await whole(upstream(bytes, [Math.floor(firstLineEnd / 2), firstLineEnd + 5]));
  check("not streamed (control): the whole answer", got === want, JSON.stringify(got));
}

if (failed) process.exitCode = 1;
