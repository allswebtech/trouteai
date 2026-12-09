// Responses answers on Chat clients and Chat answers on Responses clients: a cut non-streaming
// answer ends "length" / "content_filter", `response.done` is a terminal event, explicit and
// nested cache figures are kept, null "omit this" arguments are cleaned before streaming, text
// after a closed message goes to a fresh item, and collaboration calls carry the plaintext
// marker. No network.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-claude-translate-b-responses-answer.mts
import { translateNonStreamingResponse } from "../../open-sse/handlers/responseTranslator.ts";
import {
  openaiResponsesToOpenAIResponse,
  openaiToOpenAIResponsesResponse,
} from "../../open-sse/translator/response/openai-responses.ts";
import { initState } from "../../open-sse/translator/index.ts";
import { FORMATS } from "../../open-sse/translator/formats.ts";
import { toolArgsNeedNormalization } from "../../open-sse/translator/response/openai-responses/pureHelpers.ts";
import { plaintextCollaborationFields } from "../../open-sse/translator/response/openai-responses/collaborationPlaintextMarker.ts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug"] as const) console[k] = () => {};

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
type Rec = Record<string, any>;
const flat = (out: unknown): Rec[] => (Array.isArray(out) ? out : out ? [out] : []) as Rec[];

// --- non-streaming: incomplete finish reasons, explicit cache 0 --------------------------------
{
  const body = (
    status: string,
    reason?: string,
    output: Rec[] = [{ type: "message", content: [{ type: "output_text", text: "half" }] }]
  ) => ({
    object: "response",
    status,
    ...(reason ? { incomplete_details: { reason } } : {}),
    output,
    usage: { input_tokens: 10, output_tokens: 5, input_tokens_details: { cached_tokens: 0 } },
  });
  const t = (b: Rec) =>
    translateNonStreamingResponse(b, FORMATS.OPENAI_RESPONSES, FORMATS.OPENAI) as Rec;
  check(
    "incomplete max_output_tokens -> length",
    t(body("incomplete", "max_output_tokens")).choices[0].finish_reason === "length"
  );
  check(
    "incomplete content_filter -> content_filter",
    t(body("incomplete", "content_filter")).choices[0].finish_reason === "content_filter"
  );
  check("completed -> stop", t(body("completed")).choices[0].finish_reason === "stop");
  const tools = t(
    body("incomplete", "max_output_tokens", [
      { type: "function_call", call_id: "c", name: "f", arguments: "{}" },
    ])
  );
  check("tool calls still win", tools.choices[0].finish_reason === "tool_calls");
  check(
    "explicit cached_tokens 0 kept",
    t(body("completed")).usage.prompt_tokens_details?.cached_tokens === 0,
    JSON.stringify(t(body("completed")).usage)
  );
  const none = t({
    object: "response",
    status: "completed",
    output: [],
    usage: { input_tokens: 3, output_tokens: 1 },
  });
  check("no cache figure -> no details", none.usage.prompt_tokens_details === undefined);
  // Schema-aware cleanup on the non-streamed answer.
  const schemas = new Map([
    [
      "Agent",
      {
        type: "object",
        properties: { prompt: { type: "string" }, isolation: { type: "string", enum: ["remote"] } },
        required: ["prompt"],
      },
    ],
  ]);
  const cleaned = translateNonStreamingResponse(
    {
      object: "response",
      status: "completed",
      output: [
        {
          type: "function_call",
          call_id: "a",
          name: "Agent",
          arguments: JSON.stringify({ prompt: "p", isolation: null }),
        },
      ],
    },
    FORMATS.OPENAI_RESPONSES,
    FORMATS.OPENAI,
    null,
    schemas
  ) as Rec;
  check(
    "non-stream: null omit value removed",
    cleaned.choices[0].message.tool_calls[0].function.arguments === '{"prompt":"p"}',
    cleaned.choices[0].message.tool_calls[0].function.arguments
  );
}

