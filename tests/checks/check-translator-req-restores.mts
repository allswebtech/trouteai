// Request translators (open-sse/translator/request/) after the upstream merge: the fixes of ours
// that the merge dropped or broke, restored in the merged code.
// - Claude -> Gemini: a signed tool_use goes out under its own (sanitized) tool name; a tool_use
//   name that is not text is refused in plain words; a reused id pairs per turn.
// - OpenAI -> Gemini / Antigravity: a call id such as "constructor" never reads Object.prototype.
// - OpenAI -> Claude: a forced tool_choice uses the same wire name the tools list declares (also
//   a long name that gets a hashed wire name, and a client tool already named proxy_x); a user
//   image_url given as a plain string becomes an image; arguments encoded twice are decoded once
//   more.
// - thinking budget: a provider id such as "constructor" never reads Object.prototype.
// - Responses -> Chat: images of a run of tool results follow the whole run (never between two
//   tool messages); an id-less output answers its own turn's call; each custom tool output
//   claims one call; conversation_id stays for Cursor; "none" with no tools is dropped.
// - Responses reasoning effort "max" stays "max" for the Kiro step.
// - openAiImagePartToClaudeBlock (the image-part helper upstream's callers use): OpenAI and AI SDK
//   image parts become Claude images; a Claude image block, text and an empty URL give null.
// Fake data only; no network. Run from the repository root:
//   sh tests/checks/run.sh check-translator-req-restores.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { claudeToGeminiRequest } =
  await import("../../open-sse/translator/request/claude-to-gemini.ts");
const { openaiToCloudCodeGeminiRequest } =
  await import("../../open-sse/translator/request/openai-to-gemini.ts");
const { openaiToClaudeRequest } =
  await import("../../open-sse/translator/request/openai-to-claude.ts");
const { fitThinkingToMaxTokens } =
  await import("../../open-sse/translator/request/openai-to-claude/thinkingBudget.ts");
const { openaiResponsesToOpenAIRequest } =
  await import("../../open-sse/translator/request/openai-responses.ts");
const { normalizeResponsesReasoningEffort } =
  await import("../../open-sse/translator/request/openai-responses/helpers.ts");
const { openAiImagePartToClaudeBlock, normalizeToolResultImages } =
  await import("../../open-sse/translator/request/openai-to-claude/imageBlocks.ts");
const { storeGeminiThoughtSignature, clearGeminiThoughtSignatureMemoryForTests } =
  await import("../../open-sse/services/geminiThoughtSignatureStore.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
const json = (v: unknown) => JSON.stringify(v);
type Json = Record<string, any>;

// ── Claude -> Gemini ──────────────────────────────────────────────────────────
clearGeminiThoughtSignatureMemoryForTests();
for (const id of ["t1", "t2"]) storeGeminiThoughtSignature(id, `SIG_${id}`);
{
  const req = claudeToGeminiRequest(
    "gemini-2.5-pro",
    {
      max_tokens: 100,
      messages: [
        { role: "user", content: "go" },
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "t1", name: "mcp/read file", input: { p: 1 } }],
        },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
      ],
    },
    false,
    null
  ) as Json;
  const parts = req.contents.flatMap((c: Json) => c.parts);
  const call = parts.find((p: Json) => p.functionCall)?.functionCall;
  const answer = parts.find((p: Json) => p.functionResponse)?.functionResponse;
  check(
    "Claude to Gemini: a signed call goes out under its own tool name",
    typeof call?.name === "string" && call.name.length > 0 && call.name === answer?.name,
    json({ call, answer })
  );
  check("Claude to Gemini: the call keeps its arguments", json(call?.args) === json({ p: 1 }));
}
{
  let error: any = null;
  try {
    claudeToGeminiRequest(
      "gemini-2.5-pro",
      {
        max_tokens: 100,
        messages: [
          { role: "user", content: "go" },
          { role: "assistant", content: [{ type: "tool_use", id: "t2", name: 7, input: {} }] },
        ],
      },
      false,
      null
    );
  } catch (e) {
    error = e;
  }
  check(
    "Claude to Gemini: a tool_use name that is not text is a typed 400",
    error?.statusCode === 400 && String(error?.message).includes("is not text"),
    String(error?.message)
  );
}
{
  const req = claudeToGeminiRequest(
    "gemini-2.5-pro",
    {
      max_tokens: 100,
      messages: [
        { role: "user", content: "go" },
        { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Read", input: {} }] },
        { role: "user", content: "the first result was compacted away" },
        { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "out" }] },
      ],
    },
    false,
    null
  ) as Json;
  const names = req.contents
    .flatMap((c: Json) => c.parts)
    .filter((p: Json) => p.functionResponse)
    .map((p: Json) => p.functionResponse.name);
  check(
    "Claude to Gemini: a reused id answers the call of its own turn",
    json(names) === json(["Bash"]),
    json(names)
  );
}

