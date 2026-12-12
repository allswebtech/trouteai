// Tool-call robustness on the request-build path: argument normalization and filling missing
// tool responses for multi-call and trailing assistant turns. Functions are called directly;
// no network. Every id and text is made up.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-claude-translate-tool-responses.mts
import { coerceToolCallArguments } from "../../open-sse/translator/helpers/toolArguments.ts";
import {
  ensureToolCallIds,
  fixMissingToolResponses,
  getToolCallIds,
  repairDisplacedToolResults,
  stripOrphanedToolResults,
} from "../../open-sse/translator/helpers/toolCallHelper.ts";
import { translateRequest } from "../../open-sse/translator/index.ts";
import { FORMATS } from "../../open-sse/translator/formats.ts";
import { isDeepStrictEqual } from "node:util";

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
check("args: malformed fragment -> {}", coerceToolCallArguments('{"a":') === "{}");
check("args: freeform text -> {}", coerceToolCallArguments("just text") === "{}");
// Strict upstreams want an arguments object: anything else (a primitive or an array, as a value
// or as a JSON string) becomes {}.
for (const v of [0, 3, true, false, [1, 2], [], "0", "true", "null", '"x"', "[1]"]) {
  check(`args: non-object ${JSON.stringify(v)} -> {}`, coerceToolCallArguments(v) === "{}");
}
check("args: JSON string of an empty object kept", coerceToolCallArguments("{}") === "{}");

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
  // Validating the arguments costs about one parse of them: both are timed in this thread's CPU
  // time, in turns, the fastest of the runs each (a slow or busy computer slows both alike). A
  // run is three requests, long enough for a CPU clock that moves in steps of a scheduler tick.
  const cpuMs = () => {
    const used = process.threadCpuUsage();
    return (used.user + used.system) / 1000;
  };
  let validate = Infinity;
  let parse = Infinity;
  for (let r = 0; r < 6; r++) {
    const bodies = [0, 1, 2].map(() => ({ messages: structuredClone(history) }));
    let at = cpuMs();
    for (const body of bodies) ensureToolCallIds(body, {});
    if (r >= 1) validate = Math.min(validate, (cpuMs() - at) / 3);
    at = cpuMs();
    for (let k = 0; k < 3; k++) {
      for (const m of history) JSON.parse(m.tool_calls[0].function.arguments);
    }
    if (r >= 1) parse = Math.min(parse, (cpuMs() - at) / 3);
  }
  const ratio = validate / Math.max(parse, 0.5);
  write(
    `INFO  ensureToolCallIds over ${megabytes.toFixed(1)} MB of arguments: ${validate.toFixed(2)} ms of CPU, one parse ${parse.toFixed(2)} ms`
  );
  check(
    "argument validation costs about one parse of the arguments (under 3 times)",
    ratio < 3,
    `${validate.toFixed(2)} ms against ${parse.toFixed(2)} ms, ${ratio.toFixed(2)} times`
  );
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

// --- filled OpenAI results come after the real ones (a later positional relink stays right) ---
{
  const tc = (id: string) => ({ id, type: "function", function: { name: "f", arguments: "{}" } });
  const body = {
    messages: [
      { role: "assistant", content: null, tool_calls: [tc("c1"), tc("c2"), tc("c3")] },
      { role: "tool", tool_call_id: "c1", content: "1" },
      { role: "tool", tool_call_id: "c2", content: "2" },
      { role: "user", content: "next" },
    ],
  };
  fixMissingToolResponses(body);
  check(
    "openai partial: the filled result follows the real ones",
    body.messages.map((m: any) => m.tool_call_id ?? m.role).join(",") === "assistant,c1,c2,c3,user"
  );
  // The final pass runs ensureToolCallIds again (positional) and must keep each result's call.
  ensureToolCallIds(body, {});
  check(
    "openai partial: after the final id pass each result keeps its own call",
    body.messages[1].content === "1" &&
      body.messages[1].tool_call_id === "c1" &&
      body.messages[2].tool_call_id === "c2" &&
      body.messages[3].tool_call_id === "c3" &&
      body.messages[3].content === ""
  );
}

// --- the client's messages are never changed (combo steps share them) ---
{
  const client = {
    messages: [
      { role: "user", content: "go" },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "t1", name: "f", input: {} },
          { type: "tool_use", id: "t2", name: "f", input: {} },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "t1", content: "r1" },
          { type: "text", text: "and then" },
        ],
      },
    ],
  };
  const snapshot = structuredClone(client);
  const out = fixMissingToolResponses({ ...client });
  check("claude partial: the client's user turn is untouched", isDeepStrictEqual(client, snapshot));
  const turn = out.messages[2];
  check(
    "claude partial: results first, the filled one before the text",
    turn.content.map((b: any) => b.tool_use_id ?? b.type).join(",") === "t1,t2,text",
    JSON.stringify(turn.content)
  );
  // A later Kiro step (nextTurnOnly) on the same client body sees no invented result.
  const kiro = fixMissingToolResponses({ ...client }, { nextTurnOnly: true });
  check(
    "claude partial: a later Kiro-rule pass still sees only the real result",
    kiro.messages[2].content.length === 2 && kiro.messages[2] === client.messages[2]
  );
  const orphan = {
    messages: [
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "gone", content: "old" },
          { type: "text", text: "hi" },
        ],
      },
    ],
  };
  const orphanSnap = structuredClone(orphan);
  const stripped = stripOrphanedToolResults({ ...orphan });
  const asText = stripOrphanedToolResults({ ...orphan }, { keepText: true });
  check(
    "orphan strip: the client's turn untouched, a later keep-as-text pass still sees the result",
    isDeepStrictEqual(orphan, orphanSnap) &&
      stripped.messages[0].content.length === 1 &&
      asText.messages[0].content[0].text.includes("old"),
    JSON.stringify(asText.messages[0].content)
  );
}

