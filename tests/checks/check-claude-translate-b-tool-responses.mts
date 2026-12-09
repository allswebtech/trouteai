// Tool-call robustness on the request-build path: argument normalization and filling missing
// tool responses for multi-call and trailing assistant turns. Functions are called directly;
// no network. Every id and text is made up.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-claude-translate-b-tool-responses.mts
import { coerceToolCallArguments } from "../../open-sse/translator/helpers/toolArguments.ts";
import {
  ensureToolCallIds,
  fixMissingToolResponses,
} from "../../open-sse/translator/helpers/toolCallHelper.ts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug"] as const) console[k] = () => {};

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

// --- coerceToolCallArguments (the normalizer) ---
check("args: undefined -> {}", coerceToolCallArguments(undefined) === "{}");
check("args: null -> {}", coerceToolCallArguments(null) === "{}");
check('args: "" -> {}', coerceToolCallArguments("") === "{}");
check(
  "args: valid JSON string kept byte-for-byte",
  coerceToolCallArguments('{"a": 1,  "b":  2}') === '{"a": 1,  "b":  2}'
);
check("args: object serialized once", coerceToolCallArguments({ a: 1 }) === '{"a":1}');
check("args: array serialized once", coerceToolCallArguments([1, 2]) === "[1,2]");
check("args: number serialized", coerceToolCallArguments(3) === "3");
check("args: malformed fragment -> {}", coerceToolCallArguments('{"a":') === "{}");
check("args: freeform text -> {}", coerceToolCallArguments("just text") === "{}");
// A valid JSON scalar string stays itself; a non-JSON string becomes {}.
check('args: JSON scalar "true" kept', coerceToolCallArguments("true") === "true");

// --- ensureToolCallIds wires the normalizer into the request ---
{
  const body = {
    messages: [
      {
        role: "assistant",
        tool_calls: [
          { id: "a", function: { name: "f", arguments: { x: 1 } } }, // object -> string
          { id: "b", function: { name: "g" } }, // missing arguments -> {}
          { id: "c", function: { name: "h", arguments: "" } }, // "" -> {}
          { id: "d", function: { name: "i", arguments: '{"ok":true}' } }, // kept
        ],
      },
    ],
  };
  ensureToolCallIds(body, {});
  const [a, b, c, d] = body.messages[0].tool_calls;
  check("ensureToolCallIds: object arg stringified", a.function.arguments === '{"x":1}');
  check("ensureToolCallIds: missing arg -> {}", b.function.arguments === "{}");
  check('ensureToolCallIds: "" arg -> {}', c.function.arguments === "{}");
  check("ensureToolCallIds: valid arg kept", d.function.arguments === '{"ok":true}');
  check("ensureToolCallIds: type defaulted to function", a.type === "function");
}

// --- cost of validating replayed arguments: 500 calls, about 5 MB of arguments ---
{
  const text = 'const x = 1;\n\t"quoted" and unicode \u00e9 '.repeat(250);
  const history = Array.from({ length: 500 }, (_, i) => ({
    role: "assistant",
    content: null,
    tool_calls: [
      {
        id: `call_${i}`,
        type: "function",
        function: { name: "Write", arguments: JSON.stringify({ file_path: `/f${i}.ts`, text }) },
      },
    ],
  }));
  const megabytes =
    history.reduce((n, m) => n + m.tool_calls[0].function.arguments.length, 0) / 1e6;
  const runs = 10;
  let total = 0;
  for (let r = 0; r < runs + 2; r++) {
    const body = { messages: structuredClone(history) };
    const t0 = performance.now();
    ensureToolCallIds(body, {});
    if (r >= 2) total += performance.now() - t0;
  }
  const perRequest = total / runs;
  write(
    `INFO  ensureToolCallIds over ${megabytes.toFixed(1)} MB of arguments: ${perRequest.toFixed(2)} ms`
  );
  check("argument validation stays small per request", perRequest < 100, `${perRequest} ms`);
}

// --- fixMissingToolResponses: multi-call OpenAI turn, only the first answered ---
{
  const body = {
    messages: [
      {
        role: "assistant",
        tool_calls: [
          { id: "t1", function: { name: "f" } },
          { id: "t2", function: { name: "g" } },
          { id: "t3", function: { name: "h" } },
        ],
      },
      { role: "tool", tool_call_id: "t1", content: "r1" }, // only t1 answered
      { role: "user", content: "continue" },
    ],
  };
  fixMissingToolResponses(body, {});
  const toolMsgs = body.messages.filter((m) => m.role === "tool");
  const answeredIds = new Set(toolMsgs.map((m) => m.tool_call_id));
  check(
    "openai multi-call: missing t2/t3 filled",
    answeredIds.has("t1") && answeredIds.has("t2") && answeredIds.has("t3")
  );
  check(
    "openai multi-call: filled ones are empty",
    toolMsgs.every((m) => m.tool_call_id === "t1" || m.content === "")
  );
  check(
    "openai multi-call: real result kept",
    toolMsgs.find((m) => m.tool_call_id === "t1").content === "r1"
  );
  check(
    "openai multi-call: user turn preserved once",
    body.messages.filter((m) => m.role === "user").length === 1
  );
}

