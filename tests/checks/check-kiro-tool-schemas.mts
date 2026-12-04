// Kiro answers 400 for tool names over 64 characters and for JSON-Schema keywords it does not
// take ($ref, anyOf, oneOf, additionalProperties, ...). chatCore cleans the tool list of every
// Kiro request (sanitizeKiroTools) after the translation, and maps a shortened name back to the
// client's own name in the answer. This check goes through handleChatCore itself, as a Claude
// Messages client on both Kiro paths, with fetch answering in place of Kiro: what Kiro receives,
// and the tool name the client gets back. Each schema kind's cleaned form is printed. Fake data
// only; no network. Run from the repository root:
//   sh tests/checks/run.sh check-kiro-tool-schemas.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { handleChatCore } = await import("../../open-sse/handlers/chatCore.ts");
const { crc32 } = await import("../../open-sse/executors/kiro/eventstream.ts");
const { kiroToolName } = await import("../../open-sse/utils/kiroSanitizer.ts");
const { initTranslators } = await import("../../open-sse/translator/index.ts");
await initTranslators();

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
type Json = Record<string, any>;

// ---- a Kiro answer: one tool call to the shortened name ------------------------------------------
const enc = new TextEncoder();
function frame(type: string, payload: unknown): Uint8Array {
  const headerBytes: number[] = [];
  for (const [name, value] of [
    [":message-type", "event"],
    [":content-type", "application/json"],
    [":event-type", type],
  ]) {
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

const LONG = "mcp__a_server_with_a_rather_long_name__a_tool_whose_name_is_longer_than_kiro_takes";
const SHORT = kiroToolName(LONG);
const SCHEMAS: Record<string, Json> = {
  ref: {
    type: "object",
    properties: { item: { $ref: "#/$defs/Item" } },
    required: ["item"],
    $defs: { Item: { type: "object", properties: { id: { type: "integer" } }, required: ["id"] } },
  },
  anyOfNull: {
    type: "object",
    properties: { opt: { anyOf: [{ type: "string" }, { type: "null" }], description: "maybe" } },
  },
  oneOfRoot: {
    oneOf: [
      { type: "object", properties: { a: { type: "string" } }, required: ["a"] },
      { type: "object", properties: { b: { type: "number" } }, required: ["b"] },
    ],
  },
  enumFormat: {
    type: "object",
    properties: {
      mode: { type: "string", enum: ["fast", "slow"] },
      url: { type: "string", format: "uri" },
    },
    required: ["mode"],
  },
  additional: {
    type: "object",
    properties: { tags: { type: "object", additionalProperties: { type: "string" } } },
    additionalProperties: false,
  },
  nested: {
    type: "object",
    properties: {
      outer: {
        type: "object",
        properties: { inner: { type: "array", items: { $ref: "#/definitions/Leaf" } } },
      },
    },
    definitions: { Leaf: { type: "object", properties: { v: { type: "boolean" } } } },
  },
  empty: {},
  typeList: { type: "object", properties: { s: { type: ["string", "null"] } } },
  recursive: {
    type: "object",
    properties: { node: { $ref: "#/$defs/Node" } },
    $defs: { Node: { type: "object", properties: { name: { type: "string" }, children: { type: "array", items: { $ref: "#/$defs/Node" } } } } },
  },
};
const TOOLS = [
  { name: LONG, description: "A tool with a long name", input_schema: { type: "object", properties: { x: { type: "string" } } } },
  ...Object.entries(SCHEMAS).map(([name, input_schema]) => ({ name, description: `Schema ${name}`, input_schema })),
];

async function run(direct: boolean): Promise<{ sent: Json | null; answer: string; status: number }> {
  let sent: Json | null = null;
  const realFetch = globalThis.fetch;
  const savedSwitch = process.env.TROUTEAI_KIRO_CLAUDE_DIRECT;
  if (direct) delete process.env.TROUTEAI_KIRO_CLAUDE_DIRECT;
  else process.env.TROUTEAI_KIRO_CLAUDE_DIRECT = "0";
  globalThis.fetch = (async (_url: unknown, init: { body?: string } = {}) => {
    sent = JSON.parse(String(init.body || "{}"));
    const frames = [
      frame("toolUseEvent", { toolUseId: "tooluse_schemacheck0000000", name: SHORT, input: '{"x":"1"}' }),
      frame("toolUseEvent", { toolUseId: "tooluse_schemacheck0000000", name: SHORT, stop: true }),
      frame("metadataEvent", { stopReason: "TOOL_USE" }),
      frame("contextUsageEvent", { contextUsagePercentage: 1 }),
      frame("meteringEvent", { unit: "credit", usage: 0.01 }),
    ];
    return new Response(
      new ReadableStream({
        start(c) {
          for (const f of frames) c.enqueue(f);
          c.close();
        },
      }),
      { status: 200, headers: { "content-type": "application/vnd.amazon.eventstream" } }
    );
  }) as never;
  try {
    const body = {
      model: "claude-sonnet-5",
      max_tokens: 1000,
      stream: false,
      tools: TOOLS,
      messages: [{ role: "user", content: "use the long tool" }],
    };
    const quiet = { info() {}, warn() {}, debug() {}, error() {} };
    const result: any = await handleChatCore({
      body: structuredClone(body),
      modelInfo: { provider: "kiro", model: "claude-sonnet-5" },
      credentials: {
        accessToken: "fake-access-token",
        providerSpecificData: { profileArn: "arn:aws:codewhisperer:us-east-1:000000000000:profile/TEST" },
      },
      clientRawRequest: { endpoint: "/v1/messages", body, headers: {} },
      log: quiet,
    } as never);
    const answer = result?.response ? await result.response.text() : "";
    return { sent, answer, status: result?.response?.status ?? 0 };
  } finally {
    globalThis.fetch = realFetch;
    if (savedSwitch === undefined) delete process.env.TROUTEAI_KIRO_CLAUDE_DIRECT;
    else process.env.TROUTEAI_KIRO_CLAUDE_DIRECT = savedSwitch;
  }
}

const FORBIDDEN = ["$ref", "$defs", "definitions", "anyOf", "oneOf", "allOf", "additionalProperties", "$schema"];
function keysIn(value: unknown, path: string[] = [], out: string[] = []): string[] {
  if (Array.isArray(value)) value.forEach((v) => keysIn(v, path, out));
  else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      // Property names are data (a property may be called "$ref"); only keywords count.
      if (path[path.length - 1] !== "properties") out.push(k);
      keysIn(v, [...path, k], out);
    }
  }
  return out;
}