// --- translateRequest leaves the client's body as it was, both shapes ---
{
  const tc = (id: string) => ({ id, type: "function", function: { name: "f", arguments: "{}" } });
  const openaiBody = {
    max_tokens: 10,
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: null, tool_calls: [tc("c1"), tc("c2"), tc("c3")] },
      { role: "tool", tool_call_id: "c1", content: "1" },
      { role: "user", content: "steer" },
      { role: "tool", tool_call_id: "c2", content: "2" },
      { role: "user", content: "more" },
    ],
  };
  const claudeBody = {
    max_tokens: 10,
    messages: [
      { role: "user", content: "go" },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "t1", name: "f", input: {} },
          { type: "tool_use", id: "t2", name: "f", input: {} },
          { type: "tool_use", id: "t3", name: "f", input: {} },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "t1", content: "r1" },
          { type: "text", text: "and then" },
        ],
      },
      { role: "user", content: "steer" },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: "r2" }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "gone", content: "old" }] },
    ],
  };
  const runs: Array<[string, string, string, Record<string, any>]> = [
    ["OpenAI -> Claude", FORMATS.OPENAI, FORMATS.CLAUDE, openaiBody],
    ["OpenAI -> OpenAI", FORMATS.OPENAI, FORMATS.OPENAI, openaiBody],
    ["Claude -> OpenAI", FORMATS.CLAUDE, FORMATS.OPENAI, claudeBody],
  ];
  for (const [name, from, to, body] of runs) {
    const snap = structuredClone(body);
    let threw = "";
    try {
      translateRequest(
        from,
        to,
        "m",
        { ...body },
        false,
        null,
        to === FORMATS.CLAUDE ? "claude" : "openai"
      );
    } catch (error) {
      threw = String(error);
    }
    check(
      `${name}: the client's body is deep-equal after translateRequest`,
      !threw && isDeepStrictEqual(body, snap),
      threw
    );
  }
  // Claude -> Claude: the Claude request preparation sets its own cache marker on the last
  // assistant block in place (an older, separate behaviour); the tool-result turns this file's
  // helpers touch stay as the client sent them.
  {
    const snap = structuredClone(claudeBody);
    translateRequest(FORMATS.CLAUDE, FORMATS.CLAUDE, "m", { ...claudeBody }, false, null, "claude");
    check(
      "Claude -> Claude: the client's tool-result turns are untouched",
      isDeepStrictEqual(claudeBody.messages.slice(2), snap.messages.slice(2))
    );
  }
}

