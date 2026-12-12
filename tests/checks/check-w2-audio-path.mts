// Audio providers that put the client's voice or model into the URL path (ElevenLabs voice,
// HuggingFace text to speech and speech to text model) refuse a value that climbs out of the
// provider's path. The URL parser reads %2e as a dot and drops tabs and newlines, so those
// spellings of ".." are refused too. Plain voice ids and model ids with one slash still work.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-audio-path.mts
process.on("warning", () => {});

const { handleAudioSpeech } = await import("../../open-sse/handlers/audioSpeech.ts");
const { handleAudioTranscription } = await import("../../open-sse/handlers/audioTranscription.ts");
const { getSpeechProvider, getTranscriptionProvider } =
  await import("../../open-sse/config/audioRegistry.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const realFetch = globalThis.fetch;
let sent: string[] = [];
globalThis.fetch = (async (input: string | URL | Request) => {
  sent.push(String(input instanceof Request ? input.url : input));
  return new Response(JSON.stringify({ text: "ok" }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}) as typeof fetch;

// Where a request would really go: fetch parses the string the same way. The model path is
// checked under the provider's own base address, wherever HuggingFace serves it from.
const pathOf = (url: string) => new URL(url).pathname;

const eleven = getSpeechProvider("elevenlabs");
const hfTts = getSpeechProvider("huggingface");
const hfAsr = getTranscriptionProvider("huggingface");

const speakVoice = (voice: string) =>
  handleAudioSpeech({
    body: { model: "elevenlabs/eleven_multilingual_v2", input: "hello", voice },
    credentials: { apiKey: "eleven-check-key" },
    resolvedProvider: eleven,
    resolvedModel: "eleven_multilingual_v2",
  }) as Promise<Response>;
const speakHf = (model: string) =>
  handleAudioSpeech({
    body: { model: `huggingface/${model}`, input: "hello" },
    credentials: { apiKey: "hf-check-key" },
    resolvedProvider: hfTts,
    resolvedModel: model,
  }) as Promise<Response>;
const hearHf = (model: string) => {
  const form = new FormData();
  form.set("model", `huggingface/${model}`);
  form.set("file", new File([new Uint8Array([1, 2, 3])], "a.wav", { type: "audio/wav" }));
  return handleAudioTranscription({
    formData: form,
    credentials: { apiKey: "hf-check-key" },
    resolvedProvider: hfAsr,
    resolvedModel: model,
  });
};

const climbing = [
  "%2e%2e/%2e%2e/v1/user",
  "%2E%2E/%2E%2E/v1/user",
  ".%2e/.%2e/v1/user",
  ".\t./.\t./v1/user",
  ".\n./.\n./v1/user",
];

try {
  for (const value of climbing) {
    const shown = JSON.stringify(value);
    sent = [];
    let res = await speakVoice(value);
    check(
      `ElevenLabs voice ${shown} is refused`,
      sent.length === 0 && res.status === 400,
      `status=${res.status} path=${sent.map(pathOf).join(",")}`
    );
    sent = [];
    res = await speakHf(value);
    check(
      `HuggingFace speech model ${shown} is refused`,
      sent.length === 0 && res.status === 400,
      `status=${res.status} path=${sent.map(pathOf).join(",")}`
    );
    sent = [];
    res = await hearHf(value);
    check(
      `HuggingFace transcription model ${shown} is refused`,
      sent.length === 0 && res.status === 400,
      `status=${res.status} path=${sent.map(pathOf).join(",")}`
    );
  }

  sent = [];
  let res = await speakVoice("21m00Tcm4TlvDq8ikWAM");
  check(
    "a plain ElevenLabs voice id still goes to its text-to-speech path",
    res.status === 200 &&
      sent.length === 1 &&
      pathOf(sent[0]) === "/v1/text-to-speech/21m00Tcm4TlvDq8ikWAM",
    sent.join(",")
  );
  sent = [];
  res = await speakHf("canopylabs/orpheus-3b-0.1-ft");
  check(
    "a HuggingFace speech model with one slash still works",
    res.status === 200 &&
      sent.length === 1 &&
      pathOf(sent[0]) === `${pathOf(hfTts.baseUrl)}/canopylabs/orpheus-3b-0.1-ft`,
    sent.join(",")
  );
  sent = [];
  res = await hearHf("openai/whisper-large-v3");
  check(
    "a HuggingFace transcription model with one slash still works",
    res.status === 200 &&
      sent.length === 1 &&
      pathOf(sent[0]) === `${pathOf(hfAsr.baseUrl)}/openai/whisper-large-v3`,
    sent.join(",")
  );
} finally {
  globalThis.fetch = realFetch;
}

console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
