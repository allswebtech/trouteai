// A null entry in a list of the request (a system block, a content block, a tool result's
// content, a tool) made the Kiro request translators throw a TypeError, which the client read
// as "Cannot read properties of null". The request stays refused with a 400, now as a typed
// error in plain words. Entries that were let through before (a string in the system list, a
// null tool in a Claude request) still are. Fake data only; no network. Run from the
// repository root:
//   sh tests/checks/run.sh check-g8-null-entry.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { translateRequest, initTranslators } = await import("../../open-sse/translator/index.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");
await initTranslators();

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
type Json = Record<string, any>;
const CREDS = {
  accessToken: "fake-access-token",
  providerSpecificData: { profileArn: "arn:aws:codewhisperer:us-east-1:000000000000:profile/TEST" },
};

function attempt(
  from: string,
  body: Json,
  options?: Json,
  to: string = FORMATS.KIRO
): { ok: boolean; error?: any; payload?: Json } {
  try {
    const payload = translateRequest(
      from,
      to,
      "claude-sonnet-5",
      structuredClone(body),
      true,
      to === FORMATS.KIRO ? CREDS : null,
      to === FORMATS.KIRO ? "kiro" : "claude",
      null,
      options
    ) as Json;
    return { ok: true, payload };
  } catch (error) {
    return { ok: false, error };
  }
}
const describe = (r: { ok: boolean; error?: any }) =>
  r.ok ? "translated" : `${r.error?.statusCode ?? "untyped"} ${r.error?.message}`;
function refused(name: string, from: string, body: Json, words: string, to: string = FORMATS.KIRO) {
  const r = attempt(from, body, undefined, to);
  check(
    name,
    !r.ok &&
      r.error?.statusCode === 400 &&
      r.error?.errorType === "invalid_request_error" &&
      String(r.error?.message).includes(words) &&
      !String(r.error?.message).includes("Cannot read"),
    describe(r)
  );
}
function translated(name: string, from: string, body: Json, options?: Json, to: string = FORMATS.KIRO) {
  const r = attempt(from, body, options, to);
  check(name, r.ok, describe(r));
  return r.payload;
}

const user = (content: unknown) => ({ role: "user", content });

// ---- Claude Messages -> Kiro (the Claude Code path) --------------------------------------------
refused("Claude: a null system block is a typed 400", FORMATS.CLAUDE,
  { system: [null], messages: [user("hi")] }, "null entry");
refused("Claude: a null system block after text is a typed 400", FORMATS.CLAUDE,
  { system: [{ type: "text", text: "be brief" }, null], messages: [user("hi")] }, "null entry");
refused("Claude: a null content block is a typed 400", FORMATS.CLAUDE,
  { messages: [user([{ type: "text", text: "hi" }, null])] }, "null entry");
refused("Claude: a null block in a tool result is a typed 400", FORMATS.CLAUDE, {
  messages: [
    user("hi"),
    { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "f", input: {} }] },
    user([{ type: "tool_result", tool_use_id: "toolu_1", content: [null, { type: "text", text: "x" }] }]),
  ],
}, "null entry");
const kept = translated("Claude: a string in the system list is still left out", FORMATS.CLAUDE,
  { system: ["stray", { type: "text", text: "be brief" }], messages: [user("hi")] });
check("Claude: the system text is still there", JSON.stringify(kept ?? {}).includes("be brief"));
translated("Claude: a null tool is still left out", FORMATS.CLAUDE,
  { messages: [user("hi")], tools: [null, { name: "f", description: "d", input_schema: { type: "object" } }] });

// ---- OpenAI and Responses -> Kiro ---------------------------------------------------------------
refused("OpenAI: a null content part is a typed 400", FORMATS.OPENAI,
  { messages: [user([{ type: "text", text: "hi" }, null])] }, "null entry");
refused("OpenAI: a null system part is a typed 400", FORMATS.OPENAI,
  { messages: [{ role: "system", content: [null] }, user("hi")] }, "null entry");
refused("OpenAI: a null tool is a typed 400", FORMATS.OPENAI,
  { messages: [user("hi")], tools: [null] }, "null entry");
refused("OpenAI: a tool description that is no text is a typed 400", FORMATS.OPENAI, {
  messages: [user("hi")],
  tools: [{ type: "function", function: { name: "f", description: 5, parameters: { type: "object" } } }],
}, "description");
refused("Responses: a null content part is a typed 400", FORMATS.OPENAI_RESPONSES,
  { messages: [user([null])] }, "null entry");

// ---- Claude Messages -> a Claude provider (prepareClaudeRequest) -------------------------------
refused("Claude passthrough: a null system block is a typed 400", FORMATS.CLAUDE,
  { system: [null], messages: [user("hi")] }, "null entry", FORMATS.CLAUDE);
refused("Claude passthrough: a null content block is a typed 400", FORMATS.CLAUDE,
  { messages: [user([{ type: "text", text: "hi" }, null])] }, "null entry", FORMATS.CLAUDE);
refused("Claude passthrough: a null tool is a typed 400", FORMATS.CLAUDE,
  { messages: [user("hi")], tools: [null, { name: "f", input_schema: { type: "object" } }] },
  "null entry", FORMATS.CLAUDE);
// With the client's own cache marks the system list is passed on as it came (as before).
translated("Claude passthrough: a system list kept as sent is still passed on", FORMATS.CLAUDE, {
  system: [null, { type: "text", text: "be brief" }],
  messages: [user([{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }])],
}, undefined, FORMATS.CLAUDE);

// ---- the client's body before compression only seeds the conversation id -----------------------
translated("a null message in the body before compression does not fail the request", FORMATS.CLAUDE,
  { messages: [user("hi")] }, { preCompressionBody: { messages: [null, user("hi")] } });
translated("a null block in the first question before compression does not fail it", FORMATS.CLAUDE,
  { messages: [user("hi")] }, { preCompressionBody: { messages: [user([null, { type: "text", text: "hi" }])] } });

process.stdout.write(failed ? `${failed} failed\n` : "all passed\n");
process.exit(failed ? 1 : 0);
