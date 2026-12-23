// Responses <-> Chat tool translation: namespace wire names (default `functions` namespace keeps
// bare names, namespaced tool_choice / allowed_tools / history), forced custom tool_choice,
// non-streaming custom_tool_call restore, tool schema sanitizing on the Chat leg, tool-output
// images lifted into a user message with a count/byte cap, synthesized outputs for unpaired
// function calls, and the Antigravity schema cleaner keeping parameter names. No network.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-claude-translate-responses-tools.mts
import { openaiResponsesToOpenAIRequest } from "../../open-sse/translator/request/openai-responses.ts";
import { openaiToOpenAIResponsesRequest } from "../../open-sse/translator/request/openai-responses/toResponses.ts";
import { collectResponsesCustomToolNames } from "../../open-sse/translator/request/openai-responses/additionalTools.ts";
import { flattenNamespaceToolName } from "../../open-sse/translator/request/openai-responses/namespaceFlatten.ts";
import { translateNonStreamingClientResponse } from "../../open-sse/handlers/chatCore/nonStreamingClientTranslate.ts";
import { stripInvalidSchemaConstructs } from "../../open-sse/translator/helpers/schemaCoercion.ts";
import { antigravityToOpenAIRequest } from "../../open-sse/translator/request/antigravity-to-openai.ts";
import { openaiToClaudeRequest } from "../../open-sse/translator/request/openai-to-claude.ts";

const write = (line: string) => process.stdout.write(line + "\n");
const warnings: string[] = [];
for (const k of ["log", "info", "debug"] as const) console[k] = () => {};
console.warn = (...args: unknown[]) => void warnings.push(args.map(String).join(" "));

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
type Rec = Record<string, any>;
const toChat = (body: Rec): Rec =>
  openaiResponsesToOpenAIRequest("gpt-4o", body, false, { provider: "openai" }) as Rec;
const toolNames = (r: Rec) => (r.tools ?? []).map((t: Rec) => t.function?.name ?? t.type);

// --- default "functions" namespace keeps bare leaf names --------------------------------------
{
  const ns = { type: "namespace", name: "functions", tools: [{ name: "exec" }, { name: "wait" }] };
  const r = toChat({ input: "hi", tools: [ns] });
  check(
    "functions namespace keeps bare leaf names",
    toolNames(r).join(",") === "exec,wait",
    toolNames(r).join(",")
  );
  // A flat tool already named `exec`: the request never carries two `exec` Chat tools, and the
  // name helper qualifies the namespaced one when asked about a clash.
  const r2 = toChat({ input: "hi", tools: [{ type: "function", name: "exec" }, ns] });
  const names2 = toolNames(r2);
  check(
    "flat-name clash never yields duplicate Chat names",
    new Set(names2).size === names2.length,
    names2.join(",")
  );
  check(
    "functions namespace falls back to functions__exec on a flat-name clash",
    flattenNamespaceToolName("functions", "exec", new Set(["exec"])) === "functions__exec"
  );
  const r3 = toChat({
    input: "hi",
    tools: [{ type: "namespace", name: "mcp__srv", tools: [{ name: "q" }] }],
  });
  check(
    "other namespaces still qualify",
    toolNames(r3).join(",") === "mcp__srv__q",
    toolNames(r3).join(",")
  );
  check("no namespace keeps the leaf", flattenNamespaceToolName("", "x") === "x");
  check("leaf already qualified is kept", flattenNamespaceToolName("functions", "a__b") === "a__b");
}