// --- streaming Responses -> Chat ---------------------------------------------------------------
const stream = (events: Rec[], toolSchemas?: Map<string, Rec>) => {
  const state: Rec = { toolSchemas };
  const out: Rec[] = [];
  for (const e of events) out.push(...flat(openaiResponsesToOpenAIResponse(e, state)));
  out.push(...flat(openaiResponsesToOpenAIResponse(null, state)));
  return { out, state };
};
{
  const done = (status: string, extra: Rec = {}) => ({
    type: "response.done",
    response: { status, ...extra },
  });
  const text = { type: "response.output_text.delta", delta: "hi" };
  const a = stream([text, done("completed", { usage: { input_tokens: 4, output_tokens: 2 } })]);
  const finals = a.out.filter((c) => c.choices?.[0]?.finish_reason);
  check(
    "response.done completed -> one stop",
    finals.length === 1 &&
      finals[0].choices[0].finish_reason === "stop" &&
      finals[0].usage?.prompt_tokens === 4
  );
  const b = stream([
    text,
    done("incomplete", { incomplete_details: { reason: "max_output_tokens" } }),
  ]);
  check(
    "response.done incomplete -> length",
    b.out.some((c) => c.choices?.[0]?.finish_reason === "length")
  );
  const c = stream([text, done("failed", { error: { message: "boom" } })]);
  check(
    "response.done failed -> upstream error",
    !!c.state.upstreamError && !c.out.some((x) => x.choices?.[0]?.finish_reason === "stop")
  );
  const d = stream([text, done("cancelled")]);
  check("response.done cancelled -> upstream error", !!d.state.upstreamError);
  const e = stream([
    text,
    { type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 1 } } },
    done("completed"),
  ]);
  check(
    "response.done after completed does not fire twice",
    e.out.filter((x) => x.choices?.[0]?.finish_reason).length === 1
  );

  const usage = (u: Rec) =>
    stream([text, { type: "response.completed", response: { usage: u } }]).out.find((x) => x.usage)
      ?.usage;
  check(
    "stream: explicit cached_tokens 0 kept",
    usage({ input_tokens: 5, output_tokens: 1, input_tokens_details: { cached_tokens: 0 } })
      ?.prompt_tokens_details?.cached_tokens === 0
  );
  const nested = usage({
    input_tokens: 5,
    output_tokens: 1,
    input_tokens_details: { cached_tokens: 2, cache_creation_tokens: 3 },
  });
  check(
    "stream: nested cache write kept",
    nested?.prompt_tokens_details?.cache_creation_tokens === 3 &&
      nested.prompt_tokens_details.cached_tokens === 2,
    JSON.stringify(nested)
  );
  check(
    "stream: no figures -> no details",
    usage({ input_tokens: 5, output_tokens: 1 })?.prompt_tokens_details === undefined
  );
  const anth = usage({
    input_tokens: 5,
    output_tokens: 1,
    cache_read_input_tokens: 7,
    cache_creation_input_tokens: 2,
  });
  check(
    "stream: Messages-shape cache counted into prompt",
    anth?.prompt_tokens === 14 &&
      anth.prompt_tokens_details.cached_tokens === 7 &&
      anth.prompt_tokens_details.cache_creation_tokens === 2,
    JSON.stringify(anth)
  );
}