// ── OpenAI -> Antigravity: own keys only ──────────────────────────────────────
{
  const req = openaiToCloudCodeGeminiRequest(
    "gemini-3-pro",
    {
      messages: [
        { role: "user", content: "go" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            { id: "constructor", type: "function", function: { name: "ls", arguments: "{}" } },
          ],
        },
        { role: "user", content: "never mind" },
      ],
    },
    false,
    {}
  ) as Json;
  const contents = req.request?.contents ?? req.contents ?? [];
  const responses = contents
    .flatMap((c: Json) => c.parts ?? [])
    .filter((p: Json) => p.functionResponse);
  check(
    'OpenAI to Antigravity: a call id "constructor" without a result gets no made-up result',
    responses.length === 0,
    json(responses)
  );
}

// ── OpenAI -> Claude ──────────────────────────────────────────────────────────
{
  const longName = "tool_" + "x".repeat(80);
  const req = openaiToClaudeRequest(
    "claude-sonnet-4-5",
    {
      messages: [{ role: "user", content: "go" }],
      tools: [{ type: "function", function: { name: longName, parameters: { type: "object" } } }],
      tool_choice: { type: "function", function: { name: longName } },
    },
    false,
    { _provider: "claude" }
  ) as Json;
  check(
    "OpenAI to Claude: a forced long tool name matches its declared wire name",
    req.tool_choice?.name === req.tools?.[0]?.name && req.tools[0].name.length <= 64,
    json({ choice: req.tool_choice, tool: req.tools?.[0]?.name })
  );
}
{
  const req = openaiToClaudeRequest(
    "claude-sonnet-4-5",
    {
      messages: [{ role: "user", content: "go" }],
      tools: [{ type: "function", function: { name: "read", parameters: {} } }],
      tool_choice: { type: "function", function: { name: "proxy_read" } },
    },
    false,
    { _provider: "claude" }
  ) as Json;
  check(
    "OpenAI to Claude: a forced name that is already the declared wire name is not prefixed twice",
    req.tool_choice?.name === "proxy_read" && req.tools?.[0]?.name === "proxy_read",
    json({ choice: req.tool_choice, tool: req.tools?.[0]?.name })
  );
}
{
  const req = openaiToClaudeRequest(
    "claude-sonnet-4-5",
    {
      messages: [{ role: "user", content: "go" }],
      tools: [{ type: "function", function: { name: "proxy_x", parameters: {} } }],
      tool_choice: { type: "function", function: { name: "proxy_x" } },
    },
    false,
    { _provider: "claude" }
  ) as Json;
  check(
    "OpenAI to Claude: a client tool named proxy_x is forced by its declared wire name",
    req.tools?.[0]?.name === "proxy_proxy_x" && req.tool_choice?.name === "proxy_proxy_x",
    json({ choice: req.tool_choice, tool: req.tools?.[0]?.name })
  );
}
{
  const userImage = (imageUrl: unknown) =>
    openaiToClaudeRequest(
      "claude-sonnet-4-5",
      {
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "look" },
              { type: "image_url", image_url: imageUrl },
            ],
          },
        ],
      },
      false,
      { _provider: "claude" }
    ) as Json;
  const images = (req: Json) =>
    (req.messages ?? [])
      .flatMap((m: Json) => (Array.isArray(m.content) ? m.content : []))
      .filter((b: Json) => b.type === "image");
  const data = images(userImage("data:image/png;base64,iVBORw0KGgo="));
  check(
    "OpenAI to Claude: a user image_url given as a data URL string becomes a base64 image",
    data.length === 1 &&
      data[0].source?.type === "base64" &&
      data[0].source.media_type === "image/png" &&
      data[0].source.data === "iVBORw0KGgo=",
    json(data)
  );
  const web = images(userImage("https://example.com/a.png"));
  check(
    "OpenAI to Claude: a user image_url given as a URL string becomes a url image",
    web.length === 1 &&
      web[0].source?.type === "url" &&
      web[0].source.url === "https://example.com/a.png",
    json(web)
  );
  let refused = "";
  try {
    userImage({ href: "https://example.com/a.png" });
  } catch (error) {
    refused = String((error as Error)?.message ?? error);
  }
  check(
    "OpenAI to Claude: an image_url without url text is still refused in plain words",
    refused.includes("no url text"),
    refused
  );
}
{
  const args = JSON.stringify(JSON.stringify({ path: "a.txt" }));
  const req = openaiToClaudeRequest(
    "claude-sonnet-4-5",
    {
      messages: [
        { role: "user", content: "go" },
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: args } }],
        },
        { role: "tool", tool_call_id: "c1", content: "ok", is_error: "yes" },
      ],
    },
    false,
    { _provider: "claude" }
  ) as Json;
  const blocks = req.messages.flatMap((m: Json) => m.content);
  const use = blocks.find((b: Json) => b.type === "tool_use");
  const result = blocks.find((b: Json) => b.type === "tool_result");
  check(
    "OpenAI to Claude: arguments encoded twice are decoded once more",
    json(use?.input) === json({ path: "a.txt" }),
    json(use?.input)
  );
  check(
    "OpenAI to Claude: is_error is true only for true",
    result?.is_error === false,
    json(result?.is_error)
  );
}