// --- history function_call / custom_tool_call items use the same wire names ------------------
{
  const r = toChat({
    tools: [
      {
        type: "namespace",
        name: "mcp__srv",
        tools: [{ name: "q" }, { name: "patch", type: "custom" }],
      },
      { type: "namespace", name: "functions", tools: [{ name: "exec" }] },
    ],
    input: [
      { type: "message", role: "user", content: [{ type: "input_text", text: "go" }] },
      { type: "function_call", call_id: "c1", name: "q", namespace: "mcp__srv", arguments: "{}" },
      {
        type: "function_call",
        call_id: "c2",
        name: "exec",
        namespace: "functions",
        arguments: "{}",
      },
      { type: "function_call", call_id: "c3", name: "plain", arguments: "{}" },
      { type: "function_call_output", call_id: "c1", output: "a" },
      { type: "function_call_output", call_id: "c2", output: "b" },
      { type: "function_call_output", call_id: "c3", output: "c" },
      {
        type: "custom_tool_call",
        call_id: "c4",
        name: "patch",
        namespace: "mcp__srv",
        input: "diff",
      },
      { type: "custom_tool_call_output", call_id: "c4", output: "ok" },
    ],
  });
  const calls = r.messages.filter((m: Rec) => m.tool_calls).flatMap((m: Rec) => m.tool_calls);
  const names = calls.map((c: Rec) => c.function.name).join(",");
  check(
    "history call names match declared wire names",
    names === "mcp__srv__q,exec,plain,mcp__srv__patch",
    names
  );
}

// --- tool_choice / allowed_tools with a namespace, forced custom tool -------------------------
{
  const tools = [
    { type: "namespace", name: "mcp__srv", tools: [{ name: "q" }, { name: "r" }] },
    { type: "custom", name: "apply_patch" },
  ];
  const forced = toChat({
    input: "hi",
    tools,
    tool_choice: { type: "function", name: "q", namespace: "mcp__srv" },
  });
  check(
    "namespaced tool_choice is qualified",
    forced.tool_choice?.function?.name === "mcp__srv__q",
    JSON.stringify(forced.tool_choice)
  );
  const bare = toChat({
    input: "hi",
    tools,
    tool_choice: { type: "function", name: "mcp__srv__r", namespace: "mcp__srv" },
  });
  check(
    "already-qualified tool_choice name is kept",
    bare.tool_choice?.function?.name === "mcp__srv__r"
  );
  const custom = toChat({
    input: "hi",
    tools,
    tool_choice: { type: "custom", name: "apply_patch" },
  });
  check(
    "custom tool_choice forces the function",
    custom.tool_choice?.type === "function" && custom.tool_choice?.function?.name === "apply_patch",
    JSON.stringify(custom.tool_choice)
  );
  const allowed = toChat({
    input: "hi",
    tools,
    tool_choice: {
      type: "allowed_tools",
      mode: "auto",
      tools: [{ type: "function", name: "r", namespace: "mcp__srv" }],
    },
  });
  check(
    "namespaced allowed_tools entry is qualified",
    toolNames(allowed).join(",") === "mcp__srv__r" && allowed.tool_choice === "auto",
    toolNames(allowed).join(",")
  );
  let threw = false;
  try {
    toChat({
      input: "hi",
      tools,
      tool_choice: {
        type: "allowed_tools",
        mode: "auto",
        tools: [{ type: "function", name: "zz", namespace: "mcp__srv" }],
      },
    });
  } catch {
    threw = true;
  }
  check("unknown allowed_tools entry still errors", threw);
}

// A non-streaming Responses answer through the client translation the gateway runs for it.
const restoreCustomToolCallItems = (output: unknown, customToolNames: ReadonlySet<string> | null) => {
  if (!Array.isArray(output)) return;
  const result = translateNonStreamingClientResponse({
    responseBody: { object: "response", status: "completed", output },
    responsePayloadFormat: "openai-responses",
    clientResponseFormat: "openai-responses",
    sourceFormat: "openai-responses",
    provider: "openai",
    model: "gpt-4o",
    requestBody: { input: "hi" },
    responseToolNameMap: null,
    customToolNames: customToolNames ?? undefined,
    requestToolIdentityMap: null,
    reasoningCacheScope: null,
    clientHeaders: null,
    isClaudeCodeCompatible: false,
    phase: "final",
  });
  const translated = (result.response as Rec).output;
  if (Array.isArray(translated) && translated !== output) output.splice(0, output.length, ...translated);
};

