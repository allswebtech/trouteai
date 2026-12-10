// Request shapes the Messages API allows that reach Kiro incomplete on the Claude path: each line
// names one, PASS when what the client sent is still in the Kiro payload (as text, a field or a
// clear sentence to the model), FAIL when it is gone without a trace. Kiro has no field for most
// of them, so "carried" means carried as text. Fake data only; no network. Run from the
// repository root:  sh tests/checks/run.sh check-kiro-claude-blocks.mts
const write = (line: string) => process.stdout.write(`${line}\n`);
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { initTranslators, translateRequest } = await import("../../open-sse/translator/index.ts");
const { sanitizeKiroTools } = await import("../../open-sse/utils/kiroSanitizer.ts");
await initTranslators();

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

type Json = Record<string, any>;
const CREDS = { providerSpecificData: { profileArn: "arn:aws:codewhisperer:us-east-1:000000000000:profile/TEST" } };
/** The Kiro payload as JSON text (tools cleaned as chatCore does), or the error. */
function kiro(body: Json): { json: string; payload: Json | null } {
  delete process.env.TROUTEAI_KIRO_CLAUDE_DIRECT;
  try {
    const payload = translateRequest("claude", "kiro", body.model, structuredClone(body), true, CREDS, "kiro");
    const context = payload.conversationState.currentMessage.userInputMessage.userInputMessageContext;
    if (context?.tools) context.tools = sanitizeKiroTools(context.tools).tools;
    return { json: JSON.stringify(payload), payload };
  } catch (e) {
    return { json: `threw ${e instanceof Error ? e.message : String(e)}`, payload: null };
  }
}
const M = "claude-opus-5-5";
const TOOLS = [
  { name: "Bash", description: "Run a command", input_schema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } },
];
const request = (messages: Json[], extra: Json = {}): Json => ({
  model: M, max_tokens: 32000, system: "You are an agent.", tools: TOOLS,
  thinking: { type: "adaptive" }, output_config: { effort: "high" }, messages, ...extra,
});
const user = (content: unknown) => ({ role: "user", content });
const assistant = (content: unknown) => ({ role: "assistant", content });
const CALL = assistant([{ type: "tool_use", id: "toolu_A", name: "Bash", input: { command: "ls" } }]);
const SEARCH = { type: "search_result", source: "https://example.org/doc", title: "Doc", content: [{ type: "text", text: "FOUND-MARK" }] };