// --- fixMissingToolResponses: fully answered multi-call is a no-op ---
{
  const body = {
    messages: [
      {
        role: "assistant",
        tool_calls: [
          { id: "t1", function: { name: "f" } },
          { id: "t2", function: { name: "g" } },
        ],
      },
      { role: "tool", tool_call_id: "t1", content: "r1" },
      { role: "tool", tool_call_id: "t2", content: "r2" },
    ],
  };
  const before = body.messages.length;
  fixMissingToolResponses(body, {});
  check("openai fully answered: no empties added", body.messages.length === before);
}

// --- fixMissingToolResponses: trailing OpenAI assistant turn (no results at all) ---
{
  const body = {
    messages: [
      { role: "user", content: "hi" },
      {
        role: "assistant",
        tool_calls: [
          { id: "t1", function: { name: "f" } },
          { id: "t2", function: { name: "g" } },
        ],
      },
    ],
  };
  fixMissingToolResponses(body, {});
  const toolMsgs = body.messages.filter((m) => m.role === "tool");
  check(
    "openai trailing turn: both ids filled with empties",
    toolMsgs.length === 2 && toolMsgs.every((m) => m.content === "")
  );
}

// --- fixMissingToolResponses: Claude multi-call, one answered, append to same user turn ---
{
  const body = {
    messages: [
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "u1", name: "f", input: {} },
          { type: "tool_use", id: "u2", name: "g", input: {} },
        ],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "u1", content: "r1" }],
      },
    ],
  };
  fixMissingToolResponses(body, {});
  const userMsgs = body.messages.filter((m) => m.role === "user");
  check("claude multi-call: still one user turn (no double user)", userMsgs.length === 1);
  const resultIds = new Set(
    userMsgs[0].content.filter((b) => b.type === "tool_result").map((b) => b.tool_use_id)
  );
  check(
    "claude multi-call: u2 appended to existing user turn",
    resultIds.has("u1") && resultIds.has("u2")
  );
}

// --- fixMissingToolResponses: Claude trailing turn gets a fresh user message ---
{
  const body = {
    messages: [
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "u1", name: "f", input: {} }],
      },
    ],
  };
  fixMissingToolResponses(body, {});
  const last = body.messages[body.messages.length - 1];
  check(
    "claude trailing turn: fresh user tool_result added",
    last.role === "user" && last.content[0].tool_use_id === "u1" && last.content[0].content === ""
  );
}

// --- fixMissingToolResponses: interrupted (Kiro) marks the filled result as an error ---
{
  const body = {
    messages: [
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "u1", name: "f", input: {} }],
      },
    ],
  };
  fixMissingToolResponses(body, { interrupted: "stopped by the user" });
  const last = body.messages[body.messages.length - 1];
  check(
    "claude interrupted: filled result is an error with the interrupted text",
    last.content[0].is_error === true && last.content[0].content === "stopped by the user"
  );
}

// Kiro keeps the old rule (nextTurnOnly): its own turn builder handles partly answered and
// trailing tool turns, so nothing is invented for them.
{
  const tc = (id: string) => ({ id, type: "function", function: { name: "f", arguments: "{}" } });
  const partial = {
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: null, tool_calls: [tc("a"), tc("b")] },
      { role: "tool", tool_call_id: "a", content: "ok" },
      { role: "user", content: "next" },
    ],
  };
  const kiroPartial = fixMissingToolResponses(structuredClone(partial), { nextTurnOnly: true });
  check("kiro rule: partly answered turn left alone", kiroPartial.messages.length === 4);
  const other = fixMissingToolResponses(structuredClone(partial));
  check("other targets: missing id filled", other.messages.length === 5);
  const trailing = {
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: null, tool_calls: [tc("a")] },
    ],
  };
  check(
    "kiro rule: trailing turn left alone",
    fixMissingToolResponses(structuredClone(trailing), { nextTurnOnly: true }).messages.length === 2
  );
  const none = {
    messages: [
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "f", input: {} }] },
      { role: "user", content: "moved on" },
    ],
  };
  const k = fixMissingToolResponses(structuredClone(none), {
    nextTurnOnly: true,
    interrupted: "stopped",
  });
  check(
    "kiro rule: unanswered turn still gets the interrupted result",
    k.messages[1]?.content?.[0]?.content === "stopped" &&
      k.messages[1].content[0].is_error === true,
    JSON.stringify(k.messages[1])
  );
}

write(failed ? `\nFAIL  ${failed} check(s) failed` : "\nPASS  all tool-response checks");
process.exit(failed ? 1 : 0);