// --- custom tool names collected under their wire names; non-stream restore -------------------
{
  const names = collectResponsesCustomToolNames(
    [
      { type: "custom", name: "apply_patch" },
      { type: "namespace", name: "mcp__srv", tools: [{ type: "custom", name: "edit" }] },
      { type: "namespace", name: "functions", tools: [{ type: "custom", name: "exec" }] },
    ],
    []
  );
  check(
    "custom tool names use wire names",
    [...names].sort().join(",") === "apply_patch,exec,mcp__srv__edit",
    [...names].join(",")
  );

  const output: Rec[] = [
    {
      type: "function_call",
      name: "apply_patch",
      call_id: "a",
      arguments: JSON.stringify({ input: "*** patch" }),
    },
    { type: "function_call", name: "mcp__srv__edit", call_id: "b", arguments: { input: "x" } },
    { type: "function_call", name: "apply_patch", call_id: "c", arguments: "not json" },
    { type: "function_call", name: "other", call_id: "d", arguments: "{}" },
    { type: "message", content: [] },
  ];
  restoreCustomToolCallItems(output, names);
  check(
    "non-stream custom call becomes custom_tool_call with raw input",
    output[0].type === "custom_tool_call" &&
      output[0].input === "*** patch" &&
      !("arguments" in output[0]) &&
      output[0].status === "completed"
  );
  check(
    "object arguments unwrap input",
    output[1].type === "custom_tool_call" && output[1].input === "x"
  );
  check("non-JSON arguments pass as raw input", output[2].input === "not json");
  check(
    "other function calls untouched",
    output[3].type === "function_call" && output[3].arguments === "{}"
  );
  let threw = false;
  try {
    restoreCustomToolCallItems(null, names);
    restoreCustomToolCallItems([null, 1, "x"], names);
    restoreCustomToolCallItems(output, null);
  } catch {
    threw = true;
  }
  check("restore tolerates junk", !threw);
}

// --- tool schemas sanitized on the Chat leg ----------------------------------------------------
{
  const r = toChat({
    input: "hi",
    tools: [
      {
        type: "function",
        name: "f",
        parameters: {
          type: "object",
          properties: {
            mode: { type: "string", enum: "[MaxDepth]" },
            list: { type: "array", items: { type: "string", enum: { 0: "a", 1: "b" } } },
            locked: { type: "object", additionalProperties: false },
          },
          required: ["mode"],
        },
      },
    ],
  });
  const p = r.tools[0].function.parameters;
  check("placeholder enum dropped", !("enum" in p.properties.mode));
  check(
    "index-keyed enum becomes an array",
    JSON.stringify(p.properties.list.items.enum) === '["a","b"]'
  );
  check("boolean additionalProperties kept", p.properties.locked.additionalProperties === false);
  check("required kept", JSON.stringify(p.required) === '["mode"]');
  const slots = stripInvalidSchemaConstructs({
    type: "array",
    unevaluatedItems: "[MaxDepth]",
    contentSchema: "[Truncated]",
    description: "[MaxDepth]",
  }) as Rec;
  check("unevaluatedItems placeholder -> {}", JSON.stringify(slots.unevaluatedItems) === "{}");
  check("contentSchema placeholder -> {}", JSON.stringify(slots.contentSchema) === "{}");
  check("scalar annotation placeholder kept a string", slots.description === "[MaxDepth]");

  // Cost: a 60-tool request with nested schemas.
  const many = Array.from({ length: 60 }, (_, i) => ({
    type: "function",
    name: `t${i}`,
    parameters: {
      type: "object",
      properties: Object.fromEntries(
        Array.from({ length: 12 }, (_, j) => [
          `p${j}`,
          { type: "object", properties: { a: { type: "string", enum: ["x", "y"] } } },
        ])
      ),
    },
  }));
  const t0 = performance.now();
  for (let i = 0; i < 200; i++) toChat({ input: "hi", tools: many });
  const per = (performance.now() - t0) / 200;
  write(`INFO  60-tool Responses->Chat translation: ${per.toFixed(3)} ms per request`);
  check("60-tool translation stays cheap", per < 15, `${per.toFixed(3)} ms`);
}