// --- held tool arguments: null omit values never reach the client ------------------------------
{
  const schema = {
    type: "object",
    properties: { prompt: { type: "string" }, isolation: { type: "string", enum: ["remote"] } },
    required: ["prompt"],
  };
  const schemas = new Map([
    ["Task", schema],
    ["Plain", { type: "object", properties: { q: { type: "string" } } }],
  ]);
  check("optional enum without default -> held", toolArgsNeedNormalization("Task", schema));
  check("plain schema -> streams", !toolArgsNeedNormalization("Plain", schemas.get("Plain")));
  check("Agent held without schema", toolArgsNeedNormalization("Agent", undefined));
  const call = (name: string, deltas: string[], doneArgs?: string) => [
    {
      type: "response.output_item.added",
      item: { type: "function_call", call_id: `c_${name}`, name },
    },
    ...deltas.map((d) => ({ type: "response.function_call_arguments.delta", delta: d })),
    {
      type: "response.output_item.done",
      item: {
        type: "function_call",
        call_id: `c_${name}`,
        name,
        arguments: doneArgs ?? deltas.join(""),
      },
    },
  ];
  const args = (out: Rec[]) =>
    out
      .flatMap((c) => c.choices?.[0]?.delta?.tool_calls ?? [])
      .map((t: Rec) => t.function?.arguments ?? "")
      .join("");
  const held = stream(
    [
      ...call("Task", ['{"prompt":"p",', '"isolation":null}']),
      { type: "response.completed", response: {} },
    ],
    schemas
  );
  check(
    "held call: cleaned arguments sent once",
    args(held.out) === '{"prompt":"p"}',
    args(held.out)
  );
  const plain = stream(
    [...call("Plain", ['{"q":', '"x"}']), { type: "response.completed", response: {} }],
    schemas
  );
  check(
    "other tools still stream deltas",
    args(plain.out) === '{"q":"x"}' &&
      plain.out.filter((c) => c.choices?.[0]?.delta?.tool_calls?.[0]?.function?.arguments)
        .length === 2
  );
  const empty = stream(
    [
      ...call("Task", ['{"prompt":"p","isolation":null}'], ""),
      { type: "response.completed", response: {} },
    ],
    schemas
  );
  check(
    "empty done arguments fall back to the held buffer",
    args(empty.out) === '{"prompt":"p"}',
    args(empty.out)
  );
  // Stream cut before output_item.done: the held call is still sent, then the finish.
  const cut = stream(call("Task", ['{"prompt":"p","isolation":null}']).slice(0, 2), schemas);
  check(
    "cut stream flushes the held call",
    args(cut.out) === '{"prompt":"p"}' &&
      cut.out.at(-1)?.choices?.[0]?.finish_reason === "tool_calls",
    JSON.stringify(cut.out.at(-1))
  );
  const two = stream(
    [
      ...call("Task", ['{"prompt":"a","isolation":null}']),
      ...call("Plain", ['{"q":"b"}']),
      { type: "response.completed", response: {} },
    ],
    schemas
  );
  const indexes = two.out
    .flatMap((c) => c.choices?.[0]?.delta?.tool_calls ?? [])
    .map((t: Rec) => t.index);
  check(
    "two calls keep their own indexes",
    JSON.stringify([...new Set(indexes)]) === "[0,1]",
    JSON.stringify(indexes)
  );

  // The answer ends before the held call's output_item.done: the call is still sent, once, with
  // its arguments (from the final snapshot when it has them), before the finish chunk.
  const argChunks = (out: Rec[]) =>
    out.filter((c) => c.choices?.[0]?.delta?.tool_calls?.[0]?.function?.arguments);
  const finishOf = (out: Rec[]) => out.filter((c) => c.choices?.[0]?.finish_reason);
  const ends: [string, (name: string) => Rec, string][] = [
    [
      "completed without output[]",
      () => ({ type: "response.completed", response: {} }),
      "tool_calls",
    ],
    [
      "completed with output[]",
      (name) => ({
        type: "response.completed",
        response: {
          output: [
            {
              type: "function_call",
              call_id: `c_${name}`,
              name,
              arguments: '{"prompt":"snap","isolation":null}',
            },
          ],
        },
      }),
      "tool_calls",
    ],
    [
      "incomplete",
      () => ({
        type: "response.incomplete",
        response: { incomplete_details: { reason: "max_output_tokens" } },
      }),
      "length",
    ],
    [
      "response.done completed",
      () => ({ type: "response.done", response: { status: "completed" } }),
      "tool_calls",
    ],
    [
      "response.done incomplete",
      () => ({ type: "response.done", response: { status: "incomplete" } }),
      "length",
    ],
  ];
  for (const name of ["Task", "Agent"]) {
    for (const [label, end, reason] of ends) {
      const deltas = ['{"prompt":"p",', '"isolation":null}'];
      const r = stream([...call(name, deltas).slice(0, 3), end(name)], schemas);
      // Both are held: null "omit" values are removed for Task (its schema) and Agent alike.
      const expected = label === "completed with output[]" ? '{"prompt":"snap"}' : '{"prompt":"p"}';
      const finals = finishOf(r.out);
      const lastArgs = r.out.indexOf(argChunks(r.out).at(-1) as Rec);
      check(
        `no output_item.done, ${label}: ${name} arguments sent once before the finish`,
        args(r.out) === expected &&
          argChunks(r.out).length === 1 &&
          finals.length === 1 &&
          finals[0].choices[0].finish_reason === reason &&
          lastArgs >= 0 &&
          lastArgs < r.out.indexOf(finals[0]),
        `${args(r.out)} ${JSON.stringify(finals.map((c) => c.choices[0].finish_reason))}`
      );
    }
  }
  // Normal order, and the completed snapshot echoing the call: still exactly once.
  for (const name of ["Task", "Agent"]) {
    const deltas = ['{"prompt":"p",', '"x":1}'];
    const normal = stream(
      [
        ...call(name, deltas),
        {
          type: "response.completed",
          response: {
            output: [
              { type: "function_call", call_id: `c_${name}`, name, arguments: deltas.join("") },
            ],
          },
        },
      ],
      schemas
    );
    check(
      `normal order: ${name} arguments sent exactly once`,
      args(normal.out) === '{"prompt":"p","x":1}' && argChunks(normal.out).length === 1,
      args(normal.out)
    );
    // A late output_item.done after the completed event sends nothing again.
    const late = stream(
      [...call(name, deltas).slice(0, 3), { type: "response.completed", response: {} }].concat(
        call(name, deltas).slice(3)
      ),
      schemas
    );
    const finalAt = late.out.indexOf(finishOf(late.out)[0]);
    check(
      `late output_item.done: ${name} arguments not repeated`,
      args(late.out) === '{"prompt":"p","x":1}' &&
        argChunks(late.out).length === 1 &&
        finalAt === late.out.length - 1,
      `${args(late.out)} finalAt=${finalAt}/${late.out.length}`
    );
  }
  // A held call open at the end, plus another call only in the snapshot: both, in index order.
  const mixed = stream(
    [
      ...call("Task", ['{"prompt":"a","isolation":null}']).slice(0, 2),
      {
        type: "response.completed",
        response: {
          output: [
            { type: "function_call", call_id: "c_Task", name: "Task", arguments: "" },
            { type: "function_call", call_id: "c_other", name: "Plain", arguments: '{"q":"b"}' },
          ],
        },
      },
    ],
    schemas
  );
  const mixedCalls = mixed.out.flatMap((c) => c.choices?.[0]?.delta?.tool_calls ?? []);
  check(
    "held call then snapshot-only call keep indexes 0 and 1",
    JSON.stringify(mixedCalls.map((t: Rec) => [t.index, t.function?.arguments])) ===
      '[[0,""],[0,"{\\"prompt\\":\\"a\\"}"],[1,""],[1,"{\\"q\\":\\"b\\"}"]]' &&
      finishOf(mixed.out).length === 1,
    JSON.stringify(mixedCalls.map((t: Rec) => [t.index, t.function?.arguments]))
  );
  // A call whose name only comes in the final snapshot: header and arguments are sent there.
  const deferred = stream(
    [
      {
        type: "response.output_item.added",
        item: { type: "function_call", call_id: "c_d", name: "" },
      },
      { type: "response.function_call_arguments.delta", delta: '{"q":"z"}' },
      {
        type: "response.completed",
        response: {
          output: [{ type: "function_call", call_id: "c_d", name: "Plain", arguments: "" }],
        },
      },
    ],
    schemas
  );
  const dCalls = deferred.out.flatMap((c) => c.choices?.[0]?.delta?.tool_calls ?? []);
  check(
    "unnamed call named by the snapshot is sent with its arguments",
    dCalls.length === 1 &&
      dCalls[0].id === "c_d" &&
      dCalls[0].function?.name === "Plain" &&
      dCalls[0].function?.arguments === '{"q":"z"}' &&
      finishOf(deferred.out)[0]?.choices[0].finish_reason === "tool_calls",
    JSON.stringify(dCalls)
  );
}

