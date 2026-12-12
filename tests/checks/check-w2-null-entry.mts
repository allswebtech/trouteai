// A null entry in a list of the request (a message, a tool call, a content block, a tool, a
// Gemini content or part) made the request translators throw a TypeError, which the client
// read as "Cannot read properties of null". The request stays refused with a 400, now as a
// typed error in plain words, at the place that threw before. Requests that were translated
// before still are. Fake data only; no network. Run from the repository root:
//   sh tests/checks/run.sh check-w2-null-entry.mts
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

function attempt(from: string, to: string, body: Json): { ok: boolean; error?: any; payload?: Json } {
  try {
    const provider = to === FORMATS.CLAUDE ? "claude" : to === FORMATS.GEMINI ? "gemini" : "openai";
    const payload = translateRequest(from, to, "claude-sonnet-5", structuredClone(body), true, null, provider, null) as Json;
    return { ok: true, payload };
  } catch (error) {
    return { ok: false, error };
  }
}
const describe = (r: { ok: boolean; error?: any }) =>
  r.ok ? "translated" : `${r.error?.statusCode ?? "untyped"} ${r.error?.message}`;
function refused(name: string, from: string, to: string, body: Json, words: string) {
  const r = attempt(from, to, body);
  check(
    name,
    !r.ok &&
      r.error?.statusCode === 400 &&
      r.error?.errorType === "invalid_request_error" &&
      String(r.error?.message).startsWith("Invalid request: ") &&
      String(r.error?.message).includes(words) &&
      !String(r.error?.message).includes("Cannot read"),
    describe(r)
  );
}
function translated(name: string, from: string, to: string, body: Json) {
  const r = attempt(from, to, body);
  check(name, r.ok, describe(r));
  return r.payload ?? {};
}

const { OPENAI, CLAUDE, GEMINI, ANTIGRAVITY } = FORMATS;
const user = (content: unknown) => ({ role: "user", content });
const call = { id: "call_1", type: "function", function: { name: "f", arguments: "{}" } };
const gUser = (parts: unknown[]) => ({ role: "user", parts });

// ---- every path: the shared tool-call helpers ----------------------------------------------------
refused("a null message is a typed 400", OPENAI, OPENAI, { messages: [null] }, "messages holds a null entry");
refused("a null message after a user turn is a typed 400", OPENAI, CLAUDE,
  { messages: [user("hi"), null] }, "messages holds a null entry");
refused("a null message after a tool call is a typed 400", OPENAI, CLAUDE,
  { messages: [user("hi"), { role: "assistant", content: null, tool_calls: [call] }, null] },
  "messages holds a null entry");
refused("a null tool call is a typed 400", OPENAI, CLAUDE,
  { messages: [user("hi"), { role: "assistant", content: null, tool_calls: [null] }, user("go")] },
  "tool_calls holds a null entry");
refused("a null block in an assistant turn is a typed 400", CLAUDE, OPENAI,
  { messages: [user("hi"), { role: "assistant", content: [null, { type: "text", text: "ok" }] }, user("go")] },
  "a message's content holds a null entry");
refused("a null block in the turn after a tool call is a typed 400", CLAUDE, OPENAI, {
  messages: [
    user("hi"),
    { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "f", input: {} }] },
    user([null, { type: "text", text: "x" }]),
  ],
}, "a message's content holds a null entry");

// ---- OpenAI -> Claude -----------------------------------------------------------------------------
refused("OpenAI to Claude: a null content part is a typed 400", OPENAI, CLAUDE,
  { messages: [user([{ type: "text", text: "hi" }, null])] }, "a message's content holds a null entry");
refused("OpenAI to Claude: a null system part is a typed 400", OPENAI, CLAUDE,
  { messages: [{ role: "system", content: [null] }, user("hi")] }, "a message's content holds a null entry");
refused("OpenAI to Claude: a null tool is a typed 400", OPENAI, CLAUDE,
  { messages: [user("hi")], tools: [null] }, "tools holds a null entry");
// A plain URL string is an image (check-translator-req-restores); a value that is neither is refused.
refused("OpenAI to Claude: an image_url part that is neither an object nor a URL is a typed 400", OPENAI, CLAUDE,
  { messages: [user([{ type: "image_url", image_url: 5 }])] }, "image_url");
refused("OpenAI to Claude: an image_url part without a url is a typed 400", OPENAI, CLAUDE,
  { messages: [user([{ type: "image_url" }])] }, "image_url");