// --- tool-output images lifted after the run of tool results, with caps -----------------------
{
  const img = (n: number, size = 10) => ({
    type: "input_image",
    image_url: `data:image/png;base64,${String(n).repeat(size)}`,
  });
  const body = {
    input: [
      { type: "message", role: "user", content: [{ type: "input_text", text: "look" }] },
      { type: "function_call", call_id: "a", name: "shot", arguments: "{}" },
      { type: "function_call", call_id: "b", name: "shot", arguments: "{}" },
      {
        type: "function_call_output",
        call_id: "a",
        output: [{ type: "input_text", text: "one" }, img(1)],
      },
      { type: "function_call_output", call_id: "b", output: [img(2), img(3)] },
      { type: "message", role: "user", content: [{ type: "input_text", text: "next" }] },
    ],
  };
  const r = toChat(body);
  const roles = r.messages.map((m: Rec) => m.role).join(",");
  check(
    "images go after the whole run of tool results",
    roles === "user,assistant,tool,tool,user,user",
    roles
  );
  const lifted = r.messages[4].content;
  check(
    "three image parts lifted in order",
    lifted.length === 3 &&
      lifted.every((p: Rec) => p.type === "image_url") &&
      lifted[0].image_url.url.endsWith("1111111111")
  );
  check(
    "tool text points at the lifted image",
    r.messages[2].content.includes("one") &&
      r.messages[2].content.includes("sent in the user message"),
    r.messages[2].content
  );

  // Trailing tool output: images still flushed at the end.
  const r2 = toChat({ input: body.input.slice(0, 5) });
  check(
    "trailing tool outputs still get their image message",
    r2.messages.at(-1).role === "user" && r2.messages.at(-1).content.length === 3
  );

  // A following function_call (next assistant turn) flushes first.
  const r3 = toChat({
    input: [
      ...body.input.slice(1, 5),
      { type: "function_call", call_id: "c", name: "shot", arguments: "{}" },
      { type: "function_call_output", call_id: "c", output: "done" },
    ],
  });
  const roles3 = r3.messages.map((m: Rec) => m.role).join(",");
  check(
    "next assistant turn comes after the image message",
    roles3 === "assistant,tool,tool,user,assistant,tool",
    roles3
  );

  // Count cap: keep the newest 2.
  process.env.TROUTEAI_TOOL_OUTPUT_IMAGE_MAX_COUNT = "2";
  warnings.length = 0;
  const capped = toChat(body).messages[4].content;
  check(
    "count cap keeps the newest images",
    capped[0].type === "text" &&
      capped[0].text.includes("tool_call_id: a") &&
      capped[1].type === "image_url" &&
      capped[2].type === "image_url"
  );
  check(
    "cap logs one warning",
    warnings.filter((w) => w.includes("TOOL_OUTPUT_IMAGE_CAP")).length === 1
  );
  delete process.env.TROUTEAI_TOOL_OUTPUT_IMAGE_MAX_COUNT;

  // Byte cap: the newest image alone is over budget -> all left out.
  process.env.TROUTEAI_TOOL_OUTPUT_IMAGE_MAX_BYTES = "20";
  const tiny = toChat(body).messages[4].content;
  check(
    "byte cap leaves out images over budget",
    tiny.every((p: Rec) => p.type === "text")
  );
  process.env.TROUTEAI_TOOL_OUTPUT_IMAGE_MAX_BYTES = "nonsense";
  check(
    "invalid cap value keeps the default",
    toChat(body).messages[4].content.every((p: Rec) => p.type === "image_url")
  );
  delete process.env.TROUTEAI_TOOL_OUTPUT_IMAGE_MAX_BYTES;

  // Custom tool output images too; an image without a URL stays a placeholder only.
  const r4 = toChat({
    input: [
      { type: "custom_tool_call", call_id: "p", name: "apply_patch", input: "x" },
      {
        type: "custom_tool_call_output",
        call_id: "p",
        output: [img(7), { type: "input_image", image_url: "" }],
      },
    ],
  });
  check(
    "custom tool output images lifted",
    r4.messages.at(-1).role === "user" && r4.messages.at(-1).content.length === 1
  );
  check(
    "no images -> no extra message",
    toChat({
      input: body.input
        .slice(0, 3)
        .concat([{ type: "function_call_output", call_id: "a", output: "x" }]),
    }).messages.at(-1).role === "tool"
  );

  // Through the Claude translator the tool results stay in the turn right after the assistant
  // turn (Claude requires that), and the images reach a later user turn.
  const claude = openaiToClaudeRequest(
    "claude-x",
    { ...toChat(body), max_tokens: 100 },
    false
  ) as Rec;
  const aIdx = claude.messages.findIndex((m: Rec) => m.role === "assistant");
  const afterA = claude.messages[aIdx + 1];
  const resultIds = (afterA?.content ?? [])
    .filter((b: Rec) => b.type === "tool_result")
    .map((b: Rec) => b.tool_use_id);
  check(
    "Claude leg: both tool results right after the assistant turn",
    resultIds.join(",") === "a,b",
    JSON.stringify(afterA?.content?.map((b: Rec) => b.type))
  );
  const laterImages = claude.messages
    .slice(aIdx + 1)
    .flatMap((m: Rec) => (Array.isArray(m.content) ? m.content : []))
    .filter((b: Rec) => b.type === "image");
  check(
    "Claude leg: lifted images reach a user turn",
    laterImages.length === 3,
    String(laterImages.length)
  );
}

