// Whether a tool's parameter schema can go to OpenAI with `strict: true`.
//
// OpenAI's strict mode refuses the whole request (400 invalid schema) unless every object lists
// all its properties in `required` and sets `additionalProperties: false`, and it takes no
// `allOf`, `oneOf`, `not`, `if` or `patternProperties`. Anthropic's strict tool use accepts
// optional properties, so a Claude tool marked strict is passed on as strict only when its
// schema already meets OpenAI's rules; otherwise the flag is left out and the call still works.

type JsonRecord = Record<string, unknown>;

const MAX_DEPTH = 64;
const REFUSED_KEYWORDS = ["allOf", "oneOf", "not", "if", "patternProperties"];

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isObjectNode(node: JsonRecord): boolean {
  const type = node.type;
  return (
    type === "object" ||
    (Array.isArray(type) && type.includes("object")) ||
    (type === undefined && isRecord(node.properties))
  );
}

function meetsAt(node: unknown, depth: number): boolean {
  if (depth > MAX_DEPTH || !isRecord(node)) return false;
  for (const keyword of REFUSED_KEYWORDS) {
    if (node[keyword] !== undefined) return false;
  }

  if (isObjectNode(node)) {
    if (node.additionalProperties !== false) return false;
    const properties = node.properties === undefined ? {} : node.properties;
    if (!isRecord(properties)) return false;
    const required = new Set(Array.isArray(node.required) ? node.required : []);
    const keys = Object.keys(properties);
    if (keys.some((key) => !required.has(key))) return false;
    if (!keys.every((key) => meetsAt(properties[key], depth + 1))) return false;
  }

  if (node.items !== undefined) {
    const items = Array.isArray(node.items) ? node.items : [node.items];
    if (!items.every((item) => meetsAt(item, depth + 1))) return false;
  }
  if (node.anyOf !== undefined) {
    if (!Array.isArray(node.anyOf)) return false;
    if (!node.anyOf.every((branch) => meetsAt(branch, depth + 1))) return false;
  }
  for (const defsKey of ["$defs", "definitions"]) {
    const defs = node[defsKey];
    if (defs === undefined) continue;
    if (!isRecord(defs)) return false;
    if (!Object.values(defs).every((def) => meetsAt(def, depth + 1))) return false;
  }
  return true;
}

/** True when `schema` (a tool's parameters) is accepted by OpenAI's strict mode. */
export function meetsOpenAIStrictSchema(schema: unknown): boolean {
  return isRecord(schema) && isObjectNode(schema) && meetsAt(schema, 0);
}
