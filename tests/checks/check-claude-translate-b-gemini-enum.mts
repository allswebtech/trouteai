// Gemini/Antigravity tool schemas must not carry an empty-string enum value, which Gemini
// rejects ("enum[N]: cannot be empty"). Functions are called directly; no network.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-claude-translate-b-gemini-enum.mts
import { cleanJSONSchemaForAntigravity } from "../../open-sse/translator/helpers/geminiHelper.ts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug"] as const) console[k] = () => {};

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

// An empty string among the choices is dropped, the rest kept.
{
  const out = cleanJSONSchemaForAntigravity({
    type: "object",
    properties: { mode: { type: "string", enum: ["a", "b", ""] } },
  }) as any;
  const e = out.properties.mode.enum;
  check("empty value dropped, others kept", Array.isArray(e) && e.length === 2 && e[0] === "a" && e[1] === "b");
}

// The empty string was the only value: drop the whole enum rather than send an empty one.
{
  const out = cleanJSONSchemaForAntigravity({
    type: "object",
    properties: { mode: { type: "string", enum: [""] } },
  }) as any;
  check("sole empty value removes the enum key", out.properties.mode.enum === undefined);
}

// A normal enum is untouched (values become strings, nothing dropped).
{
  const out = cleanJSONSchemaForAntigravity({
    type: "object",
    properties: { mode: { type: "string", enum: ["x", "y"] } },
  }) as any;
  const e = out.properties.mode.enum;
  check("normal enum preserved", Array.isArray(e) && e.length === 2 && e[0] === "x" && e[1] === "y");
}

// A whitespace value is NOT empty, so it stays (only the exact empty string is dropped).
{
  const out = cleanJSONSchemaForAntigravity({
    type: "object",
    properties: { mode: { type: "string", enum: ["a", " "] } },
  }) as any;
  const e = out.properties.mode.enum;
  check("whitespace value kept (only empty-string dropped)", Array.isArray(e) && e.length === 2 && e[1] === " ");
}

write(failed ? `\nFAIL  ${failed} check(s) failed` : "\nPASS  all gemini-enum checks");
process.exit(failed ? 1 : 0);
