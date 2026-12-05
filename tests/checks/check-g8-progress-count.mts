// The opt-in progress events (X-TRouteAI-Progress: true) count every `data: ` line of the stream
// however its bytes are cut into chunks: a prefix cut in two, one byte per chunk, a last line
// without a newline. The stream itself passes through unchanged. In-process, no server.
// Run from the repository root:
//   sh tests/checks/run.sh check-g8-progress-count.mts
const { createProgressTransform } = await import("../../open-sse/utils/progressTracker.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

const encoder = new TextEncoder();
const LINES = 6;
const sse = (end = "\n\n") =>
  Array.from(
    { length: LINES },
    (_, i) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: `é${i}` } }] })}`
  ).join("\n\n") + end;

/** Feed the parts as chunks; give back the passed-through text and the final count. */
async function run(parts: Array<Uint8Array | string>) {
  let i = 0;
  const source = new ReadableStream<Uint8Array | string>({
    pull(controller) {
      if (i < parts.length) controller.enqueue(parts[i++]);
      else controller.close();
    },
  });
  const out = source.pipeThrough(createProgressTransform({ intervalMs: 60_000 }));
  const reader = out.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    text += typeof value === "string" ? value : decoder.decode(value, { stream: true });
  }
  const events = [...text.matchAll(/event: progress\ndata: (\{[^\n]*\})\n\n/g)];
  const last = events.length ? JSON.parse(events[events.length - 1][1]) : null;
  const passed = text.replace(/event: progress\ndata: \{[^\n]*\}\n\n/g, "");
  return { count: last?.done ? last.tokens_generated : -1, passed };
}
const cutBytes = (bytes: Uint8Array, cuts: number[]) => {
  const parts: Uint8Array[] = [];
  let start = 0;
  for (const cut of [...cuts, bytes.length]) {
    parts.push(bytes.slice(start, cut));
    start = cut;
  }
  return parts;
};

const text = sse();
const bytes = encoder.encode(text);
const third = encoder.encode(text.slice(0, text.indexOf("data: ", text.indexOf("é2") - 40))).length;

{
  const r = await run([bytes]);
  check("one chunk: every data line counted", r.count === LINES, `count ${r.count}`);
  check("one chunk: the stream passes through unchanged", r.passed === text);
}
{
  // Cut inside the "data: " prefix of the third line.
  const r = await run(cutBytes(bytes, [third + 3]));
  check("a data: prefix cut between two chunks is counted", r.count === LINES, `count ${r.count}`);
  check("a cut prefix: the stream passes through unchanged", r.passed === text);
}
{
  const cuts = Array.from({ length: bytes.length - 1 }, (_, i) => i + 1);
  const r = await run(cutBytes(bytes, cuts));
  check("one byte per chunk: every data line counted", r.count === LINES, `count ${r.count}`);
  check("one byte per chunk: the stream passes through unchanged", r.passed === text);
}
{
  // The last line has no newline: counted at the end.
  const open = sse("");
  const r = await run(cutBytes(encoder.encode(open), [20]));
  check("a last line without a newline is counted", r.count === LINES, `count ${r.count}`);
}
{
  // String chunks, cut inside a prefix.
  const r = await run([text.slice(0, 2), text.slice(2, 40), text.slice(40)]);
  check("string chunks: every data line counted", r.count === LINES, `count ${r.count}`);
  check("string chunks: the stream passes through unchanged", r.passed === text);
}
{
  // A line that only looks like data inside another line is not counted twice.
  const r = await run([encoder.encode("event: x\ndata: a\n\n: ping\n\ndata: b\n\n")]);
  check("only lines that start with data: count", r.count === 2, `count ${r.count}`);
}

if (failed) process.exitCode = 1;
