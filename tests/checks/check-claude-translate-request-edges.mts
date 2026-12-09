// Request translation edges between Claude, OpenAI, Gemini and Responses formats:
//   - an explicit small max_tokens on a tool request is kept (not raised to the 32000 tool
//     floor) for Claude -> OpenAI, Gemini -> OpenAI and OpenAI -> Claude; a request without a cap
//     still gets the floor;
//   - Chat Completions custom tools ({type:"custom", custom:{...}}) reach Claude; a Claude-format
//     top-level `type:"custom"` tool keeps working;
//   - a Claude document block reaches an OpenAI-format target: base64 as a `file` part, text and
//     URL documents as text; Kiro (DIRECT=0 path) keeps its PDF-to-text reading;
//   - Responses `reasoning.effort: "max"` stays "max" for a Claude target whose model takes it and
//     for Kiro, and is "xhigh" elsewhere; the per-version Claude max rule.
// No network: the translators are called directly.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-claude-translate-request-edges.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { claudeToOpenAIRequest } =
  await import("../../open-sse/translator/request/claude-to-openai.ts");
const { openaiToClaudeRequest } =
  await import("../../open-sse/translator/request/openai-to-claude.ts");
const { geminiToOpenAIRequest } =
  await import("../../open-sse/translator/request/gemini-to-openai.ts");
const { openaiResponsesToOpenAIRequest } =
  await import("../../open-sse/translator/request/openai-responses.ts");
const { normalizeResponsesReasoningEffort } =
  await import("../../open-sse/translator/request/openai-responses/helpers.ts");
