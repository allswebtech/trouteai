// Gemini has no anyOf of literals: the schema cleaner flattens a union by keeping one branch,
// which turned `anyOf: [{const: 0}, {const: 1}, {const: 2}, {type: "null"}]` into a single
// string literal "0" and the model could never send 1 or 2. Merge every all-literal union into
// one typed schema first. Unions with any structural branch are left to the usual flattening.

type JsonRecord = Record<string, unknown>;
type Literal = string | number | boolean;

/** Keys a branch may carry and still count as "just a literal". */
const LITERAL_BRANCH_KEYS = new Set(["const", "enum", "type", "description", "title", "$comment"]);
/** Maps of name -> subschema: recurse into the values, never treat the map as a schema. */
const SCHEMA_MAP_KEYS = new Set([
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas",
]);
/** Data-valued keywords: their contents are instance values, not subschemas. */
const DATA_KEYS = new Set(["const", "enum", "default", "examples", "required"]);
const MAX_DEPTH = 64;

const isRecord = (value: unknown): value is JsonRecord =>
  !!value && typeof value === "object" && !Array.isArray(value);

const isNullBranch = (branch: JsonRecord): boolean =>
  (branch.type === "null" &&
    Object.keys(branch).every((k) => k === "type" || k === "description")) ||
  (Object.prototype.hasOwnProperty.call(branch, "const") && branch.const === null);

/** Literal values of one branch, or null when the branch is not a pure literal. */
function branchLiterals(branch: JsonRecord): unknown[] | null {
  if (!Object.keys(branch).every((key) => LITERAL_BRANCH_KEYS.has(key))) return null;
  if (Object.prototype.hasOwnProperty.call(branch, "const")) return [branch.const];
  return Array.isArray(branch.enum) ? branch.enum : null;
}

/** The values of an all-literal union, or null when any branch is not a literal or null. */
function collectUnionLiterals(
  branches: unknown[]
): { values: Literal[]; declaresString: boolean } | null {
  const values: Literal[] = [];
  let declaresString = false;
  for (const branch of branches) {
    if (!isRecord(branch)) return null;
    if (isNullBranch(branch)) continue;
    const literals = branchLiterals(branch);
    if (!literals) return null;
    if (branch.type === "string") declaresString = true;
    for (const value of literals) {
      if (value === null) continue;
      if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
        return null;
      }
      values.push(value);
    }
  }
  return values.length > 0 ? { values, declaresString } : null;
}

/**
 * Write `minimum` / `maximum` covering `values`, intersected with the bounds the schema already
 * declares. Gemini takes no `enum` on numeric types, so the range is the tightest constraint it
 * can carry. An empty intersection (a schema no value can satisfy) adds no bounds.
 */
export function applyNumericBounds(record: JsonRecord, values: number[]): void {
  const finite = values.filter((v) => Number.isFinite(v));
  if (finite.length === 0) return;
  let min = finite[0];
  let max = finite[0];
  for (const v of finite) {
    if (v < min) min = v;
    if (v > max) max = v;
  }
  if (typeof record.minimum === "number") min = Math.max(min, record.minimum);
  if (typeof record.maximum === "number") max = Math.min(max, record.maximum);
  if (min > max) return;
  record.minimum = min;
  record.maximum = max;
}

/** Replace an all-literal anyOf/oneOf on `record` with one typed schema. */
function mergeUnion(record: JsonRecord, key: "anyOf" | "oneOf"): void {
  const collected = Array.isArray(record[key]) ? collectUnionLiterals(record[key]) : null;
  if (!collected) return;
  const { values } = collected;
  const declaresString = collected.declaresString || record.type === "string";
  delete record[key];

  const kinds = new Set(values.map((v) => typeof v));
  if (!declaresString && kinds.size === 1 && kinds.has("boolean")) {
    record.type = "boolean";
  } else if (!declaresString && kinds.size === 1 && kinds.has("number")) {
    const numbers = values as number[];
    record.type = numbers.every(Number.isInteger) ? "integer" : "number";
    applyNumericBounds(record, numbers);
  } else {
    record.type = "string";
    record.enum = [...new Set(values.map(String))];
  }
}

/** Merge every all-literal union in the schema, in place. */
export function mergeLiteralUnions(obj: unknown, depth = 0): void {
  if (depth > MAX_DEPTH) return;
  if (Array.isArray(obj)) {
    for (const item of obj) mergeLiteralUnions(item, depth + 1);
    return;
  }
  if (!isRecord(obj)) return;

  mergeUnion(obj, "anyOf");
  mergeUnion(obj, "oneOf");
  for (const [key, value] of Object.entries(obj)) {
    if (!value || typeof value !== "object" || DATA_KEYS.has(key)) continue;
    if (SCHEMA_MAP_KEYS.has(key) && isRecord(value)) {
      for (const sub of Object.values(value)) mergeLiteralUnions(sub, depth + 1);
    } else {
      mergeLiteralUnions(value, depth + 1);
    }
  }
}