// --- Chat -> Responses: text after a closed message goes to a fresh item -------------------------
{
  const state: Rec = initState(FORMATS.OPENAI_RESPONSES);
  const events: Rec[] = [];
  const push = (chunk: Rec | null) =>
    events.push(...flat(openaiToOpenAIResponsesResponse(chunk, state)));
  const c = (delta: Rec, finish: string | null = null) => ({
    id: "x",
    model: "m",
    choices: [{ index: 0, delta, finish_reason: finish }],
  });
  push(c({ content: "before " }));
  push(
    c({
      tool_calls: [
        { index: 0, id: "call_1", type: "function", function: { name: "f", arguments: "{}" } },
      ],
    })
  );
  push(c({ content: "after" }));
  push(c({ content: " more" }));
  push({
    ...c({}, "tool_calls"),
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });
  push(c({}));
  const flatEvents = events.flatMap((e) =>
    e && typeof e === "object" && "event" in e ? [e.data ?? e] : [e]
  );
  const all = flatEvents
    .map((e: Rec) => (typeof e === "string" ? null : e))
    .filter(Boolean) as Rec[];
  const doneIdx = new Set<number>();
  let violation = false;
  for (const e of all) {
    const ev = e.type ?? e.event;
    if (ev === "response.output_item.done") doneIdx.add(e.output_index);
    if (ev === "response.output_text.delta" && doneIdx.has(e.output_index)) violation = true;
  }
  check(
    "no text delta on a finished item",
    !violation,
    JSON.stringify(
      all.filter((e) => (e.type ?? "").includes("output")).map((e) => [e.type, e.output_index])
    ).slice(0, 300)
  );
  const textItems = all
    .filter((e) => e.type === "response.output_item.added" && e.item?.type === "message")
    .map((e) => e.output_index);
  check(
    "post-close text gets exactly one new message item",
    textItems.length === 2 && textItems[0] !== textItems[1],
    JSON.stringify(textItems)
  );
  const completed = all.find((e) => e.type === "response.completed");
  const texts = (completed?.response?.output ?? [])
    .filter((o: Rec) => o.type === "message")
    .map((o: Rec) => o.content?.[0]?.text);
  check(
    "tail text kept in response.completed",
    texts.includes("after more"),
    JSON.stringify(texts)
  );
}

