// Speech to text: when the provider cannot be reached, the handler answers with its own JSON
// error ("Transcription request failed"), as the default OpenAI-shaped path already did, instead
// of rejecting, which left the route without an answer body. A provider that answers still works.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-transcription-network-error.mts
process.on("warning", () => {});

const { handleAudioTranscription } = await import("../../open-sse/handlers/audioTranscription.ts");
const { getTranscriptionProvider } = await import("../../open-sse/config/audioRegistry.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const realFetch = globalThis.fetch;
let down = true;
globalThis.fetch = (async () => {
  if (down) throw new TypeError("fetch failed");
  return new Response(JSON.stringify({ text: "hello" }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}) as typeof fetch;

const form = (model: string) => {
  const fd = new FormData();
  fd.set("model", model);
  fd.set("file", new Blob([new Uint8Array([1, 2, 3, 4])], { type: "audio/wav" }), "a.wav");
  return fd;
};

const transcribe = (provider: string, model: string) =>
  handleAudioTranscription({
    formData: form(`${provider}/${model}`),
    credentials: { apiKey: "stt-check-key" },
    resolvedProvider: getTranscriptionProvider(provider),
    resolvedModel: model,
  });

// [provider, model, answers in one request with the fake answer]
const cases: Array<[string, string, boolean]> = [
  ["openai", "whisper-1", true],
  ["deepgram", "nova-3", true],
  ["nvidia", "nvidia/parakeet-ctc-1.1b-asr", true],
  ["huggingface", "openai/whisper-large-v3-turbo", true],
  ["assemblyai", "universal-3-pro", false],
  ["gladia", "solaria-1", false],
  ["rev-ai", "machine", false],
  ["speechmatics", "enhanced", false],
];

try {
  for (const [provider, model, oneShot] of cases) {
    down = true;
    let status = 0;
    let message = "";
    let threw = "";
    try {
      const res = await transcribe(provider, model);
      status = res.status;
      message = ((await res.json()) as { error?: { message?: string } }).error?.message || "";
    } catch (err) {
      threw = err instanceof Error ? err.message : String(err);
    }
    check(
      `${provider}: an unreachable provider is a JSON 500, not a rejection`,
      !threw && status === 500 && message.startsWith("Transcription request failed"),
      threw ? `threw=${threw}` : `status=${status} message=${message}`
    );

    if (oneShot) {
      down = false;
      const res = await transcribe(provider, model);
      const text = ((await res.json()) as { text?: string }).text;
      check(
        `${provider}: a reachable provider still answers`,
        res.status === 200 && typeof text === "string",
        `status=${res.status} text=${text}`
      );
    }
  }
} finally {
  globalThis.fetch = realFetch;
}

console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