// --- Chat -> Responses: unpaired function_call gets an empty output ----------------------------
{
  const r = openaiToOpenAIResponsesRequest(
    "gpt-5",
    {
      messages: [
        { role: "user", content: "go" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            { id: "x1", type: "function", function: { name: "f", arguments: "{}" } },
            { id: "x2", type: "function", function: { name: "f", arguments: "{}" } },
          ],
        },
        { role: "tool", tool_call_id: "x1", content: "ok" },
        { role: "tool", tool_call_id: "ghost", content: "orphan" },
      ],
    },
    false,
    {}
  ) as Rec;
  const items = r.input.filter((i: Rec) => i.type?.startsWith("function_call"));
  const outs = items.filter((i: Rec) => i.type === "function_call_output");
  check(
    "every function_call has exactly one output",
    ["x1", "x2"].every((id) => outs.filter((o: Rec) => o.call_id === id).length === 1),
    JSON.stringify(items.map((i: Rec) => [i.type, i.call_id]))
  );
  check(
    "synthesized output sits right after its call",
    (() => {
      const idx = r.input.findIndex((i: Rec) => i.type === "function_call" && i.call_id === "x2");
      return (
        r.input[idx + 1]?.type === "function_call_output" &&
        r.input[idx + 1].call_id === "x2" &&
        r.input[idx + 1].output === ""
      );
    })()
  );
  check("orphan output still dropped", !outs.some((o: Rec) => o.call_id === "ghost"));
}

