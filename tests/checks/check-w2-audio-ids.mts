// Check that every audio model the model list shows comes back as the same provider and a
// model id that provider lists, so the id the upstream gets is the one in the registry (a
// NVIDIA id such as `nvidia/parakeet-ctc-1.1b-asr` keeps its `nvidia/` part). Run from the
// repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-audio-ids.mts
import {
  AUDIO_SPEECH_PROVIDERS,
  AUDIO_TRANSCRIPTION_PROVIDERS,
  AUDIO_TRANSLATION_PROVIDERS,
  buildDynamicAudioProvider,
  getAllAudioModels,
  parseSpeechModel,
  parseTranscriptionModel,
  parseTranslationModel,
} from "../../open-sse/config/audioRegistry.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

const wrong: string[] = [];
for (const listed of getAllAudioModels()) {
  const registry =
    listed.subtype === "speech" ? AUDIO_SPEECH_PROVIDERS : AUDIO_TRANSCRIPTION_PROVIDERS;
  const parse = listed.subtype === "speech" ? parseSpeechModel : parseTranscriptionModel;
  const { provider, model } = parse(listed.id);
  const known = registry[listed.provider]?.models.some((m) => m.id === model);
  if (provider !== listed.provider || !known) wrong.push(`${listed.id} -> ${provider}/${model}`);
}
check(
  "every listed audio model parses back to a model its provider lists",
  wrong.length === 0,
  wrong.join(", ")
);

const asr = parseTranscriptionModel("nvidia/parakeet-ctc-1.1b-asr");
check(
  "nvidia/parakeet-ctc-1.1b-asr reaches NVIDIA as nvidia/parakeet-ctc-1.1b-asr",
  asr.provider === "nvidia" && asr.model === "nvidia/parakeet-ctc-1.1b-asr",
  `${asr.provider} ${asr.model}`
);
const tts = parseSpeechModel("nvidia/fastpitch");
check(
  "nvidia/fastpitch reaches NVIDIA as nvidia/fastpitch",
  tts.provider === "nvidia" && tts.model === "nvidia/fastpitch",
  `${tts.provider} ${tts.model}`
);

// What worked before stays the same.
const same: Array<[ReturnType<typeof parseTranscriptionModel>, string, string]> = [
  [parseTranscriptionModel("nvidia/openai/whisper-large-v3"), "nvidia", "openai/whisper-large-v3"],
  [parseTranscriptionModel("openai/whisper-1"), "openai", "whisper-1"],
  [parseTranscriptionModel("groq/whisper-large-v3"), "groq", "whisper-large-v3"],
  [
    parseTranscriptionModel("together/openai/whisper-large-v3"),
    "together",
    "openai/whisper-large-v3",
  ],
  [parseTranscriptionModel("whisper-1"), "openai", "whisper-1"],
  [parseTranscriptionModel("openai/some-new-model"), "openai", "some-new-model"],
  [parseTranscriptionModel("nvidia/some-new-model"), "nvidia", "some-new-model"],
  [parseSpeechModel("openai/tts-1"), "openai", "tts-1"],
  [parseSpeechModel("elevenlabs/eleven_turbo_v2_5"), "elevenlabs", "eleven_turbo_v2_5"],
  [parseTranslationModel("groq/whisper-large-v3"), "groq", "whisper-large-v3"],
];
for (const [got, provider, model] of same) {
  check(
    `${provider}/${model} parses as before`,
    got.provider === provider && got.model === model,
    `${got.provider} ${got.model}`
  );
}
const local = buildDynamicAudioProvider(
  { prefix: "shop", name: "Shop", baseUrl: "http://localhost:9999/v1" },
  "/audio/transcriptions"
);
const dyn = parseTranscriptionModel("shop/alpha-asr", [local]);
check("a local provider node still parses", dyn.provider === "shop" && dyn.model === "alpha-asr");
check(
  "translation providers keep their bare ids",
  Object.values(AUDIO_TRANSLATION_PROVIDERS).every((p) =>
    p.models.every((m) => !m.id.includes("/"))
  )
);

process.exit(failed ? 1 : 0);
