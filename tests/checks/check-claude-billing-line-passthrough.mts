// A Claude Code client sends a per-turn `x-anthropic-billing-header: ...` line at the top of its
// own system prompt. On the Claude-to-Claude passthrough to a non-Anthropic host (wafer here, with
// a MiniMax model) that line is dropped, so the host's prompt-cache prefix stays the same between
// turns; the rest of the system prompt arrives unchanged and the client's body is not changed. A
// first-party Anthropic provider and a model named "claude..." keep it.
// Through handleChatCore itself, with fetch answering in place of the provider. Fake data only;
// no network. Run from the repository root:
//   sh tests/checks/run.sh check-claude-billing-line-passthrough.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { handleChatCore } = await import("../../open-sse/handlers/chatCore.ts");
const { initTranslators } = await import("../../open-sse/translator/index.ts");
const { dropBillingLine, shouldDropBillingLine } =
  await import("../../open-sse/handlers/chatCore/claudeBillingLine.ts");
await initTranslators();

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

const quiet = { info() {}, warn() {}, debug() {}, error() {} };
const BILLING = "x-anthropic-billing-header: cc_version=9.9.9.abc; cc_entrypoint=cli; cch=1a2b3;";

async function send(provider: string, model: string, body: Record<string, unknown>) {
  let sent: any = null;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init: { body?: string } = {}) => {
    try {
      sent = JSON.parse(String(init.body || "null"));
    } catch {
      sent = null;
    }
    return new Response(
      JSON.stringify({
        id: "msg_fake1",
        type: "message",
        role: "assistant",
        model,
        content: [{ type: "text", text: "ok" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 3, output_tokens: 1 },
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }) as never;
  try {
    const result: any = await handleChatCore({
      body,
      modelInfo: { provider, model },
      credentials: { apiKey: "fake-api-key-0000" },
      clientRawRequest: {
        endpoint: "/v1/messages",
        body,
        headers: { "user-agent": "claude-cli/9.9.9 (external, cli)" },
      },
      log: quiet,
    } as never);
    if (result?.response) await result.response.text();
    return sent;
  } finally {
    globalThis.fetch = realFetch;
  }
}

const systemText = (sent: any): string =>
  Array.isArray(sent?.system)
    ? sent.system.map((b: any) => (typeof b?.text === "string" ? b.text : "")).join("\n")
    : String(sent?.system ?? "");

const body = () => ({
  model: "MiniMax-M2.7",
  max_tokens: 100,
  stream: false,
  system: [
    { type: "text", text: BILLING },
    { type: "text", text: "You are a coding agent.", cache_control: { type: "ephemeral" } },
  ],
  messages: [{ role: "user", content: "hi" }],
});

// ---- Through handleChatCore ---------------------------------------------------------------------
{
  const clientBody = body();
  const before = JSON.stringify(clientBody);
  const sent = await send("wafer", "MiniMax-M2.7", clientBody);
  check("wafer: the request reached the provider", sent !== null);
  check(
    "wafer: the client's billing line is not sent",
    !systemText(sent).includes("x-anthropic-billing-header"),
    systemText(sent).slice(0, 120)
  );
  check(
    "wafer: the rest of the system prompt and its cache_control arrive",
    Array.isArray(sent?.system) &&
      sent.system.some(
        (b: any) => b?.text === "You are a coding agent." && b?.cache_control?.type === "ephemeral"
      ),
    JSON.stringify(sent?.system)
  );
  check("wafer: the client's own body is not changed", JSON.stringify(clientBody) === before);

  // Two turns with different billing values send the same system prompt (stable cache prefix).
  const second = body();
  (second.system[0] as any).text = BILLING.replace("1a2b3", "9f8e7");
  const sent2 = await send("wafer", "MiniMax-M2.7", second);
  check(
    "wafer: two turns send the same system prompt",
    JSON.stringify(sent?.system) === JSON.stringify(sent2?.system)
  );

  // A string system prompt that starts with the line keeps the text after it.
  const stringBody = { ...body(), system: `${BILLING}\nBe brief.` };
  const sent3 = await send("wafer", "MiniMax-M2.7", stringBody);
  check(
    "wafer: a string system prompt loses only the billing line",
    systemText(sent3) === "Be brief." ||
      (Array.isArray(sent3?.system) && systemText(sent3).trim() === "Be brief."),
    JSON.stringify(sent3?.system)
  );
}

// ---- Who keeps the line --------------------------------------------------------------------------
{
  check("anthropic keeps the line", shouldDropBillingLine("anthropic", "some-model") === false);
  check("claude keeps the line", shouldDropBillingLine("claude", "claude-sonnet-5") === false);
  check(
    "an anthropic-compatible host keeps the line",
    shouldDropBillingLine("anthropic-compatible-abc", "x") === false
  );
  check(
    "a claude-named model on another host keeps the line",
    shouldDropBillingLine("minimax", "claude-sonnet-5") === false
  );
  check(
    "minimax with its own model drops it",
    shouldDropBillingLine("minimax", "MiniMax-M2") === true
  );
  check("a missing model does not throw", shouldDropBillingLine("kimi-coding", null) === true);
}

// ---- The helper ---------------------------------------------------------------------------------
{
  const only: Record<string, unknown> = { system: BILLING };
  dropBillingLine(only);
  check("a system prompt that is only the line is removed", !("system" in only));

  const blocks = [{ type: "text", text: "plain" }];
  const untouched: Record<string, unknown> = { system: blocks };
  dropBillingLine(untouched);
  check("a system prompt without the line keeps the same array", untouched.system === blocks);

  const mid: Record<string, unknown> = { system: `first line\n${BILLING}` };
  dropBillingLine(mid);
  check("a billing line that is not at the start is kept", mid.system === `first line\n${BILLING}`);

  const weird: Record<string, unknown> = {
    system: [null, 7, { type: "image" }, { text: BILLING }],
  };
  dropBillingLine(weird);
  check(
    "odd blocks are kept, the billing block is dropped",
    Array.isArray(weird.system) && (weird.system as unknown[]).length === 3
  );
}

process.stdout.write(failed === 0 ? "PASS  all\n" : `FAIL  ${failed} case(s)\n`);
process.exit(failed === 0 ? 0 : 1);