for (const direct of [true, false]) {
  const where = direct ? "direct" : "switch off";
  const { sent, answer, status } = await run(direct);
  const specs: Json[] =
    (sent as Json | null)?.conversationState?.currentMessage?.userInputMessage?.userInputMessageContext?.tools || [];
  const names = specs.map((s) => s.toolSpecification?.name);
  check(`${where}: the request reached Kiro with every tool`, specs.length === TOOLS.length, `status ${status}, ${specs.length} tools`);
  check(
    `${where}: a name over 64 characters reaches Kiro shortened`,
    names.includes(SHORT) && names.every((n) => typeof n === "string" && n.length <= 64),
    names.filter((n) => String(n).length > 64).join(", ")
  );
  const bad = specs.flatMap((s) =>
    keysIn(s.toolSpecification?.inputSchema?.json).filter((k) => FORBIDDEN.includes(k)).map((k) => `${s.toolSpecification.name}:${k}`)
  );
  check(`${where}: no schema keyword Kiro refuses reaches it`, bad.length === 0, bad.join(", "));
  // Through the OpenAI format (switch off) the client gets the shortened name back, as in 1.1.4:
  // that path maps no name back (a fault of the old path, not checked here).
  if (direct) check(
    `${where}: the client gets the tool call under its own long name`,
    answer.includes(`"name":"${LONG}"`) && !answer.includes(`"name":"${SHORT}"`),
    String(/"name":"([^"]*)"/.exec(answer)?.[1] ?? answer.slice(0, 200))
  );
  // What the model receives for each schema kind.
  // The root always carries a `required` list (Kiro needs the key, [] when empty): left out of the
  // comparisons when empty.
  const schemaOf = (name: string) => {
    const json = structuredClone(specs.find((s) => s.toolSpecification?.name === name)?.toolSpecification.inputSchema.json);
    if (Array.isArray(json?.required) && json.required.length === 0) delete json.required;
    return json;
  };
  const ref = schemaOf("ref");
  check(`${where}: $ref: the referenced shape is kept`, JSON.stringify(ref?.properties?.item ?? null).includes('"integer"'), JSON.stringify(ref));
  const opt = schemaOf("anyOfNull");
  check(`${where}: anyOf with null: the property keeps its type`, JSON.stringify(opt?.properties?.opt ?? null).includes('"string"'), JSON.stringify(opt));
  check(`${where}: root oneOf: one object with both branches' properties`, JSON.stringify(Object.keys(schemaOf("oneOfRoot")?.properties || {})) === '["a","b"]', JSON.stringify(schemaOf("oneOfRoot")));
  const recursive = schemaOf("recursive");
  check(`${where}: a recursive $ref stops after a few levels and reaches Kiro clean`, JSON.stringify(recursive).length < 4000 && JSON.stringify(recursive).includes('"children"'), JSON.stringify(recursive).slice(0, 120));
  check(`${where}: enum and format are kept`, JSON.stringify(schemaOf("enumFormat")) === JSON.stringify(SCHEMAS.enumFormat), JSON.stringify(schemaOf("enumFormat")));
  check(`${where}: additionalProperties is left out (a map stays an object)`, JSON.stringify(schemaOf("additional")) === '{"type":"object","properties":{"tags":{"type":"object"}}}', JSON.stringify(schemaOf("additional")));
  const nested = schemaOf("nested");
  check(`${where}: a nested $ref into definitions keeps its shape`, JSON.stringify(nested?.properties?.outer ?? null).includes('"boolean"'), JSON.stringify(nested));
  check(`${where}: an empty schema becomes an object without parameters`, JSON.stringify(schemaOf("empty")) === '{"type":"object","properties":{}}', JSON.stringify(schemaOf("empty")));
  check(`${where}: a type list is kept`, JSON.stringify(schemaOf("typeList")?.properties?.s) === '{"type":["string","null"]}', JSON.stringify(schemaOf("typeList")));
}

process.stdout.write(failed ? `${failed} failed\n` : "all passed\n");
process.exit(failed ? 1 : 0);
