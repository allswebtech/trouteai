// On the OpenAI to Claude path a Claude-format tool_use block whose id is not text (a number,
// an object) made the translator throw a TypeError ("id.replace is not a function"), which the
// client saw as "could not prepare this request". It is now refused in plain words with a typed
// 400, as a tool name that is not text is. Ids that are text, tool_calls ids (already read as
// text) and skipped blocks give the same request as before. Fake data only; no network. Run
// from the repository root:
//   sh tests/checks/run.sh check-w2-tool-ids.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { translateRequest, initTranslators } = await import("../../open-sse/translator/index.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");
const { sanitizeToolId } = await import("../../open-sse/translator/helpers/schemaCoercion.ts");
await initTranslators();

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
type Json = Record<string, any>;
const toClaude = (messages: unknown[]): { out?: Json; error?: any } => {
  try {
    return {
      out: translateRequest(FORMATS.OPENAI, FORMATS.CLAUDE, "claude-sonnet-5", { messages: structuredClone(messages) }, true, null, "claude", null) as Json,
    };
  } catch (error) {
    return { error };
  }
};
const refusedTyped = (r: { error?: any }) =>
  r.error?.statusCode === 400 && r.error?.errorType === "invalid_request_error" && /id of a tool_use block is not text/.test(String(r.error?.message));
const ids = (out?: Json) =>
  (out?.messages ?? []).flatMap((m: Json) =>
    Array.isArray(m.content) ? m.content.filter((b: Json) => b.type !== "text").map((b: Json) => `${b.type}:${b.id ?? b.tool_use_id}`) : []
  );
const user = (content: unknown) => ({ role: "user", content });
const blocks = (id: unknown, name = "f") => [
  user("hi"),
  { role: "assistant", content: [{ type: "tool_use", id, name, input: {} }] },
  user([{ type: "tool_result", tool_use_id: id, content: "x" }]),
];

const num = toClaude(blocks(7));
check("a tool_use block with the id 7 is refused with a typed 400", refusedTyped(num), num.error ? String(num.error.message) : "translated");
const obj = toClaude(blocks({ id: "a" }));
check("a tool_use block with an object id is refused with a typed 400", refusedTyped(obj), obj.error ? String(obj.error.message) : "translated");

const text = toClaude(blocks("toolu_01"));
check("an id that is text is unchanged", JSON.stringify(ids(text.out)) === '["tool_use:toolu_01","tool_result:toolu_01"]', JSON.stringify(ids(text.out)));
const odd = toClaude(blocks("call.1:a"));
check("an id with other characters is still cleaned the same way", JSON.stringify(ids(odd.out)) === '["tool_use:call_1_a","tool_result:call_1_a"]', JSON.stringify(ids(odd.out)));
const skipped = toClaude(blocks(7, ""));
check("a tool_use block with no name is still left out, not refused", !skipped.error && !ids(skipped.out).some((s: string) => s.startsWith("tool_use:")), skipped.error ? String(skipped.error.message) : JSON.stringify(ids(skipped.out)));

const calls = toClaude([
  user("hi"),
  { role: "assistant", content: null, tool_calls: [{ id: 7, type: "function", function: { name: "f", arguments: "{}" } }] },
  { role: "tool", tool_call_id: 7, content: "x" },
]);
check("a tool call with the id 7 still pairs with its result", JSON.stringify(ids(calls.out)) === '["tool_use:7","tool_result:7"]', JSON.stringify(ids(calls.out)));

check("sanitizeToolId still makes an id for a missing one", /^tool_[0-9a-f_]{36}$/.test(sanitizeToolId(undefined)));

process.stdout.write(failed ? `${failed} failed\n` : "all passed\n");
process.exit(failed ? 1 : 0);