// ---- content blocks ----------------------------------------------------------------------------
check(
  "a search_result block in a user message reaches Kiro",
  kiro(request([user([SEARCH, { type: "text", text: "use the result" }])])).json.includes("FOUND-MARK")
);
check(
  "a search_result beside text inside a tool_result reaches Kiro",
  kiro(request([user("go"), CALL, user([{ type: "tool_result", tool_use_id: "toolu_A", content: [{ type: "text", text: "intro" }, SEARCH] }])])).json.includes("FOUND-MARK")
);
check(
  "a search_result alone inside a tool_result reaches Kiro",
  kiro(request([user("go"), CALL, user([{ type: "tool_result", tool_use_id: "toolu_A", content: [SEARCH] }])])).json.includes("FOUND-MARK")
);
check(
  "a tool_reference beside text inside a tool_result reaches Kiro",
  kiro(request([user("go"), CALL, user([{ type: "tool_result", tool_use_id: "toolu_A", content: [{ type: "text", text: "loaded" }, { type: "tool_reference", tool_name: "mcp__srv__REF-MARK" }] }])])).json.includes("REF-MARK")
);
{
  const { payload } = kiro(request([user("go"), CALL, user([{ type: "tool_result", tool_use_id: "toolu_A", content: [{ type: "text", text: "" }] }])]));
  const text = payload?.conversationState.currentMessage.userInputMessage.userInputMessageContext.toolResults[0].content[0].text;
  check("a tool_result whose only text block is empty reads as no output", text === "(no output)", JSON.stringify(text));
}
check(
  "a document given as content blocks (source.type content) reaches Kiro as text",
  kiro(request([user([{ type: "document", title: "Notes", source: { type: "content", content: [{ type: "text", text: "DOC-MARK" }] } }, { type: "text", text: "summarize" }])])).json.includes("DOC-MARK")
);
check(
  "an earlier MCP connector result (mcp_tool_result) stays in the history",
  kiro(request([user("go"), assistant([
    { type: "mcp_tool_use", id: "mcptoolu_1", name: "echo", server_name: "srv", input: { a: 1 } },
    { type: "mcp_tool_result", tool_use_id: "mcptoolu_1", is_error: false, content: [{ type: "text", text: "MCP-MARK" }] },
    { type: "text", text: "done" }]), user("next")])).json.includes("MCP-MARK")
);
check(
  "an earlier code execution result stays in the history",
  kiro(request([user("go"), assistant([
    { type: "server_tool_use", id: "srvtoolu_2", name: "code_execution", input: { code: "print(1)" } },
    { type: "code_execution_tool_result", tool_use_id: "srvtoolu_2", content: { type: "code_execution_result", stdout: "CODE-MARK", stderr: "", return_code: 0, content: [] } },
    { type: "text", text: "done" }]), user("next")])).json.includes("CODE-MARK")
);
check(
  "an earlier web search result stays in the history",
  kiro(request([user("go"), assistant([
    { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "kiro" } },
    { type: "web_search_tool_result", tool_use_id: "srvtoolu_1", content: [{ type: "web_search_result", url: "https://example.org", title: "WEB-MARK", encrypted_content: "x" }] },
    { type: "text", text: "found" }]), user("next")])).json.includes("WEB-MARK")
);
check(
  "a server-side compaction block (its summary) stays in the history",
  kiro(request([user("go"), assistant([{ type: "compaction", content: "SUMMARY-MARK of everything before" }, { type: "text", text: "continuing" }]), user("next")])).json.includes("SUMMARY-MARK")
);
check(
  "a tool_result whose tool_use is gone keeps its text",
  kiro(request([user("go"), assistant("ok"), user([{ type: "tool_result", tool_use_id: "toolu_GONE", content: "ORPHAN-MARK" }, { type: "text", text: "continue" }])])).json.includes("ORPHAN-MARK")
);

{
  const { payload } = kiro(request([user("  indented first line\nsecond line\n")]));
  const content: string = payload?.conversationState.currentMessage.userInputMessage.content || "";
  check("the indentation of a message's first line is kept", content.includes("\n\n  indented first line"), JSON.stringify(content.slice(-40)));
  check("a message's closing newline is kept", content.endsWith("second line\n"), JSON.stringify(content.slice(-40)));
}
{
  // Also before the JSON instruction, and in a history turn, and for OpenAI-format clients.
  const json = kiro(request([user("  indented\n")], { output_config: { effort: "high", format: { type: "json_object" } } })).payload;
  const content: string = json?.conversationState.currentMessage.userInputMessage.content || "";
  check("with structured output the message keeps its edges", content.includes("\n\n  indented\n\n\nReply with exactly one JSON object"), JSON.stringify(content.slice(-90)));
  const hist = kiro(request([user("  first\n"), assistant("ok"), user("next")])).payload;
  const first = (hist?.conversationState.history as Json[]).find((h) => h.userInputMessage?.content?.includes("first"));
  check("a history turn keeps its edges (after the lines it was sent with)", /\(UTC\)\]\n\n  first\n$/.test(first?.userInputMessage.content ?? ""), JSON.stringify(first?.userInputMessage.content));
  const openai = translateRequest("openai", "kiro", M, { model: M, messages: [{ role: "user", content: "  indented\n" }] }, true, CREDS, "kiro");
  check("an OpenAI-format client's message keeps its edges", String(openai.conversationState.currentMessage.userInputMessage.content).endsWith("\n\n  indented\n"), JSON.stringify(String(openai.conversationState.currentMessage.userInputMessage.content).slice(-30)));
  const blank = kiro(request([user("go"), assistant("ok"), user("   \n ")])).payload;
  check("text that is all whitespace still counts as no text", /\.\.\.|\(empty\)/.test(String(blank?.conversationState.currentMessage.userInputMessage.content)) || !/\n \n|   \n/.test(String(blank?.conversationState.currentMessage.userInputMessage.content)), JSON.stringify(String(blank?.conversationState.currentMessage.userInputMessage.content).slice(-30)));
}

