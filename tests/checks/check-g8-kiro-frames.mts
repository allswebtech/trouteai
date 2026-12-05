// A Kiro answer whose chunk holds more than 1000 EventStream frames is read whole: every frame of
// the chunk is parsed, also when it is the last chunk of the stream, so the answer neither loses
// its end nor ends as "Kiro ended the answer before it was complete". Both writers (OpenAI chunks
// and the direct Claude writer). An answer really cut (no closing frames) still ends with that
// error. Fake data only; no network. Run from the repository root:
//   sh tests/checks/run.sh check-g8-kiro-frames.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { KiroExecutor } = await import("../../open-sse/executors/kiro.ts");
const { crc32 } = await import("../../open-sse/executors/kiro/eventstream.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
type Json = any;

const enc = new TextEncoder();
function frame(type: string, payload: unknown): Uint8Array {
  const headerBytes: number[] = [];
  const headers = [
    [":message-type", "event"],
    [":content-type", "application/json"],
    [":event-type", type],
  ];
  for (const [name, value] of headers) {
    const n = enc.encode(name);
    const v = enc.encode(value);
    headerBytes.push(n.length, ...n, 7, v.length >> 8, v.length & 0xff, ...v);
  }
  const body = enc.encode(JSON.stringify(payload));
  const total = 12 + headerBytes.length + body.length + 4;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, total);
  view.setUint32(4, headerBytes.length);
  view.setUint32(8, crc32(out.slice(0, 8)));
  out.set(headerBytes, 12);
  out.set(body, 12 + headerBytes.length);
  view.setUint32(total - 4, crc32(out.slice(0, total - 4)));
  return out;
}
const join = (frames: Uint8Array[]) => {
  const size = frames.reduce((n, f) => n + f.length, 0);
  const out = new Uint8Array(size);
  let at = 0;
  for (const f of frames) {
    out.set(f, at);
    at += f.length;
  }
  return out;
};
// Text frames numbered so a lost or doubled one shows: "0.", "1.", ...
const texts = (from: number, count: number) =>
  Array.from({ length: count }, (_, i) =>
    frame("assistantResponseEvent", { content: `${from + i}.` })
  );
const expected = (count: number) => Array.from({ length: count }, (_, i) => `${i}.`).join("");
const closing = () => [
  frame("metadataEvent", { stopReason: "END_TURN" }),
  frame("contextUsageEvent", { contextUsagePercentage: 1 }),
  frame("meteringEvent", { unit: "credit", usage: 0.1 }),
];
// Each element is one chunk of Kiro's body.
const body = (chunks: Uint8Array[]) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      for (const chunk of chunks) c.enqueue(chunk);
      c.close();
    },
  });
const MODEL = "claude-sonnet-5";

async function read(chunks: Uint8Array[], claude: boolean) {
  const res = new KiroExecutor().transformEventStreamToSSE(new Response(body(chunks)), MODEL, {
    ...(claude ? { answerFormat: "claude" } : {}),
    limits: null,
  });
  const sse = await res.text();
  let text = "";
  let finished = false;
  let error = "";
  for (const line of sse.split("\n")) {
    if (line === "data: [DONE]") {
      finished = true;
      continue;
    }
    if (!line.startsWith("data: {")) continue;
    let obj: Json;
    try {
      obj = JSON.parse(line.slice(6));
    } catch {
      continue;
    }
    if (claude) {
      if (obj.type === "content_block_delta" && obj.delta?.type === "text_delta") {
        text += obj.delta.text;
      }
      if (obj.type === "message_stop") finished = true;
      if (obj.type === "error") error = JSON.stringify(obj.error || obj).slice(0, 160);
    } else {
      const delta = obj.choices?.[0]?.delta;
      if (typeof delta?.content === "string") text += delta.content;
      if (obj.error) error = JSON.stringify(obj.error).slice(0, 160);
    }
  }
  return { text, finished, error };
}

const show = (r: { text: string; finished: boolean; error: string }, want: string) =>
  `text ${r.text.length} of ${want.length} characters, finished ${r.finished}, error ${r.error || "none"}`;

for (const claude of [false, true]) {
  const how = claude ? "direct Claude writer" : "OpenAI chunks";

  {
    // One chunk: 1200 text frames and the closing frames.
    const want = expected(1200);
    const r = await read([join([...texts(0, 1200), ...closing()])], claude);
    check(
      `${how}: one chunk with 1200 text frames and the closing frames gives the whole answer and a normal finish`,
      r.text === want && r.finished && !r.error,
      show(r, want)
    );
  }

  {
    // A small first chunk, then a last chunk with 1100 text frames and the closing frames.
    const want = expected(1105);
    const r = await read([join(texts(0, 5)), join([...texts(5, 1100), ...closing()])], claude);
    check(
      `${how}: the last chunk holds 1100 text frames and the closing frames: whole answer, normal finish`,
      r.text === want && r.finished && !r.error,
      show(r, want)
    );
  }

  {
    // Control: a short answer in many chunks, one frame cut across two chunks.
    const frames = [...texts(0, 20), ...closing()];
    const all = join(frames);
    const cutAt = frames[0].length + 7;
    const want = expected(20);
    const r = await read([all.slice(0, cutAt), all.slice(cutAt)], claude);
    check(
      `${how}: a short answer with a frame cut across two chunks still reads whole`,
      r.text === want && r.finished && !r.error,
      show(r, want)
    );
  }

  {
    // Control: 1200 text frames in one chunk and no closing frames: still the "incomplete" error.
    const r = await read([join(texts(0, 1200))], claude);
    check(
      `${how}: 1200 text frames and no closing frames still end with the incomplete-answer error`,
      /kiro_stream_incomplete|before it was complete/.test(r.error) && !(r.finished && !r.error),
      show(r, expected(1200))
    );
  }
}

if (failed) process.exitCode = 1;
