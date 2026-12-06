// The Chat -> Responses stream translator (open-sse/translator/response/openai-responses.ts):
// tool-call arguments a Chat upstream streams in pieces reach a Responses client as valid JSON,
// raw newlines inside a string escaped wherever the cuts fall, and nothing else changed. No
// network: the translator is called directly. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-responses-args.mts
import { openaiToOpenAIResponsesResponse } from "../../open-sse/translator/response/openai-responses.ts";
import { initState } from "../../open-sse/translator/index.ts";
import { FORMATS } from "../../open-sse/translator/formats.ts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug"] as const) console[k] = () => {};

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

// ---- Chat upstream -> Responses client: streamed tool-call arguments ----

const toolChunk = (args: string, first: boolean, name = "write_file") => ({
  id: "chatcmpl-fake",
  object: "chat.completion.chunk",
  created: 1,
  model: "fake-model",
  choices: [
    {
      index: 0,
      delta: {
        tool_calls: [
          first
            ? { index: 0, id: "call_one", type: "function", function: { name, arguments: args } }
            : { index: 0, function: { arguments: args } },
        ],
      },
      finish_reason: null,
    },
  ],
});
const finishChunk = {
  id: "chatcmpl-fake",
  object: "chat.completion.chunk",
  created: 1,
  model: "fake-model",
  choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
  usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
};

/** The arguments a Responses client gets for one streamed call: the done event and the deltas. */
function streamArgs(pieces: string[], name = "write_file") {
  const state: any = initState(FORMATS.OPENAI_RESPONSES);
  const events: any[] = [];
  pieces.forEach((p, i) =>
    events.push(...openaiToOpenAIResponsesResponse(toolChunk(p, i === 0, name), state))
  );
  events.push(...openaiToOpenAIResponsesResponse(finishChunk, state));
  events.push(...openaiToOpenAIResponsesResponse(null, state));
  const done = events.find((e) => e.event === "response.function_call_arguments.done");
  const deltas = events
    .filter((e) => e.event === "response.function_call_arguments.delta")
    .map((e) => e.data.delta)
    .join("");
  const completed = events.find((e) => e.event === "response.completed");
  const item = completed?.data?.response?.output?.find((o: any) => o.call_id === "call_one");
  return { done: done?.data?.arguments as string | undefined, deltas, item, events };
}

const parses = (s: unknown) => {
  try {
    return { ok: true, value: JSON.parse(String(s)) };
  } catch (e) {
    return { ok: false, value: String((e as Error).message) };
  }
};

// Pretty-printed, valid arguments, cut inside a string value (as token streams cut them).
{
  const whole = '{\n  "path": "src/index.ts",\n  "content": "hello"\n}';
  const pieces = ['{\n  "path": "src/', 'index.ts",\n  "content": "hel', 'lo"\n}'];
  const r = streamArgs(pieces);
  const p = parses(r.done);
  check(
    "valid pretty-printed arguments cut inside a string: the done event parses as JSON",
    p.ok,
    p.ok ? "" : `${p.value}: ${JSON.stringify(r.done)}`
  );
  check(
    "valid pretty-printed arguments cut inside a string: the same values arrive",
    p.ok && JSON.stringify(p.value) === JSON.stringify(JSON.parse(whole))
  );
  check("the deltas add up to the done event", r.deltas === r.done);
  check(
    "the output item of response.completed carries the same arguments",
    r.item?.arguments === r.done
  );
}

// A literal newline inside a string value (what Gemma-style upstreams send), the string cut
// before the newline: the escaper must still see that it is inside the string.
{
  const pieces = ['{"content": "line one', "\nline two", '\nline three"}'];
  const r = streamArgs(pieces);
  const p = parses(r.done);
  check(
    "a raw newline inside a string after a cut: the done event parses as JSON",
    p.ok,
    p.ok ? "" : `${p.value}: ${JSON.stringify(r.done)}`
  );
  check(
    "a raw newline inside a string after a cut: the text keeps its lines",
    p.ok && p.value?.content === "line one\nline two\nline three"
  );
}

// An escaped quote and a backslash at a cut.
{
  const pieces = ['{"a": "say \\', '"hi\\', '" now\nok", "b": 1}'];
  const r = streamArgs(pieces);
  const p = parses(r.done);
  check(
    "an escape sequence cut after its backslash: the done event parses as JSON",
    p.ok,
    p.ok ? "" : `${p.value}: ${JSON.stringify(r.done)}`
  );
  check(
    "an escape sequence cut after its backslash: the values arrive",
    p.ok && p.value?.a === 'say "hi" now\nok' && p.value?.b === 1
  );
}

// Upstreams that send the whole arguments so far in every chunk (snapshots).
{
  const pieces = ['{"content": "a', '{"content": "a\nb', '{"content": "a\nb"}'];
  const r = streamArgs(pieces);
  const p = parses(r.done);
  check(
    "snapshot chunks: one copy of the arguments, valid JSON",
    p.ok && p.value?.content === "a\nb",
    JSON.stringify(r.done)
  );
}

// Unchanged: arguments in one chunk, compact or with raw newlines, give the bytes they gave.
{
  const one = streamArgs(['{"a":"x","b":[1,2]}']);
  check(
    "arguments in one chunk: unchanged",
    one.done === '{"a":"x","b":[1,2]}',
    JSON.stringify(one.done)
  );
  const raw = streamArgs(['{\n"a": "x\ny"\n}']);
  check(
    "raw newlines in one chunk: escaped only inside the string",
    raw.done === '{\n"a": "x\\ny"\n}',
    JSON.stringify(raw.done)
  );
  const pieces = ['{"a":', '"x",', '"b":2}'];
  const cut = streamArgs(pieces);
  check(
    "compact arguments cut between values: unchanged",
    cut.done === '{"a":"x","b":2}',
    JSON.stringify(cut.done)
  );
}

// Arguments an upstream sends as an object instead of a JSON string (utils/toolCallArguments.ts
// turns them into a fragment; the escaper used to make "" of them).
{
  const state: any = initState(FORMATS.OPENAI_RESPONSES);
  const events: any[] = [];
  const c: any = toolChunk("", true);
  c.choices[0].delta.tool_calls[0].function.arguments = { path: "a.txt", lines: [1, 2] };
  events.push(...openaiToOpenAIResponsesResponse(c, state));
  events.push(...openaiToOpenAIResponsesResponse(finishChunk, state));
  const done = events.find((e) => e.event === "response.function_call_arguments.done");
  check(
    "arguments sent as an object: the client gets them as JSON text",
    done?.data?.arguments === '{"path":"a.txt","lines":[1,2]}',
    JSON.stringify(done?.data?.arguments)
  );
}

// apply_patch (a custom tool): the raw patch reaches Codex, not the JSON wrapper.
{
  const patch = "*** Begin Patch\n*** Add File: a.txt\n+hi\n*** End Patch";
  const pieces = ['{"input": "*** Begin Patch', "\n*** Add File: a.txt\n+hi", '\n*** End Patch"}'];
  const state: any = initState(FORMATS.OPENAI_RESPONSES);
  const events: any[] = [];
  pieces.forEach((p, i) =>
    events.push(...openaiToOpenAIResponsesResponse(toolChunk(p, i === 0, "apply_patch"), state))
  );
  events.push(...openaiToOpenAIResponsesResponse(finishChunk, state));
  const done = events.find((e) => e.event === "response.custom_tool_call_input.done");
  check(
    "apply_patch with raw newlines over three chunks: Codex gets the patch itself",
    done?.data?.input === patch,
    JSON.stringify(done?.data?.input)
  );
}

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