// --- collaboration plaintext marker ------------------------------------------------------------
{
  check(
    "collaboration spawn_agent gets the marker",
    JSON.stringify(plaintextCollaborationFields("collaboration", "spawn_agent")) ===
      '{"encrypted_function_args":[]}'
  );
  check(
    "other calls get nothing",
    Object.keys(plaintextCollaborationFields("collaboration", "other")).length === 0 &&
      Object.keys(plaintextCollaborationFields(undefined, "spawn_agent")).length === 0
  );
  const state: Rec = {
    ...initState(FORMATS.OPENAI_RESPONSES),
    requestToolIdentityMap: new Map([
      ["collaboration__spawn_agent", { namespace: "collaboration", name: "spawn_agent" }],
    ]),
  };
  const events: Rec[] = [];
  const push = (chunk: Rec | null) =>
    events.push(...flat(openaiToOpenAIResponsesResponse(chunk, state)));
  push({
    id: "y",
    model: "m",
    choices: [
      {
        index: 0,
        delta: {
          tool_calls: [
            {
              index: 0,
              id: "c9",
              type: "function",
              function: { name: "collaboration__spawn_agent", arguments: '{"message":"hi"}' },
            },
          ],
        },
        finish_reason: null,
      },
    ],
  });
  push({
    id: "y",
    model: "m",
    choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });
  const doneItem = events
    .map((e: Rec) => e.data ?? e)
    .find(
      (e: Rec) => e.type === "response.output_item.done" && e.item?.type === "function_call"
    )?.item;
  check(
    "streamed collaboration call carries the marker",
    doneItem?.namespace === "collaboration" &&
      Array.isArray(doneItem?.encrypted_function_args) &&
      doneItem.encrypted_function_args.length === 0,
    JSON.stringify(doneItem)
  );
}

write(failed ? `\nFAIL  ${failed} check(s) failed` : "\nPASS  all Responses answer checks");
process.exit(failed ? 1 : 0);
