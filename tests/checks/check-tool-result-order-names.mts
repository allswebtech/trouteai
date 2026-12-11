// Translator fixes: tool results a client placed after a later message move back into their
// turn, tool names that come back in another case map to the declared tool, and Codex
// `agent_message` items no longer fail a Chat request. No network.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-tool-result-order-names.mts
import {
  caseInsensitiveToolNameLookup,
  repairDisplacedToolResults,
} from "../../open-sse/translator/helpers/toolCallHelper.ts";
import { translateRequest } from "../../open-sse/translator/index.ts";
import { FORMATS } from "../../open-sse/translator/formats.ts";
import { translateNonStreamingResponse } from "../../open-sse/handlers/responseTranslator.ts";
import { openaiResponsesToOpenAIRequest } from "../../open-sse/translator/request/openai-responses.ts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug"] as const) console[k] = () => {};

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
type Rec = Record<string, any>;
const tc = (id: string) => ({ id, type: "function", function: { name: "f", arguments: "{}" } });
const shape = (messages: Rec[]) =>
  messages
    .map((m) =>
      m.role === "tool"
        ? `tool:${m.tool_call_id}`
        : m.role === "assistant" && m.tool_calls
          ? `a:${m.tool_calls.map((t: Rec) => t.id).join("+")}`
          : `${m.role}`
    )
    .join(" ");

// --- displaced tool results ---------------------------------------------------------------------
{
  const body = {
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: null, tool_calls: [tc("c1"), tc("c2")] },
      { role: "tool", tool_call_id: "c1", content: "1" },
      { role: "user", content: "steer" },
      { role: "tool", tool_call_id: "c2", content: "2" },
    ],
  };
  repairDisplacedToolResults(body);
  check(
    "displaced result hoisted above the interrupting message",
    shape(body.messages) === "user a:c1+c2 tool:c1 tool:c2 user",
    shape(body.messages)
  );
  const later = {
    messages: [
      { role: "assistant", content: null, tool_calls: [tc("a")] },
      { role: "user", content: "x" },
      { role: "assistant", content: "next turn" },
      { role: "tool", tool_call_id: "a", content: "late" },
    ],
  };
  repairDisplacedToolResults(later);
  check(
    "never moved across a later assistant turn",
    shape(later.messages) === "a:a user assistant tool:a",
    shape(later.messages)
  );
  const two = {
    messages: [
      { role: "assistant", content: null, tool_calls: [tc("a"), tc("b"), tc("c")] },
      { role: "user", content: "n1" },
      { role: "tool", tool_call_id: "b", content: "" },
      { role: "user", content: "n2" },
      { role: "tool", tool_call_id: "a", content: "" },
      { role: "tool", tool_call_id: "c", content: "" },
    ],
  };
  repairDisplacedToolResults(two);
  check(
    "several displaced results gathered in order",
    shape(two.messages) === "a:a+b+c tool:b tool:a tool:c user user",
    shape(two.messages)
  );
  {
    // A very large conversation with a displaced result: no call-stack overflow, a new array,
    // the client's own array untouched.
    const big: Array<Record<string, unknown>> = [];
    for (let k = 0; k < 200_000; k++) big.push({ role: "user", content: `m${k}` });
    big.push({ role: "assistant", content: null, tool_calls: [tc("z")] });
    big.push({ role: "user", content: "interrupt" });
    big.push({ role: "tool", tool_call_id: "z", content: "late" });
    const hugeBody = { messages: big };
    let threw = "";
    try {
      repairDisplacedToolResults(hugeBody);
    } catch (error) {
      threw = String(error);
    }
    const tail = hugeBody.messages.slice(-3) as Array<Record<string, unknown>>;
    check(
      "200k messages with a displaced result: repaired as a new array, no throw",
      !threw &&
        hugeBody.messages !== big &&
        hugeBody.messages.length === 200_003 &&
        tail[1].role === "tool" &&
        tail[2].content === "interrupt" &&
        big[200_001].content === "interrupt" &&
        big[200_002].role === "tool",
      threw
    );
  }
  const claude = {
    messages: [
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "t1", name: "f", input: {} },
          { type: "tool_use", id: "t2", name: "f", input: {} },
        ],
      },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "a" }] },
      { role: "user", content: "steer" },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: "b" }] },
    ],
  };
  repairDisplacedToolResults(claude);
  check(
    "Claude shape hoisted too",
    claude.messages[2].content?.[0]?.tool_use_id === "t2" && claude.messages[3].content === "steer"
  );
  const fine = {
    messages: [
      { role: "assistant", content: null, tool_calls: [tc("z")] },
      { role: "tool", tool_call_id: "z", content: "" },
      { role: "user", content: "u" },
    ],
  };
  const before = JSON.stringify(fine);
  repairDisplacedToolResults(fine);
  check("well-ordered history unchanged", JSON.stringify(fine) === before);
  const orphan = {
    messages: [
      { role: "assistant", content: null, tool_calls: [tc("q")] },
      { role: "user", content: "u" },
      { role: "tool", tool_call_id: "other", content: "" },
    ],
  };
  repairDisplacedToolResults(orphan);
  check("a result for no open call is not moved", shape(orphan.messages) === "a:q user tool:other");
  for (const bad of [null, {}, { messages: "x" }, { messages: [null, 1] }]) {
    let threw = false;
    try {
      repairDisplacedToolResults(bad as any);
    } catch {
      threw = true;
    }
    check(`junk body ${JSON.stringify(bad)} tolerated`, !threw);
  }
  // End to end: OpenAI -> Claude keeps the result next to its call.
  const out = translateRequest(
    FORMATS.OPENAI,
    FORMATS.CLAUDE,
    "claude-x",
    structuredClone({
      max_tokens: 10,
      ...{
        messages: [
          { role: "user", content: "go" },
          { role: "assistant", content: null, tool_calls: [tc("c1"), tc("c2")] },
          { role: "tool", tool_call_id: "c1", content: "1" },
          { role: "user", content: "steer" },
          { role: "tool", tool_call_id: "c2", content: "2" },
        ],
      },
    }),
    false,
    null,
    "claude"
  ) as Rec;
  const after = out.messages[2];
  const ids = (after?.content ?? [])
    .filter((b: Rec) => b.type === "tool_result")
    .map((b: Rec) => b.tool_use_id);
  check(
    "OpenAI -> Claude: both results right after the call",
    ids.join(",") === "c1,c2",
    JSON.stringify(out.messages.map((m: Rec) => m.role))
  );
  // Cost: a 400-message history.
  const big: Rec = { messages: [] };
  for (let i = 0; i < 100; i++)
    big.messages.push(
      { role: "assistant", content: null, tool_calls: [tc(`x${i}`), tc(`y${i}`)] },
      { role: "tool", tool_call_id: `x${i}`, content: "" },
      { role: "user", content: "s" },
      { role: "tool", tool_call_id: `y${i}`, content: "" }
    );
  const t0 = performance.now();
  repairDisplacedToolResults(big);
  write(
    `INFO  400-message history with 100 displaced results repaired in ${(performance.now() - t0).toFixed(2)} ms`
  );
  check(
    "big history repaired",
    big.messages[3].role === "user" && big.messages[2].tool_call_id === "y0"
  );
}

