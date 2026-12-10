// Kiro: an API-key account chats on the regional Amazon Q host (us-east-1 included), on both
// request paths (an OpenAI request and a Claude request translated straight to Kiro), while
// sign-in accounts keep their hosts; and the Kiro registry declares the reasoning efforts that
// Kiro's live schema takes for each model. Fake tokens, offline (fetch is replaced).
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-handoff-executors-services-kiro.mts
const write = (line: string) => process.stdout.write(`${line}\n`);
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};

const { initTranslators, translateRequest } = await import("../../open-sse/translator/index.ts");
const { KiroExecutor } = await import("../../open-sse/executors/kiro.ts");
const { getRegistryModelThinkingEfforts } =
  await import("../../open-sse/config/providerRegistry.ts");
const { kiroProvider } = await import("../../open-sse/config/providers/registry/kiro/index.ts");
const { kiroEffortForModel, supportsKiroAdaptiveThinking } =
  await import("../../open-sse/translator/request/openai-to-kiro/adaptiveThinking.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

await (initTranslators as (() => unknown) | undefined)?.();

const realFetch = globalThis.fetch;
const urls: string[] = [];
globalThis.fetch = (async (input: unknown) => {
  urls.push(typeof input === "string" ? input : String((input as { url?: string })?.url || input));
  return new Response("", { status: 200 });
}) as typeof fetch;

type Psd = Record<string, unknown>;
const creds = (psd: Psd, i: number) => ({
  connectionId: `conn-host-${i}`,
  accessToken: `not-a-real-token-${i}`,
  apiKey: psd.authMethod === "api_key" ? `ksk_fake-key-for-checks-${i}` : undefined,
  providerSpecificData: psd,
});

const MODEL = "claude-sonnet-5";
const openaiBody = () => ({
  model: MODEL,
  max_tokens: 64,
  messages: [{ role: "user", content: "hi" }],
});
const claudeBody = () => ({
  model: MODEL,
  max_tokens: 64,
  messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
});

async function chatUrl(path: "openai" | "claude", psd: Psd, i: number): Promise<string> {
  const c = creds(psd, i);
  const body =
    path === "openai"
      ? translateRequest("openai", "kiro", MODEL, openaiBody(), true, c, "kiro")
      : translateRequest("claude", "kiro", MODEL, claudeBody(), true, c, "kiro");
  urls.length = 0;
  await new KiroExecutor().execute({ model: MODEL, body, stream: true, credentials: c } as never);
  return urls.find((u) => u.includes("generateAssistantResponse")) || "(no request)";
}

const EU_ARN = "arn:aws:codewhisperer:eu-central-1:000000000000:profile/FAKE";
const CASES: Array<[string, Psd, string]> = [
  [
    "API key in us-east-1 goes to q.us-east-1",
    { authMethod: "api_key", region: "us-east-1" },
    "https://q.us-east-1.amazonaws.com/generateAssistantResponse",
  ],
  [
    "API key in eu-central-1 goes to q.eu-central-1",
    { authMethod: "api_key", region: "eu-central-1" },
    "https://q.eu-central-1.amazonaws.com/generateAssistantResponse",
  ],
  [
    "API key without a region goes to q.us-east-1",
    { authMethod: "api_key" },
    "https://q.us-east-1.amazonaws.com/generateAssistantResponse",
  ],
  [
    "API key with a region outside the Q regions goes to q.us-east-1",
    { authMethod: "api_key", region: "ap-south-1" },
    "https://q.us-east-1.amazonaws.com/generateAssistantResponse",
  ],
  [
    "API key: the profile's region wins over the stored one",
    { authMethod: "api_key", region: "us-east-1", profileArn: EU_ARN },
    "https://q.eu-central-1.amazonaws.com/generateAssistantResponse",
  ],
  [
    "Builder ID sign-in keeps the CodeWhisperer host in us-east-1",
    { authMethod: "builder-id", region: "us-east-1" },
    "https://codewhisperer.us-east-1.amazonaws.com/generateAssistantResponse",
  ],
  [
    "social sign-in keeps the CodeWhisperer host in us-east-1",
    { authMethod: "social", provider: "Google" },
    "https://codewhisperer.us-east-1.amazonaws.com/generateAssistantResponse",
  ],
  [
    "IAM Identity Center in eu-central-1 keeps q.eu-central-1",
    { authMethod: "idc", region: "eu-central-1", profileArn: EU_ARN },
    "https://q.eu-central-1.amazonaws.com/generateAssistantResponse",
  ],
];

try {
  let i = 0;
  for (const path of ["openai", "claude"] as const) {
    for (const [name, psd, want] of CASES) {
      const got = await chatUrl(path, psd, i++);
      check(`${path} path: ${name}`, got === want, got);
    }
  }

  // The loopback test host still wins for API keys; a remote one is ignored.
  process.env.TROUTEAI_KIRO_RUNTIME_URL = "http://127.0.0.1:65530/x";
  const local = await chatUrl("openai", { authMethod: "api_key", region: "us-east-1" }, i++);
  check(
    "API key: the loopback test host is used",
    local === "http://127.0.0.1:65530/generateAssistantResponse",
    local
  );
  process.env.TROUTEAI_KIRO_RUNTIME_URL = "https://evil.example.com";
  const remote = await chatUrl("claude", { authMethod: "api_key", region: "us-east-1" }, i++);
  check(
    "API key: a remote test host is ignored",
    remote === "https://q.us-east-1.amazonaws.com/generateAssistantResponse",
    remote
  );
  delete process.env.TROUTEAI_KIRO_RUNTIME_URL;
} finally {
  globalThis.fetch = realFetch;
}

// Registry efforts follow Kiro's live schema table, model by model.
const FIVE = ["low", "medium", "high", "xhigh", "max"];
check(
  "registry: Claude Sonnet 5 on Kiro declares the five efforts",
  JSON.stringify(getRegistryModelThinkingEfforts("kiro", MODEL)) === JSON.stringify(FIVE)
);
check(
  "registry: the provider alias finds the same list",
  JSON.stringify(getRegistryModelThinkingEfforts("kr", MODEL)) === JSON.stringify(FIVE)
);
for (const id of ["claude-sonnet-4.5", "claude-haiku-4.5"]) {
  check(
    `registry: ${id} declares no efforts (thinking budget only)`,
    getRegistryModelThinkingEfforts("kiro", id) === undefined
  );
}
check(
  "registry: an unknown model or provider declares none",
  getRegistryModelThinkingEfforts("kiro", "no-such-model") === undefined &&
    getRegistryModelThinkingEfforts("no-such-provider", MODEL) === undefined
);
for (const model of kiroProvider.models) {
  const declared = model.supportedThinkingEfforts;
  const takes = FIVE.filter((effort) => kiroEffortForModel(model.id, effort) === effort);
  const matches = declared
    ? JSON.stringify([...declared]) === JSON.stringify(takes) &&
      supportsKiroAdaptiveThinking(model.id) &&
      model.supportsReasoning === true
    : !supportsKiroAdaptiveThinking(model.id) || !model.id.startsWith("claude-");
  check(
    `registry: ${model.id} declares what the live schema takes`,
    matches,
    `${JSON.stringify(declared)} vs ${JSON.stringify(takes)}`
  );
}

write(failed === 0 ? "PASS  check-handoff-executors-services-kiro" : `FAIL  ${failed} case(s)`);
process.exit(failed === 0 ? 0 : 1);
