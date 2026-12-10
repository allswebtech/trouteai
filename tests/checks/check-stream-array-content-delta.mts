// OpenAI-compatible upstreams that stream `delta.content` as a typed part array (reasoning
// models' thinking chunks) must be folded back into the string shape the chat-chunk contract
// and strict Responses clients require, so the array never leaks into response.output_text.delta.
// Text parts become the content string, thinking parts go to reasoning_content, a numeric
// content becomes its string, and structured parts (images) are left as an array. Fake data only.
//   sh tests/checks/run.sh check-stream-array-content-delta.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { normalizeArrayContentDelta, normalizeArrayContentChunk, normalizeArrayContentCompletion } =
  await import("../../open-sse/utils/arrayContentDelta.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

// text-only part array → content string
{
  const delta: any = { content: [{ type: "text", text: "Hi" }, { type: "text", text: " there" }] };
  const changed = normalizeArrayContentDelta(delta);
  check("text parts → content string", changed && delta.content === "Hi there");
}

// thinking-only part array → reasoning_content, content dropped
{
  const delta: any = { content: [{ type: "thinking", thinking: [{ type: "text", text: "pondering" }] }] };
  const changed = normalizeArrayContentDelta(delta);
  check(
    "thinking parts → reasoning_content, content removed",
    changed && !("content" in delta) && delta.reasoning_content === "pondering"
  );
}

// mixed text + thinking
{
  const delta: any = {
    content: [
      { type: "thinking", thinking: [{ type: "text", text: "think" }] },
      { type: "text", text: "answer" },
    ],
  };
  normalizeArrayContentDelta(delta);
  check("mixed → content text + reasoning thinking", delta.content === "answer" && delta.reasoning_content === "think");
}

// appends to an existing reasoning_content
{
  const delta: any = {
    reasoning_content: "pre-",
    content: [{ type: "thinking", thinking: [{ type: "text", text: "more" }] }],
  };
  normalizeArrayContentDelta(delta);
  check("thinking appends to existing reasoning_content", delta.reasoning_content === "pre-more");
}

// numeric content → string
{
  const delta: any = { content: 7 };
  const changed = normalizeArrayContentDelta(delta);
  check("numeric content → string", changed && delta.content === "7");
}

// non-finite numeric content → unchanged
{
  const delta: any = { content: Infinity };
  check("infinite numeric content left as-is", normalizeArrayContentDelta(delta) === false);
}

// already a string → unchanged, no-op
{
  const delta: any = { content: "plain" };
  check("string content is a no-op", normalizeArrayContentDelta(delta) === false && delta.content === "plain");
}

// A streaming delta array with no text/thinking part cannot become a string, so its content
// is dropped rather than left as an array that would leak into response.output_text.delta.
// (Structured parts are preserved only in the non-streaming message normalizer below.)
{
  const delta: any = { content: [{ type: "image_url", image_url: { url: "x" } }] };
  check(
    "delta with no text/thinking parts drops content",
    normalizeArrayContentDelta(delta) === true && !("content" in delta)
  );
}

// The non-streaming message normalizer keeps a message whose array carries a structured part.
{
  const completion: any = {
    choices: [{ message: { content: [{ type: "image_url", image_url: { url: "x" } }] } }],
  };
  normalizeArrayContentCompletion(completion);
  check(
    "message with a structured part is left as an array",
    Array.isArray(completion.choices[0].message.content)
  );
}

// empty array → unchanged (no text, content deleted since text is empty)
{
  const delta: any = { content: [] };
  const changed = normalizeArrayContentDelta(delta);
  check("empty array → content removed", changed === true && !("content" in delta));
}

// chunk-level over multiple choices
{
  const chunk: any = {
    choices: [
      { delta: { content: [{ type: "text", text: "a" }] } },
      { delta: { content: "b" } },
      "garbage",
    ],
  };
  const changed = normalizeArrayContentChunk(chunk);
  check("chunk normalizes each delta", changed && chunk.choices[0].delta.content === "a" && chunk.choices[1].delta.content === "b");
  check("chunk with no choices is a no-op", normalizeArrayContentChunk({}) === false);
}

// non-streaming completion message
{
  const completion: any = {
    choices: [{ message: { role: "assistant", content: [{ type: "text", text: "done" }] } }],
  };
  normalizeArrayContentCompletion(completion);
  check("completion message folded", completion.choices[0].message.content === "done");
}

// completion message with only thinking → content null, reasoning_content set
{
  const completion: any = {
    choices: [{ message: { content: [{ type: "thinking", thinking: [{ type: "text", text: "hmm" }] }] } }],
  };
  normalizeArrayContentCompletion(completion);
  const m = completion.choices[0].message;
  check("completion thinking-only → content null + reasoning", m.content === null && m.reasoning_content === "hmm");
}

process.stdout.write(failed === 0 ? "PASS  all\n" : `FAIL  ${failed} case(s)\n`);
process.exit(failed === 0 ? 0 : 1);
