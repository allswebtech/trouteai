// Request services: thinking stays on tool-result turns, null entries never break the session
// fingerprint, the context-compression notice is byte-stable (prefix cache), the web_fetch
// fallback tool is built in the client's own format, and a Claude 403 "Request not allowed"
// never switches the account off. Offline.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-thinking-session-webfetch.mts
const write = (line: string) => process.stdout.write(`${line}\n`);
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};

const { normalizeThinkingConfig } = await import("../../open-sse/services/provider.ts");
const { generateSessionId } = await import("../../open-sse/services/sessionManager.ts");
const { compressContext } = await import("../../open-sse/services/contextManager.ts");
const { prepareWebFetchFallbackBody, TROUTEAI_WEB_FETCH_FALLBACK_TOOL_NAME } =
  await import("../../open-sse/services/webFetchInterception.ts");
const { classifyProviderError } = await import("../../open-sse/services/errorClassifier.ts");
const { initTranslators, translateRequest } = await import("../../open-sse/translator/index.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

// ---- thinking config by the last turn -------------------------------------------------------
{
  const thinking = () => ({ type: "enabled", budget_tokens: 2048 });
  const keeps = (body: Record<string, unknown>) =>
    (normalizeThinkingConfig(body) as Record<string, unknown>).thinking !== undefined;
  check(
    "thinking: kept on a user turn",
    keeps({ thinking: thinking(), messages: [{ role: "user" }] })
  );
  check(
    "thinking: kept on an OpenAI tool-result turn",
    keeps({ thinking: thinking(), messages: [{ role: "assistant" }, { role: "tool" }] })
  );
  check(
    "thinking: kept on a Gemini function turn",
    keeps({ thinking: thinking(), contents: [{ role: "model" }, { role: "function" }] })
  );
  check(
    "thinking: dropped on an assistant prefill",
    !keeps({ thinking: thinking(), messages: [{ role: "user" }, { role: "assistant" }] })
  );
  check(
    "thinking: dropped on a Gemini model prefill",
    !keeps({ thinking: thinking(), contents: [{ role: "user" }, { role: "model" }] })
  );
  check(
    "thinking: an explicit off stays on a prefill",
    keeps({ thinking: { type: "disabled" }, messages: [{ role: "assistant" }] })
  );
  check("thinking: no messages keeps it", keeps({ thinking: thinking(), messages: [] }));
  check("thinking: a null last entry keeps it", keeps({ thinking: thinking(), messages: [null] }));
  const effort = normalizeThinkingConfig({
    reasoning_effort: "high",
    messages: [{ role: "assistant" }],
  }) as Record<string, unknown>;
  check("thinking: reasoning_effort is never touched", effort.reasoning_effort === "high");
}

// ---- session fingerprint with null entries --------------------------------------------------
{
  let threw = "";
  const safe = (body: unknown) => {
    try {
      return generateSessionId(body as never);
    } catch (error) {
      threw = String((error as Error).message);
      return "threw";
    }
  };
  const base = {
    model: "m",
    messages: [{ role: "user", content: "hello" }],
    tools: [{ name: "a" }, { type: "function", function: { name: "b" } }],
  };
  const clean = safe(base);
  check(
    "session: messages [null] does not throw",
    safe({ model: "m", messages: [null] }) !== "threw",
    threw
  );
  check(
    "session: null and non-object tools are skipped",
    safe({ ...base, tools: [null, 5, "x", ...base.tools, { function: null }] }) === clean,
    threw
  );
  check(
    "session: a null message before the system and user turns is skipped",
    safe({
      model: "m",
      messages: [null, { role: "system", content: "s" }, { role: "user", content: "hello" }],
      tools: base.tools,
    }) ===
      safe({
        model: "m",
        messages: [
          { role: "system", content: "s" },
          { role: "user", content: "hello" },
        ],
        tools: base.tools,
      }),
    threw
  );
  check(
    "session: a null Responses input entry is skipped",
    safe({ model: "m", input: [null, { role: "user", content: "hello" }] }) ===
      safe({ model: "m", input: [{ role: "user", content: "hello" }] }),
    threw
  );
  check(
    "session: tools [null] alone gives no tools part",
    safe({ model: "m", tools: [null] }) === safe({ model: "m" })
  );
}

// ---- compression notice: the same bytes whatever was dropped --------------------------------
{
  const long = "word ".repeat(400);
  const conversation = (turns: number) => [
    { role: "system", content: "You are helpful." },
    ...Array.from({ length: turns }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `${i} ${long}`,
    })),
  ];
  const NOTICE = "[Context compressed: earlier messages removed to fit context window]";
  type Msg = { role: string; content: unknown };
  const compressed = (messages: Msg[]) =>
    (
      compressContext({ model: "m", messages }, { maxTokens: 2000, reserveTokens: 0 }).body as {
        messages: Msg[];
      }
    ).messages;
  // The notice is merged into the leading system message (one system message, at index 0, for
  // gateways that refuse a later one), after the system text so that text stays the prefix.
  const runs = [20, 31].map((turns) => compressed(conversation(turns)));
  const notices = runs.map((messages) => messages[0]?.content);
  check(
    "compression: the notice carries no count",
    notices[0] === `You are helpful.\n${NOTICE}`,
    String(notices[0])
  );
  check("compression: two different drops give the same notice", notices[0] === notices[1]);
  check(
    "compression: one system message, the first",
    runs.every((messages) => messages.filter((m) => m.role === "system").length === 1)
  );
  const bare = compressed(conversation(20).slice(1));
  check(
    "compression: without a system message the notice is its own first message",
    bare[0]?.role === "system" && bare[0]?.content === NOTICE
  );
  const blocks = compressed([
    { role: "system", content: [{ type: "text", text: "You are helpful." }] },
    ...conversation(20).slice(1),
  ]);
  const blockTexts = Array.isArray(blocks[0]?.content)
    ? (blocks[0].content as Array<{ text?: string }>).map((b) => b.text)
    : [];
  check(
    "compression: a block system message keeps its blocks first, the notice last",
    blockTexts.length === 2 && blockTexts[0] === "You are helpful." && blockTexts[1] === NOTICE,
    JSON.stringify(blockTexts)
  );
}