const { supportsClaudeMaxEffort } = await import("../../open-sse/config/providerModels.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

// --- max_tokens with tools ------------------------------------------------------------------
const claudeTool = {
  name: "read",
  description: "",
  input_schema: { type: "object", properties: {} },
};
const openaiTool = {
  type: "function",
  function: { name: "read", parameters: { type: "object", properties: {} } },
};
{
  const small: any = claudeToOpenAIRequest(
    "gpt-x",
    { max_tokens: 1, tools: [claudeTool], messages: [{ role: "user", content: "hi" }] },
    false
  );
  check(
    "Claude -> OpenAI: an explicit max_tokens 1 with tools stays 1",
    small.max_tokens === 1,
    String(small.max_tokens)
  );
  const big: any = claudeToOpenAIRequest(
    "gpt-x",
    { max_tokens: 64000, tools: [claudeTool], messages: [{ role: "user", content: "hi" }] },
    false
  );
  check("Claude -> OpenAI: a large cap is kept", big.max_tokens === 64000);
  const o2c: any = openaiToClaudeRequest(
    "claude-sonnet-4-5",
    { max_tokens: 200, tools: [openaiTool], messages: [{ role: "user", content: "hi" }] },
    false
  );
  check(
    "OpenAI -> Claude: an explicit 200 with tools stays 200",
    o2c.max_tokens === 200,
    String(o2c.max_tokens)
  );
  const o2cMct: any = openaiToClaudeRequest(
    "claude-sonnet-4-5",
    {
      max_completion_tokens: 300,
      tools: [openaiTool],
      messages: [{ role: "user", content: "hi" }],
    },
    false
  );
  check("OpenAI -> Claude: max_completion_tokens is honoured too", o2cMct.max_tokens === 300);
  const noCap: any = openaiToClaudeRequest(
    "claude-sonnet-4-5",
    { tools: [openaiTool], messages: [{ role: "user", content: "hi" }] },
    false
  );
  check(
    "OpenAI -> Claude: no cap still gets the tool floor",
    noCap.max_tokens >= 32000,
    String(noCap.max_tokens)
  );
  const zero: any = openaiToClaudeRequest(
    "claude-sonnet-4-5",
    { max_tokens: 0, tools: [openaiTool], messages: [{ role: "user", content: "hi" }] },
    false
  );
  check("OpenAI -> Claude: a 0 cap is not explicit, the floor applies", zero.max_tokens >= 32000);
  const gem: any = geminiToOpenAIRequest(
    "gpt-x",
    {
      contents: [{ role: "user", parts: [{ text: "hi" }] }],
      tools: [{ functionDeclarations: [{ name: "read", parameters: { type: "object" } }] }],
      generationConfig: { maxOutputTokens: 50 },
    },
    false
  );
  check(
    "Gemini -> OpenAI: an explicit 50 with tools stays 50",
    gem.max_tokens === 50,
    String(gem.max_tokens)
  );
}

// --- Custom tools ---------------------------------------------------------------------------
{
  const out: any = openaiToClaudeRequest(
    "claude-sonnet-4-5",
    {
      messages: [{ role: "user", content: "hi" }],
      tools: [
        { type: "custom", custom: { name: "apply_patch", description: "Apply a patch" } },
        {
          type: "custom",
          name: "top_level",
          description: "Claude style",
          input_schema: { type: "object", properties: { a: { type: "string" } } },
        },
        openaiTool,
        { type: "custom", custom: "not an object" },
      ],
    },
    false
  );
  const names = (out.tools || []).map((t: any) => t.name);
  check(
    "a Chat custom tool reaches Claude with its name and description",
    names.includes("proxy_apply_patch") &&
      out.tools.find((t: any) => t.name === "proxy_apply_patch")?.description === "Apply a patch",
    JSON.stringify(names)
  );
  check("a Claude-style top-level custom tool keeps working", names.includes("proxy_top_level"));
  check("a function tool is unchanged", names.includes("proxy_read"));
  check(
    "a custom tool whose custom is not an object (no name) is dropped",
    names.length === 3,
    JSON.stringify(names)
  );
  check(
    "a custom tool without a schema gets an empty object schema",
    out.tools.find((t: any) => t.name === "proxy_apply_patch")?.input_schema?.type === "object"
  );
}

// --- Documents to OpenAI-format targets -----------------------------------------------------
const pdfB64 = Buffer.from("%PDF-1.4 fake").toString("base64");
const docMessage = (doc: any) => ({
  max_tokens: 100,
  messages: [{ role: "user", content: [doc, { type: "text", text: "summarise" }] }],
});
{
  const out: any = claudeToOpenAIRequest(
    "gpt-x",
    docMessage({
      type: "document",
      title: "report.pdf",
      source: { type: "base64", media_type: "application/pdf", data: pdfB64 },
    }),
    false
  );
  const parts = out.messages[0].content;
  const file = Array.isArray(parts) ? parts.find((p: any) => p.type === "file") : null;
  check(
    "a base64 PDF becomes a file part with its data and name",
    file?.file?.file_data === `data:application/pdf;base64,${pdfB64}` &&
      file.file.filename === "report.pdf",
    JSON.stringify(parts).slice(0, 200)
  );
  const text: any = claudeToOpenAIRequest(
    "gpt-x",
    docMessage({
      type: "document",
      title: "notes",
      source: { type: "text", media_type: "text/plain", data: "line one" },
    }),
    false
  );
  const textParts = JSON.stringify(text.messages[0].content);
  check(
    "a text document becomes its text",
    textParts.includes("line one"),
    textParts.slice(0, 200)
  );
  const url: any = claudeToOpenAIRequest(
    "gpt-x",
    docMessage({ type: "document", source: { type: "url", url: "https://example.com/a.pdf" } }),
    false
  );
  check(
    "a URL document becomes a line with the URL",
    JSON.stringify(url.messages[0].content).includes("https://example.com/a.pdf")
  );
  const kiro: any = claudeToOpenAIRequest(
    "claude-sonnet-4.5",
    docMessage({
      type: "document",
      title: "notes",
      source: { type: "text", media_type: "text/plain", data: "kiro text" },
    }),
    false,
    { _targetFormat: FORMATS.KIRO }
  );
  const kiroText = JSON.stringify(kiro.messages[0].content);
  check(
    "Kiro still reads a document as text, never a file part",
    kiroText.includes("kiro text") && !kiroText.includes('"type":"file"'),
    kiroText.slice(0, 160)
  );
}

// --- Responses max effort -------------------------------------------------------------------
{
  check("Opus 4.6 takes max", supportsClaudeMaxEffort("claude-opus-4-6"));
  check("Opus 4.5 does not", !supportsClaudeMaxEffort("claude-opus-4-5-20251101"));
  check("Sonnet 4.6 takes max", supportsClaudeMaxEffort("claude-sonnet-4-6"));
  check("Sonnet 5.5 stays capped", !supportsClaudeMaxEffort("claude-sonnet-5-5"));
  check("Sonnet 5 takes max", supportsClaudeMaxEffort("claude-sonnet-5"));
  check("Haiku 4.5 does not", !supportsClaudeMaxEffort("claude-haiku-4-5"));
  check("Haiku 5.5 takes max", supportsClaudeMaxEffort("claude-haiku-5-5"));
  check("Fable 5 takes max", supportsClaudeMaxEffort("claude-fable-5"));
  check("a dotted id works too", supportsClaudeMaxEffort("claude-opus-4.7"));
  check("a pre-4 id does not", !supportsClaudeMaxEffort("claude-3-5-sonnet-20241022"));
  check(
    "a prefixed Bedrock-style id works",
    supportsClaudeMaxEffort("us.anthropic.claude-opus-4-6")
  );
  check("a non-Claude model does not", !supportsClaudeMaxEffort("gpt-5.5"));

  check(
    "claude target, Opus 4.7: max kept",
    normalizeResponsesReasoningEffort("max", "claude-opus-4-7", "claude") === "max"
  );
  check(
    "claude target, Sonnet 5.5: xhigh",
    normalizeResponsesReasoningEffort("max", "claude-sonnet-5-5", "claude") === "xhigh"
  );
  check(
    "provider/model id is read on its last part",
    normalizeResponsesReasoningEffort("max", "cc/claude-opus-4-7", "claude") === "max"
  );
  check(
    "kiro target: max kept",
    normalizeResponsesReasoningEffort("max", "claude-sonnet-4.6", "kiro") === "max"
  );
  check(
    "openai target, gpt-x: xhigh",
    normalizeResponsesReasoningEffort("max", "gpt-5.5", "openai") === "xhigh"
  );
  check(
    "no target: xhigh as before",
    normalizeResponsesReasoningEffort("max", "claude-opus-4-7") === "xhigh"
  );
  check("other levels pass", normalizeResponsesReasoningEffort("HIGH", "x", "claude") === "high");

  const viaResponses: any = openaiResponsesToOpenAIRequest(
    "claude-opus-4-7",
    { model: "claude-opus-4-7", input: "hi", reasoning: { effort: "max" } },
    false,
    { _targetFormat: FORMATS.CLAUDE }
  );
  check(
    "Responses -> Chat for a Claude target keeps max",
    viaResponses.reasoning_effort === "max",
    String(viaResponses.reasoning_effort)
  );
  const viaResponsesOpenAI: any = openaiResponsesToOpenAIRequest(
    "gpt-5.5",
    { model: "gpt-5.5", input: "hi", reasoning: { effort: "max" } },
    false,
    { _targetFormat: FORMATS.OPENAI }
  );
  check(
    "Responses -> Chat for other targets: xhigh",
    viaResponsesOpenAI.reasoning_effort === "xhigh"
  );
}

process.stdout.write(failed ? `\n${failed} FAILED\n` : "\nall passed\n");
process.exit(failed ? 1 : 0);
