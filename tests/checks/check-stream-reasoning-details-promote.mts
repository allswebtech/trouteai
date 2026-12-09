// copyOpenAICompatibleReasoningFields promotes an unsupported reasoning alias
// (reasoning_text / thinking / thought / reasoning_details[].text) into the client-readable
// reasoning_content. The promotion is blocked only by an existing reasoning_content, NOT by the
// `reasoning` string: some thinking models return BOTH `reasoning` and `reasoning_details[].text`,
// and gating on `reasoning` used to drop the readable trace for clients that read only
// reasoning_content. Fake data only; no network.
//   sh tests/checks/run.sh check-stream-reasoning-details-promote.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { copyOpenAICompatibleReasoningFields } =
  await import("../../open-sse/utils/reasoningFields.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

// The regression: source carries both `reasoning` and reasoning_details[].text.
{
  const source = {
    reasoning: "short summary",
    reasoning_details: [{ type: "reasoning.text", text: "the full chain of thought" }],
  };
  const target: Record<string, unknown> = {};
  copyOpenAICompatibleReasoningFields(source, target);
  check(
    "reasoning present no longer blocks details → reasoning_content set",
    target.reasoning_content === "the full chain of thought",
    String(target.reasoning_content)
  );
  check("the `reasoning` string is still copied", target.reasoning === "short summary");
}

// An existing reasoning_content DOES block the promotion (not overwritten).
{
  const source = {
    reasoning_content: "already readable",
    reasoning_details: [{ text: "other" }],
  };
  const target: Record<string, unknown> = {};
  copyOpenAICompatibleReasoningFields(source, target);
  check("existing reasoning_content wins", target.reasoning_content === "already readable");
}

// reasoning_details[].text alone (no `reasoning`) is still promoted (regression guard).
{
  const source = { reasoning_details: [{ text: "only details" }] };
  const target: Record<string, unknown> = {};
  copyOpenAICompatibleReasoningFields(source, target);
  check("details-only still promoted", target.reasoning_content === "only details");
}

// reasoning_text alias promoted when reasoning is also present.
{
  const source = { reasoning: "x", reasoning_text: "readable thinking" };
  const target: Record<string, unknown> = {};
  copyOpenAICompatibleReasoningFields(source, target);
  check(
    "reasoning_text promoted past `reasoning`",
    target.reasoning_content === "readable thinking"
  );
}

// Nothing readable → reasoning_content stays absent.
{
  const source = { reasoning: "summary only" };
  const target: Record<string, unknown> = {};
  copyOpenAICompatibleReasoningFields(source, target);
  check(
    "no unsupported alias → reasoning_content absent",
    target.reasoning_content === undefined && target.reasoning === "summary only"
  );
}

// details with .content (not .text) also promoted.
{
  const source = { reasoning: "s", reasoning_details: [{ content: "content form" }] };
  const target: Record<string, unknown> = {};
  copyOpenAICompatibleReasoningFields(source, target);
  check("details .content promoted", target.reasoning_content === "content form");
}

// ---- On the wire: an OpenAI passthrough stream must carry the promoted reasoning_content ----
// When the upstream delta has no content (or content: null), nothing else forces the chunk to
// be re-serialized, so the raw line used to be forwarded without the promoted trace.
{
  const { createPassthroughStreamWithLogger } = await import("../../open-sse/utils/stream.ts");
  async function passthrough(chunks: unknown[]): Promise<string> {
    const sse = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
    const upstream = new Response(sse).body as ReadableStream<Uint8Array>;
    const out = upstream.pipeThrough(
      createPassthroughStreamWithLogger(
        "openai-compatible-fake",
        null,
        null,
        "fake-model",
        null,
        { messages: [{ role: "user", content: "hi" }] },
        null,
        null,
        null,
        "openai"
      ) as never
    );
    let text = "";
    try {
      text = await new Response(out).text();
    } catch {
      // the events before a stream error are still in the text read so far
    }
    return text;
  }
  const chunk = (delta: unknown, finish: string | null = null) => ({
    id: "chatcmpl-fake12345",
    object: "chat.completion.chunk",
    created: 1,
    model: "fake-model",
    choices: [{ index: 0, delta, finish_reason: finish }],
  });
  const reasoningContents = (text: string) =>
    text
      .split("\n")
      .filter((line) => line.startsWith("data: {"))
      .map((line) => JSON.parse(line.slice(6))?.choices?.[0]?.delta?.reasoning_content)
      .filter((value) => typeof value === "string");
  const tail = [chunk({ content: "Answer" }), chunk({}, "stop")];

  const noContent = await passthrough([
    chunk({
      role: "assistant",
      reasoning: "R",
      reasoning_details: [{ type: "reasoning.text", text: "the trace" }],
    }),
    ...tail,
  ]);
  check(
    "passthrough: delta without content carries the promoted reasoning_content",
    reasoningContents(noContent).includes("the trace"),
    JSON.stringify(reasoningContents(noContent))
  );

  const nullContent = await passthrough([
    chunk({
      role: "assistant",
      content: null,
      reasoning: "R",
      reasoning_details: [{ type: "reasoning.text", text: "null trace" }],
    }),
    ...tail,
  ]);
  check(
    "passthrough: delta with content null carries the promoted reasoning_content",
    reasoningContents(nullContent).includes("null trace"),
    JSON.stringify(reasoningContents(nullContent))
  );

  // An upstream that already sends reasoning_content is forwarded once, not doubled.
  const native = await passthrough([
    chunk({ role: "assistant", reasoning_content: "native" }),
    ...tail,
  ]);
  check(
    "passthrough: an upstream reasoning_content is forwarded once and unchanged",
    JSON.stringify(reasoningContents(native)) === JSON.stringify(["native"]),
    JSON.stringify(reasoningContents(native))
  );
  check("passthrough: the answer text still arrives", /"content":"Answer"/.test(noContent));
}

process.stdout.write(failed === 0 ? "PASS  all\n" : `FAIL  ${failed} case(s)\n`);
process.exit(failed === 0 ? 0 : 1);