// --- Antigravity schema cleaner keeps parameter names that look like keywords -----------------
{
  const params = (parameters: Rec) =>
    (
      antigravityToOpenAIRequest(
        "gpt-4o",
        { request: { tools: [{ functionDeclarations: [{ name: "tool", parameters }] }] } },
        false
      ) as Rec
    ).tools[0].function.parameters;
  const p = params({
    $schema: "x",
    title: "Args",
    type: "OBJECT",
    properties: {
      title: { type: "STRING", title: "T", "x-ui": 1 },
      const: { type: "STRING" },
      definitions: { type: "ARRAY", items: { type: "STRING", title: "i" } },
      "x-request-id": { type: "STRING" },
      nested: {
        type: "OBJECT",
        properties: { title: { type: "STRING", const: "a" } },
        required: ["title"],
      },
    },
    required: ["title", "const", "x-request-id"],
  });
  check(
    "keyword-named parameters survive",
    Object.keys(p.properties).join(",") === "title,const,definitions,x-request-id,nested",
    Object.keys(p.properties).join(",")
  );
  check(
    "their required entries survive",
    JSON.stringify(p.required) === '["title","const","x-request-id"]',
    JSON.stringify(p.required)
  );
  check(
    "meta keywords still stripped from nodes",
    p.$schema === undefined &&
      p.title === undefined &&
      p.properties.title.title === undefined &&
      p.properties.title["x-ui"] === undefined
  );
  check(
    "nested child schema cleaned",
    p.properties.definitions.items.title === undefined &&
      p.properties.nested.properties.title.const === undefined
  );
  check("nested required kept", JSON.stringify(p.properties.nested.required) === '["title"]');
}

// --- tool-output image cap: the cut point is sticky, earlier turns stay byte-identical ----------
{
  // A screenshot loop: one image per turn, each turn re-sends the whole history.
  const shot = (k: number, size: number) => [
    { type: "function_call", call_id: `s${k}`, name: "shot", arguments: "{}" },
    {
      type: "function_call_output",
      call_id: `s${k}`,
      output: [{ type: "input_image", image_url: `data:image/png;base64,${"A".repeat(size)}` }],
    },
  ];
  const session = (turns: number, sizeOf: (k: number) => number) => {
    const input: Rec[] = [
      { type: "message", role: "user", content: [{ type: "input_text", text: "go" }] },
    ];
    for (let k = 1; k <= turns; k++) input.push(...shot(k, sizeOf(k)));
    return input;
  };
  const measure = (label: string, turns: number, sizeOf: (k: number) => number, max: Rec) => {
    let prev: string[] | null = null;
    let prevDropped = 0;
    let cutMoves = 0;
    let rewritten = 0;
    let overBudget = 0;
    let maxKept = 0;
    let minKeptAfterCap = Infinity;
    for (let n = 1; n <= turns; n++) {
      const chat = toChat({ input: session(n, sizeOf) });
      const msgs = chat.messages.map((m: Rec) => JSON.stringify(m));
      const parts = chat.messages
        .filter((m: Rec) => Array.isArray(m.content))
        .flatMap((m: Rec) => m.content);
      const kept = parts.filter((p: Rec) => p.type === "image_url");
      const dropped = parts.filter(
        (p: Rec) => p.type === "text" && p.text.includes("omitted to bound")
      ).length;
      const keptBytes = kept.reduce((sum: number, p: Rec) => sum + p.image_url.url.length, 0);
      if (kept.length > max.count || keptBytes > max.bytes) overBudget++;
      maxKept = Math.max(maxKept, kept.length);
      if (dropped > 0) minKeptAfterCap = Math.min(minKeptAfterCap, kept.length);
      if (prev) {
        if (dropped !== prevDropped) cutMoves++;
        // Earlier turns are byte-identical whenever the cut did not move.
        else if (msgs.slice(0, prev.length).join("\n") !== prev.join("\n")) rewritten++;
      }
      prev = msgs;
      prevDropped = dropped;
    }
    return { label, cutMoves, rewritten, overBudget, maxKept, minKeptAfterCap };
  };

  warnings.length = 0;
  const byCount = measure("count", 60, (k) => 100 + ((k * 37) % 400), {
    count: 16,
    bytes: 20 * 1024 * 1024,
  });
  check(
    "count cap: earlier turns unchanged between two cuts",
    byCount.rewritten === 0,
    JSON.stringify(byCount)
  );
  // 60 images, cap 16, cut every 8: the cut moves at images 17, 25, 33, 41, 49, 57.
  check(
    "count cap: the cut moves once every half-cap of images",
    byCount.cutMoves === 6,
    JSON.stringify(byCount)
  );
  check(
    "count cap: never more than 16 images, at least 9 once capped",
    byCount.overBudget === 0 && byCount.maxKept === 16 && byCount.minKeptAfterCap === 9,
    JSON.stringify(byCount)
  );

  process.env.TROUTEAI_TOOL_OUTPUT_IMAGE_MAX_BYTES = "4000";
  const byBytes = measure("bytes", 60, (k) => 100 + ((k * 211) % 600), { count: 16, bytes: 4000 });
  delete process.env.TROUTEAI_TOOL_OUTPUT_IMAGE_MAX_BYTES;
  check(
    "byte cap: earlier turns unchanged between two cuts",
    byBytes.rewritten === 0,
    JSON.stringify(byBytes)
  );
  // About 24 KB over 60 turns with a 2 KB block: well under one move per turn.
  check(
    "byte cap: within budget, the cut moves only every few images",
    byBytes.overBudget === 0 && byBytes.cutMoves > 0 && byBytes.cutMoves <= 14,
    JSON.stringify(byBytes)
  );

  // A huge single newest image is still left out on its own budget.
  process.env.TROUTEAI_TOOL_OUTPUT_IMAGE_MAX_BYTES = "1000";
  const huge = toChat({ input: session(3, (k) => (k === 3 ? 5000 : 100)) })
    .messages.filter((m: Rec) => Array.isArray(m.content))
    .flatMap((m: Rec) => m.content);
  delete process.env.TROUTEAI_TOOL_OUTPUT_IMAGE_MAX_BYTES;
  check(
    "an image over the whole budget leaves out it and every older one",
    huge.filter((p: Rec) => p.type === "image_url").length === 0 &&
      huge.filter((p: Rec) => p.type === "text" && p.text.includes("omitted to bound")).length ===
        3,
    JSON.stringify(huge.map((p: Rec) => p.type))
  );
}