// --- repairDisplacedToolResults: same order as the step-by-step rule, linear cost ---
{
  // The step-by-step rule (each displaced result moved up, then the window walked again), kept
  // here as the reference the one-pass version must match. Works on a copy.
  const reference = (input: any[]) => {
    const messages = input.slice();
    const resultIds = (m: any): string[] =>
      !m
        ? []
        : m.role === "tool" && m.tool_call_id != null
          ? [String(m.tool_call_id)]
          : m.role === "user" && Array.isArray(m.content)
            ? m.content
                .filter((b: any) => b.type === "tool_result" && typeof b.tool_use_id === "string")
                .map((b: any) => b.tool_use_id)
            : [];
    let open: Set<string> | null = null;
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      if (!msg || typeof msg !== "object") continue;
      const ids = getToolCallIds(msg);
      if (ids.length > 0) {
        open = new Set(ids.map(String));
        continue;
      }
      if (!open || open.size === 0) continue;
      if (msg.role === "assistant") {
        open = null;
        continue;
      }
      const o: Set<string> = open;
      const answered = resultIds(msg).filter((id) => o.has(id));
      if (answered.length > 0) {
        for (const id of answered) o.delete(id);
        continue;
      }
      const ahead: number[] = [];
      const still = new Set(o);
      for (let j = i + 1; j < messages.length && still.size > 0; j++) {
        const later = messages[j];
        if (!later || typeof later !== "object") continue;
        if (later.role === "assistant") break;
        const r = resultIds(later).filter((id) => still.has(id));
        if (r.length === 0) continue;
        ahead.push(j);
        for (const id of r) still.delete(id);
      }
      if (ahead.length === 0) {
        open = null;
        continue;
      }
      const hoisted = ahead.map((k) => messages[k]);
      const skip = new Set(ahead);
      const rebuilt: any[] = [];
      for (let j = 0; j < messages.length; j++) {
        if (j === i) rebuilt.push(...hoisted);
        if (!skip.has(j)) rebuilt.push(messages[j]);
      }
      messages.splice(0, messages.length, ...rebuilt);
      i -= 1;
    }
    return messages;
  };
  // Seeded pseudo-random histories over a few ids, both shapes, with junk entries.
  let seed = 7;
  const rand = (n: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % n;
  };
  const ids = ["a", "b", "c", "d"];
  const pick = () => ids[rand(ids.length)];
  const make = (k: number): any => {
    switch (rand(9)) {
      case 0:
        return { role: "assistant", content: null, tool_calls: [tc2(pick()), tc2(pick())], k };
      case 1:
        return {
          role: "assistant",
          content: [{ type: "tool_use", id: pick(), name: "f", input: {} }],
          k,
        };
      case 2:
        return { role: "assistant", content: "text", k };
      case 3:
      case 4:
        return { role: "tool", tool_call_id: pick(), content: "", k };
      case 5:
        return {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: pick(), content: "" },
            ...(rand(2) ? [{ type: "tool_result", tool_use_id: pick(), content: "" }] : []),
          ],
          k,
        };
      case 6:
        return rand(4) === 0 ? null : { role: "system", content: "s", k };
      default:
        return { role: "user", content: "u", k };
    }
  };
  function tc2(id: string) {
    return { id, type: "function", function: { name: "f", arguments: "{}" } };
  }
  let mismatches = 0;
  let changedRounds = 0;
  let firstBad = "";
  for (let round = 0; round < 3000; round++) {
    const messages = Array.from({ length: 1 + rand(14) }, (_, k) => make(k));
    const snap = messages.slice();
    const expected = reference(messages);
    const body = { messages };
    repairDisplacedToolResults(body);
    const same =
      body.messages.length === expected.length && body.messages.every((m, x) => m === expected[x]);
    const untouched = messages.length === snap.length && messages.every((m, x) => m === snap[x]);
    if (body.messages !== messages) changedRounds++;
    if (!same || !untouched) {
      mismatches++;
      if (!firstBad) firstBad = JSON.stringify(snap.map((m) => m?.k ?? null));
    }
  }
  write(`INFO  random histories where a result moved: ${changedRounds} of 3000`);
  check(
    "one-pass repair matches the step-by-step rule on 3000 random histories",
    mismatches === 0 && changedRounds > 300,
    firstBad
  );

  // 15k turns of [assistant(c1, c2), tool(c1), user, tool(c2)]: 60k messages, a displaced
  // result in every turn (the step-by-step rule took about 10 s here, quadratic in the turns).
  // The repair's time grows with the history, not faster: four times the turns take about four
  // times as long, in this thread's CPU time, the fastest of three runs each, in turns (a slow or
  // busy computer slows both alike, and the fastest run is the one it held back least). The
  // quarter is timed as four histories in one run, long enough for a CPU clock that moves in
  // steps of a scheduler tick.
  const history = (turns: number) => {
    const messages: any[] = [];
    for (let t = 0; t < turns; t++) {
      messages.push(
        { role: "assistant", content: null, tool_calls: [tc2(`x${t}`), tc2(`y${t}`)] },
        { role: "tool", tool_call_id: `x${t}`, content: "" },
        { role: "user", content: "steer" },
        { role: "tool", tool_call_id: `y${t}`, content: "" }
      );
    }
    return { messages };
  };
  const cpuMs = () => {
    const used = process.threadCpuUsage();
    return (used.user + used.system) / 1000;
  };
  const repairMs = (...bodies: Array<{ messages: any[] }>) => {
    const at = cpuMs();
    for (const one of bodies) repairDisplacedToolResults(one);
    return cpuMs() - at;
  };
  const turns = 15_000;
  repairMs(history(turns / 4)); // warm up
  let smallMs = Infinity;
  let ms = Infinity;
  let body: { messages: any[] } = { messages: [] };
  for (let run = 0; run < 3; run++) {
    const quarters = [0, 1, 2, 3].map(() => history(turns / 4));
    smallMs = Math.min(smallMs, repairMs(...quarters) / 4);
    body = history(turns);
    ms = Math.min(ms, repairMs(body));
  }
  write(
    `INFO  ${body.messages.length} messages, ${turns} displaced results repaired in ${ms.toFixed(1)} ms of CPU (${smallMs.toFixed(1)} ms for a quarter)`
  );
  const okOrder = body.messages.every((m: any, x: number) =>
    x % 4 === 2
      ? m.role === "tool" && m.tool_call_id.startsWith("y")
      : x % 4 !== 3 || m.role === "user"
  );
  const ratio = ms / Math.max(smallMs, 0.5);
  check(
    "15k displaced results: all moved, in time that grows with the turns (4 times the turns, under 8 times the time)",
    okOrder && ratio < 8,
    `${smallMs.toFixed(1)} ms for 3,750 turns, ${ms.toFixed(1)} ms for 15,000, ${ratio.toFixed(1)} times`
  );
}

write(failed ? `\nFAIL  ${failed} check(s) failed` : "\nPASS  all tool-response checks");
process.exit(failed ? 1 : 0);
