// Two translator helpers that came back with the 1.2.0 sync:
// - convertResponsesApiFormat(): a Responses API request becomes a Chat Completions request
//   through the one Responses translator (no second copy of that logic). A model that must get
//   its own reasoning back (Kimi K3) keeps the reasoning items as reasoning_content; others do
//   not. The caller's body is never changed, and a body that is not an object is refused.
// - geminiResponseSchema(): Gemini's structured-output schema from `responseSchema` or the newer
//   `responseJsonSchema`, with `responseSchema` first, as geminiFunctionParameters() does.
// Fake data only; no network. Run from the repository root:
//   sh tests/checks/run.sh check-translator-resp-responses-api.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { convertResponsesApiFormat } =
  await import("../../open-sse/translator/helpers/responsesApiHelper.ts");
const { geminiResponseSchema, geminiFunctionParameters } =
  await import("../../open-sse/translator/helpers/geminiFunctionParameters.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
type Json = Record<string, any>;
const json = (value: unknown) => JSON.stringify(value);
const attempt = (run: () => unknown) => {
  try {
    return { ok: true, value: run() as Json, error: null as any };
  } catch (error) {
    return { ok: false, value: null as Json | null, error: error as any };
  }
};

const input = () => [
  { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
  {
    type: "reasoning",
    summary: [{ type: "summary_text", text: "thinking it over" }],
    content: [{ type: "reasoning_text", text: "thinking it over" }],
  },
  { type: "message", role: "assistant", content: [{ type: "output_text", text: "yo" }] },
  { type: "message", role: "user", content: [{ type: "input_text", text: "next" }] },
];

// ---- convertResponsesApiFormat ---------------------------------------------------------------
{
  const body = { model: "gpt-5", instructions: "be brief", input: input() };
  const before = json(body);
  const r = attempt(() => convertResponsesApiFormat(body, null, "codex", "gpt-5"));
  check("a Responses body is translated", r.ok, r.error?.message ?? "");
  const roles = (r.value?.messages ?? []).map((m: Json) => m.role).join(",");
  check("the instructions lead as a system turn, then the turns in order",
    roles === "system,user,assistant,user", roles);
  check("the Chat body has no Responses input left", r.value?.input === undefined);
  check("the model of the body is kept", r.value?.model === "gpt-5", json(r.value?.model));
  check("a model that needs no reasoning back gets none",
    !json(r.value?.messages).includes("reasoning_content"), json(r.value?.messages));
  check("the caller's body is not changed", json(body) === before);
}
{
  const r = attempt(() =>
    convertResponsesApiFormat({ model: "kimi-k3", input: input() }, { apiKey: "k" }, "moonshot", "kimi-k3")
  );
  const assistant = (r.value?.messages ?? []).find((m: Json) => m.role === "assistant");
  check("a model that needs its own reasoning back keeps it on the assistant turn",
    r.ok && typeof assistant?.reasoning_content === "string" &&
      assistant.reasoning_content.includes("thinking it over"),
    json(assistant ?? r.error?.message));
}
{
  const r = attempt(() => convertResponsesApiFormat({ input: "hello" }, null, "codex", "gpt-5"));
  check("a text input becomes one user turn",
    r.ok && r.value?.messages?.length === 1 && json(r.value.messages[0].content).includes("hello"),
    json(r.value ?? r.error?.message));
}
{
  const r = attempt(() => convertResponsesApiFormat({ model: "a/b", input: [] }, null, null, null));
  check("an empty input with no provider is still a Chat body", r.ok && Array.isArray(r.value?.messages),
    json(r.value ?? r.error?.message));
}
for (const bad of [null, undefined, "text", 5, []]) {
  const r = attempt(() => convertResponsesApiFormat(bad as any));
  check(`a body that is ${json(bad) ?? "undefined"} is refused, not translated`, !r.ok,
    json(r.value));
}
{
  const r = attempt(() => convertResponsesApiFormat({ input: 5 } as any, null, "codex", "gpt-5"));
  check("an input that is a number is a typed 400",
    !r.ok && r.error?.statusCode === 400, `${r.error?.statusCode} ${r.error?.message}`);
}

// ---- geminiResponseSchema ----------------------------------------------------------------------
{
  const openApi = { type: "OBJECT", properties: { a: { type: "STRING" } } };
  const jsonSchema = { type: "object", $defs: { x: { type: "string" } }, additionalProperties: false };
  check("responseSchema alone is returned", geminiResponseSchema({ responseSchema: openApi }) === openApi);
  check("responseJsonSchema alone is returned as the same object",
    geminiResponseSchema({ responseJsonSchema: jsonSchema }) === jsonSchema);
  check("both present: responseSchema wins",
    geminiResponseSchema({ responseSchema: openApi, responseJsonSchema: jsonSchema }) === openApi);
  check("a null responseSchema falls back to responseJsonSchema",
    geminiResponseSchema({ responseSchema: null, responseJsonSchema: jsonSchema }) === jsonSchema);
  check("neither present: undefined", geminiResponseSchema({ temperature: 0 }) === undefined);
  for (const bad of [null, undefined, "x", 0]) {
    check(`a generationConfig that is ${json(bad) ?? "undefined"} gives undefined`,
      geminiResponseSchema(bad) === undefined);
  }
  const before = json(jsonSchema);
  geminiResponseSchema({ responseJsonSchema: jsonSchema });
  check("the schema is not changed", json(jsonSchema) === before);
  check("tool parameters keep their own precedence",
    geminiFunctionParameters({ parameters: openApi, parametersJsonSchema: jsonSchema }) === openApi);
}

process.stdout.write(failed ? `\nFAIL  ${failed} check(s) failed\n` : "\nPASS  all checks\n");
process.exit(failed ? 1 : 0);
