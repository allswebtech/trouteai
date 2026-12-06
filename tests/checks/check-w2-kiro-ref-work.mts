// A tool schema for Kiro has its local `$ref`s inlined (open-sse/utils/kiroSanitizer.ts), up to
// 8 levels deep. A definition that refers to itself from several properties grew with the
// power of that count: a schema of a few hundred bytes became tens of megabytes of tool list,
// built on the event loop for every request that carried it. The inlining now stops following
// references after a fixed amount of inlined schema; a normal schema is cleaned as before.
// In-process, no server.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-kiro-ref-work.mts
import { sanitizeKiroTools } from "../../open-sse/utils/kiroSanitizer.ts";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const clean = (schema: unknown) =>
  sanitizeKiroTools([{ toolSpecification: { name: "probe", inputSchema: { json: schema } } }])
    .tools[0].toolSpecification.inputSchema.json;

// A definition used twice, and a recursive list, are inlined as before.
{
  const out = clean({
    type: "object",
    properties: { a: { $ref: "#/$defs/Item" }, b: { $ref: "#/$defs/Item" } },
    $defs: { Item: { type: "object", properties: { n: { type: "integer" } }, required: ["n"] } },
  });
  check(
    "a definition used twice: both places get its shape",
    JSON.stringify(out) ===
      '{"type":"object","properties":{"a":{"type":"object","properties":{"n":{"type":"integer"}},"required":["n"]},"b":{"type":"object","properties":{"n":{"type":"integer"}},"required":["n"]}},"required":[]}',
    JSON.stringify(out)
  );
}
{
  const node = { $ref: "#/$defs/Node" };
  const out = clean({
    type: "object",
    properties: { root: node },
    $defs: {
      Node: { type: "object", properties: { kids: { type: "array", items: node } } },
    },
  });
  const text = JSON.stringify(out);
  const levels = text.split('"kids"').length - 1;
  check("a recursive list: inlined 8 levels deep as before", levels === 8, `${levels} levels`);
}

// A definition that refers to itself from six properties.
{
  const props: Record<string, unknown> = {};
  for (let k = 0; k < 6; k++) props[`p${k}`] = { $ref: "#/$defs/Node" };
  const schema = {
    type: "object",
    properties: { root: { $ref: "#/$defs/Node" } },
    $defs: { Node: { type: "object", properties: props } },
  };
  const t0 = Date.now();
  const out = clean(schema);
  const ms = Date.now() - t0;
  const size = JSON.stringify(out).length;
  check(
    `a self-referring definition of ${JSON.stringify(schema).length} bytes stays small and fast`,
    ms < 500 && size < 2 * 1024 * 1024,
    `${ms} ms, ${size} bytes out`
  );
}

if (failed) process.exitCode = 1;
