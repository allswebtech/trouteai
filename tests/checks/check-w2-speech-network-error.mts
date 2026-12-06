// Text to speech: when the provider cannot be reached, the handler answers with its own JSON
// error ("Speech request failed") instead of rejecting, which left the route without an answer
// body. A provider that answers still works as before.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-speech-network-error.mts
process.on("warning", () => {});

const { handleAudioSpeech } = await import("../../open-sse/handlers/audioSpeech.ts");
const { getSpeechProvider } = await import("../../open-sse/config/audioRegistry.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const realFetch = globalThis.fetch;
let down = true;
globalThis.fetch = (async () => {
  if (down) throw new TypeError("fetch failed");
  return new Response(new Uint8Array([1, 2, 3]), {
    status: 200,
    headers: { "content-type": "audio/mpeg" },
  });
}) as typeof fetch;

const cases: Array<[string, string]> = [
  ["elevenlabs", "eleven_multilingual_v2"],
  ["deepgram", "aura-asteria-en"],
  ["cartesia", "sonic-2"],
  ["huggingface", "canopylabs/orpheus-3b-0.1-ft"],
  ["openai", "tts-1"],
];

try {
  for (const [provider, model] of cases) {
    down = true;
    let status = 0;
    let message = "";
    let threw = "";
    try {
      const res = (await handleAudioSpeech({
        body: { model: `${provider}/${model}`, input: "hello" },
        credentials: { apiKey: "speech-check-key" },
        resolvedProvider: getSpeechProvider(provider),
        resolvedModel: model,
      })) as Response;
      status = res.status;
      message = ((await res.json()) as { error?: { message?: string } }).error?.message || "";
    } catch (err) {
      threw = err instanceof Error ? err.message : String(err);
    }
    check(
      `${provider}: an unreachable provider is a JSON 500, not a rejection`,
      !threw && status === 500 && message.startsWith("Speech request failed"),
      threw ? `threw=${threw}` : `status=${status} message=${message}`
    );

    down = false;
    const ok = (await handleAudioSpeech({
      body: { model: `${provider}/${model}`, input: "hello" },
      credentials: { apiKey: "speech-check-key" },
      resolvedProvider: getSpeechProvider(provider),
      resolvedModel: model,
    })) as Response;
    check(`${provider}: a reachable provider still answers audio`, ok.status === 200);
  }
} finally {
  globalThis.fetch = realFetch;
}

console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
