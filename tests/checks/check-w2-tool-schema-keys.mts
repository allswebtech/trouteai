// stripEnumDescriptions removes only the enumDescriptions field from a tool schema that a client
// sends (the Antigravity path, open-sse/executors/antigravity/executeAttempt.ts). Every other key
// must come out as it went in. A schema parsed from JSON can carry an own key named "__proto__"
// (a tool parameter of that name); copying it by plain assignment set the prototype of the copy
// instead, so the parameter vanished from the schema sent upstream. No network.
import {
  sanitizeAntigravityToolPayload,
  stripEnumDescriptions,
} from "../../open-sse/config/toolCloaking.ts";

function check(ok: boolean, label: string) {
  console.log(`${ok ? "PASS" : "FAIL"} ${label}`);
}

const schemaText =
  '{"type":"object","properties":{"__proto__":{"type":"string","enumDescriptions":["a"]},' +
  '"name":{"type":"string","enum":["x","y"],"enumDescriptions":["X","Y"]}},"required":["name"]}';
const expected =
  '{"type":"object","properties":{"__proto__":{"type":"string"},' +
  '"name":{"type":"string","enum":["x","y"]}},"required":["name"]}';

const out = stripEnumDescriptions(JSON.parse(schemaText)) as Record<string, unknown>;
check(JSON.stringify(out) === expected, `a parameter named __proto__ is kept: ${JSON.stringify(out)}`);
const props = out.properties as Record<string, unknown>;
check(Object.getPrototypeOf(props) === Object.prototype, "the copied properties keep a plain prototype");
check(!("type" in props), "the copied properties inherit no schema field");

// The whole payload path keeps it too.
const body = {
  request: {
    tools: [{ functionDeclarations: [{ name: "f", parameters: JSON.parse(schemaText) }] }],
  },
};
const sent = JSON.stringify(sanitizeAntigravityToolPayload(body));
check(sent.includes('"__proto__":{"type":"string"}'), "the payload sent upstream keeps the parameter");

// Real cases keep their answers.
const nested = stripEnumDescriptions({
  anyOf: [{ enum: ["a"], enumDescriptions: ["A"] }],
  $defs: { d: { enumDescriptions: ["D"], type: "string" } },
  items: [1, "two", null],
});
check(
  JSON.stringify(nested) ===
    '{"anyOf":[{"enum":["a"]}],"$defs":{"d":{"type":"string"}},"items":[1,"two",null]}',
  "enumDescriptions is removed at every depth, other values kept"
);
check(stripEnumDescriptions("text") === "text" && stripEnumDescriptions(null) === null, "plain values pass");
const noTools = { request: { contents: [] } };
check(sanitizeAntigravityToolPayload(noTools) === noTools, "a body without tools is returned as is");
const noParams = { request: { tools: [{ functionDeclarations: [{ name: "g" }] }] } };
check(sanitizeAntigravityToolPayload(noParams) === noParams, "a tool without parameters is returned as is");
