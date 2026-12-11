// Tool schemas for Gemini / Antigravity and Codex: all-literal unions keep every value with a
// proper type, numeric enums keep their range, non-object schema shapes (bare type names,
// properties lists, tuple items) are coerced, and `$ref` inlining stays fast on a fan-out.
// No network.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-claude-translate-schema-shapes.mts
import { cleanJSONSchemaForAntigravity } from "../../open-sse/translator/helpers/geminiHelper.ts";
import { coerceSchemaValueShapes } from "../../open-sse/translator/helpers/schemaValueShapes.ts";
import { mergeLiteralUnions } from "../../open-sse/translator/helpers/schemaLiteralUnions.ts";
import { normalizeCodexTools } from "../../open-sse/executors/codex/tools.ts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug"] as const) console[k] = () => {};

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
type Rec = Record<string, any>;
const clean = (props: Rec) =>
  (cleanJSONSchemaForAntigravity({ type: "object", properties: props }) as Rec).properties;

// --- literal unions ------------------------------------------------------------------------------
{
  const p = clean({
    level: { anyOf: [{ const: 0 }, { const: 1 }, { const: 2 }, { type: "null" }] },
    mode: { oneOf: [{ const: "fast" }, { const: "slow" }, { enum: ["auto", "fast"] }] },
    flag: { anyOf: [{ const: true }, { const: false }] },
    ratio: { anyOf: [{ const: 0.5 }, { const: 2 }] },
    mixed: { anyOf: [{ const: 1 }, { const: "one" }] },
    numStr: { anyOf: [{ type: "string", const: "1" }, { const: 2 }] },
    structural: {
      anyOf: [{ type: "object", properties: { a: { type: "string" } } }, { const: "x" }],
    },
  });
  check(
    "integer literals -> bounded integer",
    p.level.type === "integer" && p.level.minimum === 0 && p.level.maximum === 2 && !p.level.anyOf,
    JSON.stringify(p.level)
  );
  check(
    "string literals keep every value once",
    p.mode.type === "string" && JSON.stringify(p.mode.enum) === '["fast","slow","auto"]',
    JSON.stringify(p.mode)
  );
  check("boolean literals -> boolean", p.flag.type === "boolean" && p.flag.enum === undefined);
  check(
    "fractional literals -> number",
    p.ratio.type === "number" && p.ratio.minimum === 0.5 && p.ratio.maximum === 2
  );
  check(
    "mixed literals -> string enum",
    p.mixed.type === "string" && JSON.stringify(p.mixed.enum) === '["1","one"]'
  );
  check(
    "declared string wins",
    p.numStr.type === "string" && JSON.stringify(p.numStr.enum) === '["1","2"]'
  );
  check(
    "structural union still flattened to the object branch",
    p.structural.type === "object" && p.structural.properties?.a?.type === "string",
    JSON.stringify(p.structural)
  );
  // Parameters named like keywords are not unions.
  const named: Rec = { type: "object", properties: { anyOf: { type: "string" } } };
  mergeLiteralUnions(named);
  check("a parameter named anyOf is untouched", named.properties.anyOf.type === "string");
  // Numeric enum keeps its range, intersected with declared bounds; a conflict adds none.
  const n = clean({
    a: { type: "integer", enum: [3, 1, 2] },
    b: { type: "integer", enum: [1, 5, 9], minimum: 2 },
    c: { type: "integer", enum: [10], maximum: 3 },
  });
  check("numeric enum -> range", n.a.minimum === 1 && n.a.maximum === 3 && n.a.enum === undefined);
  check("range intersected with declared minimum", n.b.minimum === 2 && n.b.maximum === 9);
  check("empty intersection adds no bounds", n.c.minimum === undefined && n.c.maximum === 3);
}

