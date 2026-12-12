// Command Code: an answer whose stream ends before its `finish` event is cut off, not finished.
// Streamed, the stream ends with an error (never a made-up finish "stop": a coding agent would
// end its turn on half an answer); not streamed, the request fails. A whole answer is unchanged.
// Fake upstream only; no network. Run from the repository root:
//   sh tests/checks/run.sh check-w2-commandcode-cut.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};

type Json = any;
const { CommandCodeExecutor } = await import("../../open-sse/executors/commandCode.ts");

let upstreamLines: string[] = [];
// The provider endpoint answers 403 (a plan without it), so the executor goes on to the CLI
// endpoint (/alpha/generate), whose stream this check is about.
const fakeFetch = (async (url: string) =>
  !String(url).endsWith("/alpha/generate")
    ? new Response("no plan", { status: 403 })
    : new Response(upstreamLines.map((line) => `data: ${line}\n`).join(""), {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      })) as typeof fetch;
// The import loads the proxy layer, which replaces globalThis.fetch; the fake goes in after it.
globalThis.fetch = fakeFetch;
if (globalThis.fetch !== fakeFetch) {
  process.stdout.write("FAIL  the fake fetch is in place\n");
  process.exit(1);
}

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

const TEXT = [
  JSON.stringify({ type: "text-delta", text: "Hello " }),
  JSON.stringify({ type: "text-delta", text: "shop" }),
];
const FINISH = JSON.stringify({
  type: "finish",
  finishReason: "stop",
  totalUsage: { inputTokens: 3, outputTokens: 2 },
});

const executor = new CommandCodeExecutor();
const run = async (stream: boolean, lines: string[]) => {
  if (globalThis.fetch !== fakeFetch) {
    process.stdout.write("FAIL  the fake fetch is still in place\n");
    process.exit(1);
  }
  upstreamLines = lines;
  return executor.execute({
    model: "example-model",
    body: { messages: [{ role: "user", content: "hi" }], stream },
    stream,
    credentials: { apiKey: "cc-" + "made-up-key" },
  } as Json);
};

{
  const { response } = await run(true, [...TEXT, FINISH]);
  const text = await response.text();
  check(
    "a whole streamed answer carries the text, finish stop and [DONE]",
    text.includes('"content":"Hello "') &&
      text.includes('"finish_reason":"stop"') &&
      text.trimEnd().endsWith("data: [DONE]"),
    text.slice(0, 160)
  );
}
{
  const { response } = await run(false, [...TEXT, FINISH]);
  const json = JSON.parse(await response.text());
  check(
    "a whole answer that is not streamed is 200 with the text and its usage",
    response.status === 200 &&
      json.choices?.[0]?.message?.content === "Hello shop" &&
      json.choices?.[0]?.finish_reason === "stop" &&
      json.usage?.total_tokens === 5,
    JSON.stringify(json).slice(0, 160)
  );
}
{
  const { response } = await run(true, TEXT);
  let text = "";
  let streamError = "";
  try {
    text = await response.text();
  } catch (error) {
    streamError = error instanceof Error ? error.message : String(error);
  }
  check(
    "a streamed answer cut before finish ends with an error, not finish stop",
    !text.includes('"finish_reason":"stop"') && (streamError !== "" || text.includes('"error"')),
    streamError || text.slice(-160)
  );
}
{
  let status = 0;
  let thrown = "";
  let body = "";
  try {
    const { response } = await run(false, TEXT);
    status = response.status;
    body = await response.text();
  } catch (error) {
    thrown = error instanceof Error ? error.message : String(error);
  }
  check(
    "an answer that is not streamed and cut before finish fails, not a 200 answer",
    thrown !== "" || status >= 400,
    thrown || `${status} ${body.slice(0, 120)}`
  );
}
{
  let thrown = "";
  let status = 0;
  try {
    const { response } = await run(false, []);
    status = response.status;
  } catch (error) {
    thrown = error instanceof Error ? error.message : String(error);
  }
  check(
    "an empty answer that is not streamed fails, not a 200 answer",
    thrown !== "" || status >= 400,
    thrown || String(status)
  );
}

if (failed) process.exitCode = 1;