// ---- web_fetch fallback in the client's format ----------------------------------------------
{
  const on = { nativeCodexPassthrough: false, interceptFetchOverride: true };
  const NAME = TROUTEAI_WEB_FETCH_FALLBACK_TOOL_NAME;
  const run = (body: Record<string, unknown>, sourceFormat?: string, targetFormat?: string) =>
    prepareWebFetchFallbackBody(body, { ...on, sourceFormat, targetFormat }).body as Record<
      string,
      any
    >;

  const claude = run(
    {
      messages: [{ role: "user", content: "read https://example.invalid" }],
      tools: [{ type: "web_fetch_20250910", name: "web_fetch", max_uses: 2 }],
      tool_choice: { type: "tool", name: "web_fetch" },
    },
    "claude",
    "openai"
  );
  check(
    "web_fetch, Claude client: the tool is a flat Anthropic tool",
    claude.tools[0].name === NAME &&
      claude.tools[0].input_schema?.required?.[0] === "url" &&
      claude.tools[0].function === undefined &&
      claude.tools.length === 1,
    JSON.stringify(claude.tools[0])
  );
  check(
    "web_fetch, Claude client: {type:tool, name:web_fetch} is forced onto the fallback",
    claude.tool_choice?.type === "tool" && claude.tool_choice?.name === NAME,
    JSON.stringify(claude.tool_choice)
  );

  await (initTranslators as (() => unknown) | undefined)?.();
  const translated = translateRequest(
    "claude",
    "openai",
    "gpt-x",
    { model: "gpt-x", max_tokens: 64, ...claude },
    true,
    null,
    "openai"
  ) as Record<string, any>;
  check(
    "web_fetch, Claude client to an OpenAI target: the translator keeps tool and choice",
    translated.tools?.some((t: any) => t.function?.name === NAME) &&
      (translated.tool_choice?.function?.name === NAME || translated.tool_choice === "required"),
    JSON.stringify({ tools: translated.tools, choice: translated.tool_choice })
  );

  const own = run(
    {
      tools: [
        { type: "web_fetch_20250910", name: "web_fetch" },
        { name: "lookup", input_schema: { type: "object" } },
      ],
      tool_choice: { type: "tool", name: "lookup" },
    },
    "claude",
    "claude"
  );
  check(
    "web_fetch, Claude client: a choice of another tool is left alone",
    own.tool_choice?.name === "lookup" && own.tools.length === 2
  );
  const custom = run(
    {
      tools: [
        { type: "web_fetch", name: "x" },
        { name: "web_fetch", input_schema: { type: "object" } },
      ],
      tool_choice: { type: "tool", name: "web_fetch" },
    },
    "claude",
    "claude"
  );
  check(
    "web_fetch: a client tool named web_fetch keeps its own forced choice",
    custom.tool_choice?.name === "web_fetch" &&
      custom.tools.some((t: any) => t.name === "web_fetch")
  );

  const chat = run(
    { tools: [{ type: "web_fetch" }], tool_choice: { type: "web_fetch" } },
    "openai",
    "claude"
  );
  check(
    "web_fetch, Chat client: nested function tool and choice",
    chat.tools[0].function?.name === NAME && chat.tool_choice?.function?.name === NAME
  );
  const chatNamed = run(
    {
      tools: [{ type: "web_fetch" }],
      tool_choice: { type: "function", function: { name: "web_fetch" } },
    },
    "openai",
    "openai"
  );
  check(
    "web_fetch, Chat client: a function choice named web_fetch goes to the fallback",
    chatNamed.tool_choice?.function?.name === NAME
  );
  const responses = run(
    { tools: [{ type: "web_fetch" }], tool_choice: { type: "web_fetch" } },
    "openai-responses",
    "claude"
  );
  check(
    "web_fetch, Responses client: flat function tool and choice",
    responses.tools[0].name === NAME &&
      responses.tools[0].type === "function" &&
      responses.tool_choice?.name === NAME &&
      responses.tool_choice?.type === "function"
  );
  const noSource = run({ tools: [{ type: "web_fetch" }] }, undefined, "openai-responses");
  check(
    "web_fetch: without a source format the target format still decides",
    noSource.tools[0].name === NAME && noSource.tools[0].type === "function"
  );
  const offBody = { tools: [{ type: "web_fetch" }] };
  check(
    "web_fetch: without the opt-in the body is untouched",
    prepareWebFetchFallbackBody(offBody, { nativeCodexPassthrough: false, sourceFormat: "claude" })
      .body === offBody
  );
}

// ---- a Claude 403 about the request never switches the account off -------------------------
for (const provider of ["claude", "anthropic"]) {
  const body = {
    type: "error",
    error: { type: "permission_error", message: "Request not allowed" },
  };
  check(
    `${provider}: 403 "Request not allowed" is not an account error`,
    classifyProviderError(403, body, provider) === null
  );
}
check(
  'claude: 403 "This organization has been disabled." still switches it off',
  classifyProviderError(403, "This organization has been disabled.", "claude") !== null
);

write(failed === 0 ? "PASS  check-thinking-session-webfetch" : `FAIL  ${failed} case(s)`);
process.exit(failed === 0 ? 0 : 1);