// ---- request fields ----------------------------------------------------------------------------
{
  const forced = kiro(request([user("go")], { tool_choice: { type: "tool", name: "Bash" } })).json;
  const free = kiro(request([user("go")])).json;
  const strip = (s: string) => s.replace(/Current date is [^\]]*/g, "");
  check("tool_choice naming a tool changes what Kiro gets", strip(forced) !== strip(free));
  const none = kiro(request([user("go")], { tool_choice: { type: "none" } })).json;
  check("tool_choice none changes what Kiro gets", strip(none) !== strip(free));
}
check(
  "the older structured-output field (output_format) becomes the JSON instruction",
  kiro(request([user("title please")], { output_format: { type: "json_schema", schema: { type: "object", properties: { title: { type: "string" } } } } })).json.includes("JSON Schema")
);
check(
  "output_config.format becomes the JSON instruction",
  kiro(request([user("title please")], { output_config: { effort: "low", format: { type: "json_schema", schema: { type: "object", properties: { title: { type: "string" } } } } } })).json.includes("JSON Schema")
);
{
  const { payload } = kiro(request([user("go")], { thinking: { type: "between_tools" }, output_config: undefined }));
  check("thinking between_tools without an effort asks Kiro for thinking", !!payload?.additionalModelRequestFields?.thinking, JSON.stringify(payload?.additionalModelRequestFields ?? null));
}

// ---- the words the model reads, on both Claude paths -------------------------------------------
function kiroOn(body: Json, direct: boolean): string {
  if (direct) delete process.env.TROUTEAI_KIRO_CLAUDE_DIRECT;
  else process.env.TROUTEAI_KIRO_CLAUDE_DIRECT = "0";
  try {
    return JSON.stringify(translateRequest("claude", "kiro", body.model, structuredClone(body), true, CREDS, "kiro"));
  } catch (e) {
    return `threw ${e instanceof Error ? e.message : String(e)}`;
  } finally {
    delete process.env.TROUTEAI_KIRO_CLAUDE_DIRECT;
  }
}
for (const direct of [true, false]) {
  const where = direct ? "direct" : "switch off";
  const orphan = kiroOn(request([user("go"), assistant("ok"), user([{ type: "tool_result", tool_use_id: "toolu_GONE", is_error: true, content: [{ type: "text", text: "ORPHAN-MARK" }] }, { type: "text", text: "continue" }])]), direct);
  check(
    `${where}: an orphan tool_result is said to be the result of an earlier tool call (and that it failed)`,
    orphan.includes("[The result of an earlier tool call (toolu_GONE), which failed; the call itself is no longer in this conversation]") && orphan.includes("ORPHAN-MARK"),
    orphan.slice(0, 120)
  );
  const upload = kiroOn(request([user([{ type: "container_upload", file_id: "file_UPLOAD" }, { type: "text", text: "look at it" }])]), direct);
  check(`${where}: a container_upload is one line that says what it was`, upload.includes("[A file was uploaded to the code execution container: file_UPLOAD]"));
  const unknown = kiroOn(request([user([{ type: "browser_state", tabs: [] }, { type: "text", text: "go on" }])]), direct);
  check(`${where}: a block with nothing readable is one line that says what it was`, unknown.includes("[A browser_state block was here; this model cannot read it]"));
  const empty = kiroOn(request([user("go"), CALL, user([{ type: "tool_result", tool_use_id: "toolu_A", content: [{ type: "text", text: "" }] }])]), direct);
  check(`${where}: an empty text result is "(no output)", not the JSON of its blocks`, empty.includes('"text":"(no output)"') && !empty.includes('[{\\"type\\"'), empty.slice(-200));
  const search = kiroOn(request([user([SEARCH, { type: "text", text: "use it" }])]), direct);
  check(`${where}: a search result reads with its title and source`, search.includes("[Search result: Doc (https://example.org/doc)]\\nFOUND-MARK"), search.slice(0, 200));
}
// Other upstreams through the OpenAI format are not changed: the blocks Kiro gets as text stay
// out there as before.
{
  const body = request([user([SEARCH, { type: "text", text: "use the result" }])]);
  const openai = JSON.stringify(translateRequest("claude", "openai", M, structuredClone(body), true, null, "openai"));
  check("an OpenAI-format upstream gets no search-result text (unchanged)", !openai.includes("FOUND-MARK"));
}

