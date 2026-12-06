// A tool schema whose local definitions each refer to the next one twice doubled with every
// level when the Gemini schema cleaner inlined it: about 1.5 KB of $defs became 3.9 MB and five
// seconds of blocked server at 17 levels, twice that at 18. Inlining now stops at a fixed amount
// of copied schema; a further $ref is left open ({}), as a cyclic one already was. Ordinary
// schemas with $ref give the same result as before. Fake data only; no network. Run from the
// repository root:
//   sh tests/checks/run.sh check-w2-gemini-schema-refs.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { cleanJSONSchemaForAntigravity } = await import("../../open-sse/translator/helpers/geminiHelper.ts");
const { translateRequest, initTranslators } = await import("../../open-sse/translator/index.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");
await initTranslators();

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

// ---- ordinary schemas: the same bytes as before ---------------------------------------------
const shapes: Array<[string, unknown, string]> = [
  ["a definition used twice is inlined at both places", {
    type: "object",
    properties: { from: { $ref: "#/$defs/place" }, to: { $ref: "#/$defs/place" } },
    required: ["from"],
    $defs: { place: { type: "object", properties: { city: { type: "string" }, zip: { type: "string" } }, required: ["city"] } },
  }, '{"type":"object","properties":{"from":{"type":"object","properties":{"city":{"type":"string"},"zip":{"type":"string"}},"required":["city"]},"to":{"type":"object","properties":{"city":{"type":"string"},"zip":{"type":"string"}},"required":["city"]}},"required":["from"]}'],
  ["nested definitions are inlined", {
    type: "object",
    properties: { order: { $ref: "#/definitions/order" } },
    definitions: {
      order: { type: "object", properties: { items: { type: "array", items: { $ref: "#/definitions/item" } }, note: { type: "string" } } },
      item: { type: "object", properties: { sku: { type: "string" }, count: { type: "integer", minimum: 1 } } },
    },
  }, '{"type":"object","properties":{"order":{"type":"object","properties":{"items":{"type":"array","items":{"type":"object","properties":{"sku":{"type":"string"},"count":{"type":"integer","minimum":1}}}},"note":{"type":"string"}}}}}'],
  ["a cyclic reference is left open", {
    type: "object",
    properties: { node: { $ref: "#/$defs/node" } },
    $defs: { node: { type: "object", properties: { name: { type: "string" }, child: { $ref: "#/$defs/node" } } } },
  }, '{"type":"object","properties":{"node":{"type":"object","properties":{"name":{"type":"string"},"child":{}}}}}'],
  ["words beside a $ref win over the definition", {
    type: "object",
    properties: { mode: { $ref: "#/$defs/mode", description: "how to run" } },
    $defs: { mode: { type: "string", enum: ["fast", "slow"], description: "the mode" } },
  }, '{"type":"object","properties":{"mode":{"type":"string","enum":["fast","slow"],"description":"how to run"}}}'],
  ["an unknown reference is dropped", {
    type: "object",
    properties: { a: { $ref: "#/$defs/missing", description: "kept" }, b: { $ref: "#/properties/a" } },
  }, '{"type":"object","properties":{"a":{"description":"kept"},"b":{}}}'],
];
for (const [name, schema, expected] of shapes) {
  const got = JSON.stringify(cleanJSONSchemaForAntigravity(schema));
  check(`ordinary schema: ${name}`, got === expected, got === expected ? "" : got.slice(0, 160));
}

// ---- definitions that each refer to the next one twice ---------------------------------------
function chain(levels: number) {
  const defs: Record<string, unknown> = {};
  for (let i = 0; i < levels; i++) {
    defs[`d${i}`] =
      i === levels - 1
        ? { type: "string" }
        : { type: "object", properties: { a: { $ref: `#/$defs/d${i + 1}` }, b: { $ref: `#/$defs/d${i + 1}` } } };
  }
  return { type: "object", properties: { root: { $ref: "#/$defs/d0" } }, $defs: defs };
}

let tooSlow = false;
for (const levels of [18, 40]) {
  if (tooSlow) {
    check(`${levels} levels of doubling references stay small and quick`, false, "not run: the case before was too slow");
    continue;
  }
  const schema = chain(levels);
  const started = performance.now();
  const bytes = JSON.stringify(cleanJSONSchemaForAntigravity(schema)).length;
  const ms = Math.round(performance.now() - started);
  const ok = ms < 1500 && bytes < 1_000_000;
  if (!ok) tooSlow = true;
  check(`${levels} levels of doubling references stay small and quick`, ok,
    `${JSON.stringify(schema).length} bytes in, ${bytes} bytes out, ${ms} ms`);
}

if (!tooSlow) {
  // The same schema as a client's tool on the Claude to Gemini path.
  const started = performance.now();
  let detail = "";
  let ok = false;
  try {
    const out = translateRequest(FORMATS.CLAUDE, FORMATS.GEMINI, "gemini-2.5-pro", {
      messages: [{ role: "user", content: "hi" }],
      tools: [{ name: "f", description: "d", input_schema: chain(40) }],
    }, true, null, "gemini", null) as Record<string, any>;
    const ms = Math.round(performance.now() - started);
    const bytes = JSON.stringify(out).length;
    ok = ms < 1500 && bytes < 1_000_000 && out.tools?.[0]?.functionDeclarations?.[0]?.name === "f";
    detail = `${bytes} bytes, ${ms} ms`;
  } catch (error) {
    detail = `threw ${(error as Error).message}`;
  }
  check("Claude to Gemini: a tool with 40 levels of doubling references is translated quickly", ok, detail);
}

process.stdout.write(failed ? `${failed} failed\n` : "all passed\n");
process.exit(failed ? 1 : 0);