const okClaude = translated("OpenAI to Claude: a data url image is still translated", OPENAI, CLAUDE, {
  messages: [user([{ type: "text", text: "hi" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }])],
});
check("OpenAI to Claude: the image is a base64 block",
  JSON.stringify(okClaude.messages?.[0]?.content?.[1]?.source) === '{"type":"base64","media_type":"image/png","data":"AAAA"}');
const emptyUrl = translated("OpenAI to Claude: an empty image url is still left out", OPENAI, CLAUDE,
  { messages: [user([{ type: "text", text: "hi" }, { type: "image_url", image_url: { url: "" } }])] });
check("OpenAI to Claude: only the text block is left", emptyUrl.messages?.[0]?.content?.length === 1);

// ---- Claude -> Gemini -----------------------------------------------------------------------------
refused("Claude to Gemini: a null system block is a typed 400", CLAUDE, GEMINI,
  { system: [null], messages: [user("hi")] }, "system holds a null entry");
refused("Claude to Gemini: a null content block is a typed 400", CLAUDE, GEMINI,
  { messages: [user([{ type: "text", text: "hi" }, null])] }, "a message's content holds a null entry");
refused("Claude to Gemini: a null block in a tool result is a typed 400", CLAUDE, GEMINI, {
  messages: [
    user("hi"),
    { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "f", input: {} }] },
    user([{ type: "tool_result", tool_use_id: "toolu_1", content: [null, { type: "text", text: "x" }] }]),
  ],
}, "the content of a tool_result holds a null entry");
const okGemini = translated("Claude to Gemini: a plain request is still translated", CLAUDE, GEMINI,
  { system: [{ type: "text", text: "be brief" }], messages: [user([{ type: "text", text: "hi" }])] });
check("Claude to Gemini: the system text is still there",
  okGemini.systemInstruction?.parts?.[0]?.text === "be brief" || JSON.stringify(okGemini).includes("be brief"));

// ---- Gemini and Antigravity -> OpenAI ---------------------------------------------------------
for (const [label, from, wrap] of [
  ["Gemini", GEMINI, (b: Json) => b],
  ["Antigravity", ANTIGRAVITY, (b: Json) => ({ request: b })],
] as Array<[string, string, (b: Json) => Json]>) {
  refused(`${label}: a null content is a typed 400`, from, OPENAI, wrap({ contents: [null] }), "contents holds a null entry");
  refused(`${label}: a null part is a typed 400`, from, OPENAI,
    wrap({ contents: [gUser([{ text: "hi" }, null])] }), "parts holds a null entry");
  refused(`${label}: a null system part is a typed 400`, from, OPENAI,
    wrap({ systemInstruction: { parts: [null] }, contents: [gUser([{ text: "hi" }])] }), "parts holds a null entry");
  refused(`${label}: a null tool is a typed 400`, from, OPENAI,
    wrap({ contents: [gUser([{ text: "hi" }])], tools: [null] }), "tools holds a null entry");
  refused(`${label}: a null function declaration is a typed 400`, from, OPENAI,
    wrap({ contents: [gUser([{ text: "hi" }])], tools: [{ functionDeclarations: [null] }] }),
    "functionDeclarations holds a null entry");
  const ok = translated(`${label}: a plain request is still translated`, from, OPENAI, wrap({
    systemInstruction: { parts: [{ text: "be brief" }] },
    contents: [gUser([{ text: "hi" }])],
    tools: [{ functionDeclarations: [{ name: "f", parameters: { type: "object", properties: {} } }] }],
  }));
  check(`${label}: system, text and tool are still there`,
    JSON.stringify(ok).includes("be brief") && JSON.stringify(ok).includes('"hi"') && ok.tools?.[0]?.function?.name === "f");
}

// ---- OpenAI -> OpenAI (filterToOpenAIFormat) ----------------------------------------------------
refused("OpenAI passthrough: a null content part is a typed 400", OPENAI, OPENAI,
  { messages: [user([{ type: "text", text: "hi" }, null])] }, "a message's content holds a null entry");
refused("OpenAI passthrough: a null tool is a typed 400", OPENAI, OPENAI,
  { messages: [user("hi")], tools: [null] }, "tools holds a null entry");
const claudeTools = translated("Claude to OpenAI: a null tool is still left out", CLAUDE, OPENAI,
  { messages: [user("hi")], tools: [null, { name: "f", description: "d", input_schema: { type: "object" } }] });
check("Claude to OpenAI: the other tool is still there", claudeTools.tools?.length === 1);

process.stdout.write(failed ? `${failed} failed\n` : "all passed\n");
process.exit(failed ? 1 : 0);
