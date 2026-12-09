// The model id Kiro receives. Kiro's ids are lowercase; a client may send another case
// (MiniMax-M2.5, Claude-Sonnet-4-5) or a dated Claude snapshot (claude-sonnet-4-5-20250929), and
// Kiro would answer that the model is unknown. Each reaches Kiro as the plain lowercase id, the
// effort and thinking suffixes still work in any case, an alias Kiro does not have is still refused
// with the client's own id in the message, and a non-Claude id that ends in digits keeps them.
// Fake data only; no network. Run from the repository root:
//   sh tests/checks/run.sh check-kiro-request-model-id.mts
const write = (line: string) => process.stdout.write(`${line}\n`);
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { initTranslators, translateRequest } = await import("../../open-sse/translator/index.ts");
const { resolveKiroModelAlias } =
  await import("../../open-sse/translator/request/openai-to-kiro/adaptiveThinking.ts");
await initTranslators();

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

type Json = Record<string, any>;
const CREDS = {
  providerSpecificData: { profileArn: "arn:aws:codewhisperer:us-east-1:000000000000:profile/TEST" },
};

const cases: Array<[string, string, string, boolean]> = [
  // client id, Kiro id, effort, thinking
  ["MiniMax-M2.5", "minimax-m2.5", "", false],
  ["Claude-Sonnet-4-5", "claude-sonnet-4.5", "", false],
  ["claude-sonnet-4-5-20250929", "claude-sonnet-4.5", "", false],
  ["Claude-Sonnet-4-5-20250929", "claude-sonnet-4.5", "", false],
  ["claude-haiku-4-5-20251001", "claude-haiku-4.5", "", false],
  ["CLAUDE-OPUS-5.5-HIGH", "claude-opus-5.5", "high", false],
  ["claude-opus-5-Max", "claude-opus-5", "max", false],
  ["Claude-Opus-5.5-Thinking", "claude-opus-5.5", "", true],
  ["claude-sonnet-5.5", "claude-sonnet-5.5", "", false],
  ["GPT-5.6-Luna", "gpt-5.6-luna", "", false],
  ["qwen3-coder-next", "qwen3-coder-next", "", false],
  ["deepseek-3.2", "deepseek-3.2", "", false],
  // Not a Claude id: eight digits at the end may be part of its name.
  ["Some-Model-20250101", "some-model-20250101", "", false],
];
for (const [client, kiroId, effort, thinking] of cases) {
  const got = resolveKiroModelAlias(client);
  check(
    `${client} -> ${kiroId}${effort ? ` (${effort})` : ""}${thinking ? " (thinking)" : ""}`,
    got.upstream === kiroId && got.effort === effort && got.thinking === thinking,
    JSON.stringify(got)
  );
}

for (const [client, expectInMessage] of [
  ["Auto-Kiro", "Auto-Kiro"],
  ["claude-sonnet-4.5-AGENTIC", "claude-sonnet-4.5-AGENTIC"],
  ["MiniMax-M2.5-Thinking", "MiniMax-M2.5-Thinking"],
] as const) {
  let error: Error | null = null;
  try {
    resolveKiroModelAlias(client);
  } catch (e) {
    error = e as Error;
  }
  check(
    `${client} is refused with the client's own id`,
    !!error && error.name === "KiroModelError" && error.message.includes(`'${expectInMessage}'`),
    error?.message ?? "no error"
  );
}

check("an empty id stays empty", resolveKiroModelAlias("").upstream === "");
check("a missing id stays empty", resolveKiroModelAlias(undefined).upstream === "");

// The id on the wire, both client formats.
function kiroModelId(source: "openai" | "claude", model: string): string {
  const body: Json =
    source === "openai"
      ? { model, messages: [{ role: "user", content: "hi" }] }
      : { model, max_tokens: 256, messages: [{ role: "user", content: "hi" }] };
  const payload = translateRequest(source, "kiro", model, body, true, CREDS, "kiro");
  return payload.conversationState.currentMessage.userInputMessage.modelId;
}
check(
  "OpenAI client: MiniMax-M2.5 goes as minimax-m2.5",
  kiroModelId("openai", "MiniMax-M2.5") === "minimax-m2.5"
);
check(
  "Claude client: a dated snapshot goes as the base id",
  kiroModelId("claude", "claude-sonnet-4-5-20250929") === "claude-sonnet-4.5"
);
check(
  "Claude client: a mixed-case id goes in lowercase",
  kiroModelId("claude", "Claude-Sonnet-4-5") === "claude-sonnet-4.5"
);

write(failed === 0 ? "PASS  all kiro model id checks" : `FAIL  ${failed} kiro model id checks`);
process.exit(failed === 0 ? 0 : 1);