// ── thinking budget: own keys only ────────────────────────────────────────────
{
  const r = fitThinkingToMaxTokens(
    "fixture-model-trq",
    32000,
    { type: "enabled", budget_tokens: 4000 },
    "constructor"
  );
  check(
    'thinking budget: a provider id "constructor" gives plain numbers',
    Number.isFinite(r.maxTokens) && Number((r.thinking as Json)?.budget_tokens) === 4000,
    json(r)
  );
}

// ── Responses -> Chat ─────────────────────────────────────────────────────────
const IMG = "data:image/png;base64,iVBORw0KGgo=";
const chat = (input: unknown[], extra: Json = {}, credentials: Json = { provider: "openai" }) =>
  openaiResponsesToOpenAIRequest("gpt-5.5", { input, ...extra }, false, credentials) as Json;
{
  const out = chat([
    { type: "message", role: "user", content: [{ type: "input_text", text: "go" }] },
    { type: "function_call", call_id: "a", name: "shot", arguments: "{}" },
    { type: "function_call", call_id: "b", name: "shot", arguments: "{}" },
    { type: "function_call_output", call_id: "a", output: [{ type: "input_image", image_url: IMG }] },
    { type: "function_call_output", call_id: "b", output: [{ type: "input_image", image_url: IMG }] },
    { type: "message", role: "user", content: [{ type: "input_text", text: "next" }] },
  ]);
  const roles = out.messages.map((m: Json) => m.role);
  check(
    "Responses to Chat: the images of two tool results follow both results",
    json(roles) === json(["user", "assistant", "tool", "tool", "user", "user"]) &&
      Array.isArray(out.messages[4].content) &&
      out.messages[4].content.length === 2,
    json(roles)
  );
  check(
    "Responses to Chat: the tool text says the image follows",
    String(out.messages[2].content).includes("sent in the user message"),
    String(out.messages[2].content)
  );
}
{
  const out = chat([
    { type: "message", role: "user", content: [{ type: "input_text", text: "go" }] },
    { type: "function_call", call_id: "old", name: "ls", arguments: "{}" },
    { type: "message", role: "user", content: [{ type: "input_text", text: "again" }] },
    { type: "function_call", call_id: "new", name: "ls", arguments: "{}" },
    { type: "function_call_output", output: "listing" },
  ]);
  const tool = out.messages.find((m: Json) => m.role === "tool");
  check(
    "Responses to Chat: an id-less output answers its own turn's call, not an older one",
    tool?.tool_call_id === "new",
    json(tool)
  );
}
{
  const out = chat([
    { type: "message", role: "user", content: [{ type: "input_text", text: "go" }] },
    { type: "custom_tool_call", call_id: "c1", name: "apply_patch", input: "x" },
    { type: "custom_tool_call", call_id: "c2", name: "apply_patch", input: "y" },
    { type: "custom_tool_call_output", output: "one" },
    { type: "custom_tool_call_output", output: "two" },
  ]);
  const ids = out.messages.filter((m: Json) => m.role === "tool").map((m: Json) => m.tool_call_id);
  check(
    "Responses to Chat: each id-less custom tool output claims one call, in order",
    json(ids) === json(["c1", "c2"]),
    json(ids)
  );
}
{
  const input = [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }];
  const cursor = chat(input, { conversation_id: "conv_1" }, { provider: "cursor" });
  const other = chat(input, { conversation_id: "conv_1" }, { provider: "nvidia" });
  check(
    "Responses to Chat: conversation_id stays for Cursor and goes for other non-OpenAI targets",
    cursor.conversation_id === "conv_1" && !("conversation_id" in other),
    json([cursor.conversation_id, other.conversation_id])
  );
  const none = chat(input, { tool_choice: "none" }, { provider: "nvidia" });
  const required = chat(input, { tool_choice: "required" }, { provider: "nvidia" });
  check(
    'Responses to Chat: "none" without tools is dropped, "required" is kept',
    !("tool_choice" in none) && required.tool_choice === "required",
    json([none.tool_choice, required.tool_choice])
  );
}
{
  const out = chat([]);
  check(
    "Responses to Chat: an empty input still sends one user message",
    out.messages?.length === 1 && out.messages[0].role === "user",
    json(out.messages)
  );
}