// --- namespace identities survive a pivot to Claude and Gemini ---------------------------------
// The Responses -> Chat step keeps {namespace, name} for each flattened name; the Claude and Gemini
// steps write their own alias map on `_toolNameMap`, so the identities travel on their own key and
// chatCore reads them from there.
{
  const { translateRequest, initTranslators } = await import("../../open-sse/translator/index.ts");
  const { extractRequestToolIdentityMap } =
    await import("../../open-sse/handlers/chatCore/requestToolIdentity.ts");
  await initTranslators?.();
  const body = {
    model: "m",
    input: "hi",
    tools: [
      {
        type: "namespace",
        name: "mcp_git",
        tools: [{ name: "exec", description: "Git", parameters: { type: "object" } }],
      },
    ],
  };
  for (const [target, model] of [
    ["claude", "claude-sonnet-4-5"],
    ["gemini", "gemini-3-pro-preview"],
  ] as const) {
    const out = translateRequest(
      "openai-responses",
      target,
      model,
      structuredClone(body),
      false,
      null,
      target
    ) as Rec;
    const ids = extractRequestToolIdentityMap(out);
    const pair = ids ? [...ids.values()][0] : null;
    check(
      `Responses -> ${target}: the namespace identity reaches chatCore`,
      ids instanceof Map && pair?.namespace === "mcp_git" && pair?.name === "exec",
      JSON.stringify(ids ? [...ids] : null)
    );
    check(
      `Responses -> ${target}: the identity map never reaches the wire`,
      !JSON.stringify(out).includes("_namespaceToolIdentityMap")
    );
  }
}

write(
  failed ? `\nFAIL  ${failed} check(s) failed` : "\nPASS  all Responses tool translation checks"
);
process.exit(failed ? 1 : 0);