// ---- a tool call left without a result (the person pressed Stop) -------------------------------
{
  const SENT = "The tool call was interrupted before it returned a result.";
  const TWO = assistant([
    { type: "tool_use", id: "toolu_A", name: "Bash", input: { command: "ls" } },
    { type: "tool_use", id: "toolu_B", name: "Bash", input: { command: "pwd" } },
  ]);
  const shapes: Array<[string, Json[], string[]]> = [
    ["a call, then the person's next message", [user("go"), CALL, user("never mind, stop")], ["toolu_A"]],
    ["two calls, one result", [user("go"), TWO, user([{ type: "tool_result", tool_use_id: "toolu_A", content: "a.txt" }])], ["toolu_B"]],
    ["a conversation that ends on the call", [user("go"), CALL], ["toolu_A"]],
  ];
  for (const [name, messages, ids] of shapes) {
    for (const direct of [true, false]) {
      const json = kiroOn(request(messages), direct);
      const p = json.startsWith("threw") ? null : JSON.parse(json);
      const results: Json[] = [
        ...(p?.conversationState.history || []).flatMap((h: Json) => h.userInputMessage?.userInputMessageContext?.toolResults || []),
        ...(p?.conversationState.currentMessage.userInputMessage.userInputMessageContext?.toolResults || []),
      ];
      const got = ids.map((id) => results.find((r) => r.toolUseId === id));
      // Both paths say "error": the old path's OpenAI step marks the filled-in result as failed,
      // and the Kiro step turns that marker into the status.
      check(
        `${direct ? "direct" : "switch off"}: ${name}: the call without a result is said to be interrupted, as a failed result`,
        got.every((r) => r && r.content?.[0]?.text === SENT && r.status === "error"),
        JSON.stringify(got)
      );
    }
  }
}

// ---- Anthropic's own client tools sent by their type ------------------------------------------
for (const direct of [true, false]) {
  const json = kiroOn(request([user("go")], {
    tools: [
      { type: "bash_20250124", name: "bash" },
      { type: "memory_20250818", name: "memory" },
      { type: "web_search_20250305", name: "web_search" },
      { type: "text_editor_20250728", name: "str_replace_based_edit_tool" },
    ],
  }), direct);
  const p = json.startsWith("threw") ? null : JSON.parse(json);
  const specs: Json[] = p?.conversationState.currentMessage.userInputMessage.userInputMessageContext?.tools || [];
  const props = (name: string) => Object.keys(specs.find((t) => t.toolSpecification.name === name)?.toolSpecification.inputSchema.json.properties || {}).join(",");
  const where = direct ? "direct" : "switch off";
  check(`${where}: the bash tool gets the SDK's parameters`, props("bash") === "command,restart", props("bash"));
  check(`${where}: the memory tool gets the SDK's command parameters`, props("memory") === "command,path,view_range,file_text,old_str,new_str,insert_line,insert_text,old_path,new_path", props("memory"));
  // TRouteAI runs web search itself unless an operator rule sends it to the upstream; then it is
  // a client tool with a query.
  check(`${where}: web search as a client tool gets its query`, props("web_search") === "query", props("web_search"));
  check(`${where}: the text editor stays without parameters (no input type in the SDK)`, props("str_replace_based_edit_tool") === "", props("str_replace_based_edit_tool"));
}

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