// ── reasoning effort for the Kiro step ────────────────────────────────────────
check(
  'Responses effort: "max" stays "max" for Kiro',
  normalizeResponsesReasoningEffort("max", "claude-sonnet-4.5", "kiro") === "max"
);
check(
  'Responses effort: "max" is "xhigh" for a plain OpenAI model',
  normalizeResponsesReasoningEffort("max", "gpt-4.1", "openai") === "xhigh"
);

// ── one image part as a Claude image ──────────────────────────────────────────
{
  const wrapped = "data:image/png;base64,iVBO\r\nRw0K";
  check(
    "image part: a data URL in {url} becomes a base64 image, line breaks removed",
    json(openAiImagePartToClaudeBlock({ type: "image_url", image_url: { url: wrapped } })) ===
      json({ type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0K" } })
  );
  check(
    "image part: a plain-string https image_url becomes a url image",
    json(openAiImagePartToClaudeBlock({ type: "image_url", image_url: " https://x.test/a.png " })) ===
      json({ type: "image", source: { type: "url", url: "https://x.test/a.png" } })
  );
  check(
    "image part: an AI SDK {type: image, image} part becomes an image",
    openAiImagePartToClaudeBlock({ type: "image", image: "data:image/jpeg;base64,/9j/" })?.source
      ?.media_type === "image/jpeg"
  );
  const nulls = [
    { type: "image", source: { type: "base64", media_type: "image/png", data: "x" } },
    { type: "text", text: "hi" },
    { type: "image_url", image_url: { url: "   " } },
    { type: "image_url", image_url: { url: 42 } },
    { type: "image_url" },
    { type: "image_url", image_url: { url: "data:image/png;base64," } },
    { type: "image", image: 7 },
  ].map((part) => openAiImagePartToClaudeBlock(part as Json));
  check(
    "image part: a Claude image, text, an empty or non-text URL and empty data give null",
    nulls.every((v) => v === null),
    json(nulls)
  );
  const textOnly = [{ type: "text", text: "ok" }];
  check(
    "tool result images: text-only content is the same array (no copy)",
    normalizeToolResultImages(textOnly) === textOnly
  );
  const marked = normalizeToolResultImages([
    { type: "image_url", image_url: "https://x.test/b.png", cache_control: { type: "ephemeral" } },
    { type: "image_url", image_url: { url: "" } },
  ]) as Json[];
  check(
    "tool result images: the cache marker stays on the image, an empty image part is dropped",
    marked.length === 1 && marked[0].cache_control?.type === "ephemeral",
    json(marked)
  );
}

process.stdout.write(failed ? `FAIL  ${failed} check(s)\n` : "PASS  all request restores\n");
process.exit(failed ? 1 : 0);