// --- case-insensitive tool names ---------------------------------------------------------------
{
  const map = new Map([
    ["proxy_Bash", "Bash"],
    ["Read", "Read"],
  ]);
  check("exact match first", caseInsensitiveToolNameLookup("proxy_Bash", map) === "Bash");
  check("other case maps back", caseInsensitiveToolNameLookup("proxy_bash", map) === "Bash");
  check("no match -> undefined", caseInsensitiveToolNameLookup("ls", map) === undefined);
  check(
    "no map -> undefined",
    caseInsensitiveToolNameLookup("x", null) === undefined &&
      caseInsensitiveToolNameLookup(5 as any, map) === undefined
  );
  const r = translateNonStreamingResponse(
    {
      object: "response",
      status: "completed",
      output: [{ type: "function_call", call_id: "c", name: "PROXY_BASH", arguments: "{}" }],
    },
    FORMATS.OPENAI_RESPONSES,
    FORMATS.OPENAI,
    map
  ) as Rec;
  check(
    "non-stream answer restores the declared name",
    r.choices[0].message.tool_calls[0].function.name === "Bash"
  );
}

// --- agent_message items -------------------------------------------------------------------------
{
  const run = (input: Rec[]) =>
    openaiResponsesToOpenAIRequest("gpt-4o", { input }, false, {}) as Rec;
  const plain = run([
    { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
    { type: "agent_message", content: [{ type: "output_text", text: "sub-agent says" }] },
    { role: "agent_message", content: "role form" },
  ]);
  // Assistant messages in a row are one assistant turn (as a message and the calls after it).
  const roles = plain.messages.map((m: Rec) => m.role).join(",");
  const said = JSON.stringify(plain.messages[1]?.content);
  check(
    "plaintext agent_message -> assistant",
    roles === "user,assistant" && said.includes("sub-agent says") && said.includes("role form"),
    roles
  );
  let threw = false;
  let enc: Rec | null = null;
  try {
    enc = run([
      { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
      { type: "agent_message", content: [{ type: "encrypted_content", encrypted_content: "xyz" }] },
      { type: "agent_message", content: [] },
    ]);
  } catch {
    threw = true;
  }
  check(
    "encrypted / empty agent_message skipped, no error",
    !threw && enc?.messages.length === 1 && !JSON.stringify(enc).includes("xyz")
  );
}

write(failed ? `\nFAIL  ${failed} check(s) failed` : "\nPASS  all translator fix checks");
process.exit(failed ? 1 : 0);