// --- value shapes ----------------------------------------------------------------------------------
{
  const schema = {
    type: "object",
    properties: {
      value: "object",
      count: "INTEGER",
      odd: "int32",
      list: { type: "array", items: "string" },
      tuple: {
        type: "array",
        items: [{ type: "string" }, { type: "object", properties: { k: { type: "number" } } }],
      },
      either: { anyOf: ["integer", { type: "string" }] },
      on: true,
      nothing: null,
      def: { type: "string", default: "object", enum: ["a"] },
    },
  };
  const before = JSON.stringify(schema);
  const out = coerceSchemaValueShapes(schema) as Rec;
  check("input never mutated", JSON.stringify(schema) === before);
  const pp = out.properties;
  check("bare type name -> schema", pp.value.type === "object" && pp.count.type === "integer");
  check("unknown type name -> string", pp.odd.type === "string");
  check("string items -> schema", pp.list.items.type === "string");
  check(
    "tuple items -> most informative variant",
    pp.tuple.items.type === "object" && pp.tuple.items.properties.k.type === "number"
  );
  check("strings inside anyOf -> schemas", pp.either.anyOf[0].type === "integer");
  check("boolean schema kept for Codex", pp.on === true);
  check("null property -> string schema", pp.nothing.type === "string");
  check("data keywords untouched", pp.def.default === "object" && pp.def.enum[0] === "a");
  const ok = { type: "object", properties: { a: { type: "string" } } };
  check("already valid schema returned as is", coerceSchemaValueShapes(ok) === ok);
  const list = coerceSchemaValueShapes({
    type: "object",
    properties: ["a", { name: "b", type: "integer" }, { nope: 1 }, "", "__proto__"],
  }) as Rec;
  check(
    "properties list -> map",
    JSON.stringify(Object.keys(list.properties)) === '["a","b","__proto__"]' &&
      list.properties.b.type === "integer",
    JSON.stringify(Object.keys(list.properties))
  );
  check(
    "__proto__ name stays a plain key",
    Object.getPrototypeOf(list.properties) === Object.prototype
  );
  const g = clean({ on: true, slot: { type: "array", items: false }, v: "number" });
  check("Gemini: boolean property -> string schema", g.on.type === "string");
  // The boolean is dropped; Gemini needs an items schema on an array, so the default one follows.
  check(
    "Gemini: boolean items dropped",
    g.slot.items !== false && g.slot.items?.type === "string",
    JSON.stringify(g.slot)
  );
  check("Gemini: bare type name works", g.v.type === "number");
  let deep: Rec = { type: "string" };
  for (let i = 0; i < 3000; i++) deep = { type: "object", properties: { n: deep } };
  let threw = false;
  try {
    coerceSchemaValueShapes(deep);
  } catch {
    threw = true;
  }
  check("very deep schema does not overflow", !threw);
}

// --- Codex tools ---------------------------------------------------------------------------------------
{
  const body: Rec = {
    tools: [
      {
        type: "function",
        name: "f",
        parameters: {
          type: "object",
          properties: { v: "object", t: { type: "array", items: ["string"] } },
        },
      },
      {
        type: "namespace",
        name: "mcp__x",
        tools: [{ name: "g", parameters: { type: "object", properties: { w: "integer" } } }],
      },
    ],
  };
  normalizeCodexTools(body);
  const f = body.tools.find((t: Rec) => t.name === "f");
  check(
    "Codex: function tool shapes coerced",
    f?.parameters?.properties?.v?.type === "object" &&
      f.parameters.properties.t.items.type === "string",
    JSON.stringify(f?.parameters)
  );
  const ns = body.tools.find((t: Rec) => t.type === "namespace");
  check(
    "Codex: namespace sub-tool shapes coerced",
    ns?.tools?.[0]?.parameters?.properties?.w?.type === "integer"
  );
}

// --- $ref fan-out stays fast -------------------------------------------------------------------------
{
  const defs: Rec = {};
  for (let i = 0; i < 12; i++) {
    defs[`d${i}`] =
      i === 11
        ? { type: "object", properties: { leaf: { type: "string" } } }
        : {
            type: "object",
            properties: { a: { $ref: `#/$defs/d${i + 1}` }, b: { $ref: `#/$defs/d${i + 1}` } },
          };
  }
  const t0 = performance.now();
  const out = cleanJSONSchemaForAntigravity({
    $defs: defs,
    type: "object",
    properties: { root: { $ref: "#/$defs/d0" } },
  }) as Rec;
  const ms = performance.now() - t0;
  write(`INFO  12-level doubling $ref fan-out cleaned in ${ms.toFixed(1)} ms`);
  check("fan-out finishes quickly", ms < 1500, `${ms.toFixed(1)} ms`);
  check("fan-out output has no $ref", !JSON.stringify(out).includes("$ref"));
  // A $ref with siblings keeps both.
  const sib = cleanJSONSchemaForAntigravity({
    $defs: { s: { type: "string", description: "from def" } },
    type: "object",
    properties: { x: { $ref: "#/$defs/s", description: "own" } },
  }) as Rec;
  check(
    "$ref siblings override the definition",
    sib.properties.x.type === "string" && sib.properties.x.description === "own"
  );
  // Typical tool: cost per schema.
  const typical = {
    type: "object",
    properties: Object.fromEntries(
      Array.from({ length: 20 }, (_, i) => [
        `p${i}`,
        { anyOf: [{ const: "a" }, { const: "b" }], description: "x" },
      ])
    ),
  };
  const t1 = performance.now();
  for (let i = 0; i < 500; i++) cleanJSONSchemaForAntigravity(typical);
  write(`INFO  20-property schema cleaned in ${((performance.now() - t1) / 500).toFixed(3)} ms`);
}

write(failed ? `\nFAIL  ${failed} check(s) failed` : "\nPASS  all schema shape checks");
process.exit(failed ? 1 : 0);
