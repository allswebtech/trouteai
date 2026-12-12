// Gladia transcription: the poll address comes from Gladia's answer (result_url) and the key
// header goes with every poll. Only an address on Gladia's own origin is polled, so an answer
// cannot send the key, or the gateway's requests, to a loopback, private or other host.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-gladia-result-url.mts
process.on("warning", () => {});

const { handleAudioTranscription } = await import("../../open-sse/handlers/audioTranscription.ts");
const { getTranscriptionProvider } = await import("../../open-sse/config/audioRegistry.ts");
const { setSafeOutboundPinnedFetchTestOverride } =
  await import("../../src/shared/network/safeOutboundFetch.ts");
const dns = (await import("node:dns")).default;
// The poll looks the host up and pins its connection to the checked address. Offline: every name
// answers with a public documentation address, so only the handler's origin rule can refuse a
// result_url on another host (a private answer would let the address block refuse it instead).
const realLookup = dns.promises.lookup;
dns.promises.lookup = (async () => [
  { address: "93.184.215.14", family: 4 },
]) as unknown as typeof dns.promises.lookup;

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const KEY = "gladia-" + "check-key";
const realFetch = globalThis.fetch;

function install(resultUrl: string) {
  const polled: Array<{ url: string; key: string | null }> = [];
  const stub = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const json = (value: unknown) =>
      new Response(JSON.stringify(value), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    if (url === "https://api.gladia.io/v2/upload") {
      return json({ audio_url: "https://api.gladia.io/file/abc" });
    }
    if (url === "https://api.gladia.io/v2/pre-recorded" && init?.method === "POST") {
      return json({ id: "job-1", result_url: resultUrl });
    }
    const headers = new Headers(init?.headers);
    polled.push({ url, key: headers.get("x-gladia-key") });
    return json({ status: "done", result: { transcription: { full_transcript: "hello there" } } });
  }) as typeof fetch;
  // The pinned poll opens its own connection, past globalThis.fetch: it gets the same fake.
  globalThis.fetch = stub;
  setSafeOutboundPinnedFetchTestOverride(() => stub);
  return polled;
}

const transcribe = () => {
  const form = new FormData();
  form.set("model", "gladia/solaria-1");
  form.set("file", new File([new Uint8Array([1, 2, 3, 4])], "clip.wav", { type: "audio/wav" }));
  return handleAudioTranscription({
    formData: form,
    credentials: { apiKey: KEY },
    resolvedProvider: getTranscriptionProvider("gladia"),
    resolvedModel: "solaria-1",
  });
};

try {
  for (const url of [
    "http://127.0.0.1:20160/steal",
    "http://169.254.169.254/latest/meta-data/",
    "https://collector.example/gladia/job-1",
  ]) {
    const polled = install(url);
    const res = await transcribe();
    check(
      `result_url ${url} is not polled with the key`,
      polled.length === 0 && res.status >= 400,
      `polled=${polled.length} key-sent=${polled.some((p) => p.key === KEY)} status=${res.status}`
    );
  }

  {
    const polled = install("https://api.gladia.io/v2/pre-recorded/job-1");
    const res = await transcribe();
    const body = (await res.json()) as { text?: string };
    check(
      "a result_url on Gladia's origin is polled and the text arrives",
      polled.length === 1 &&
        polled[0].key === KEY &&
        res.status === 200 &&
        body.text === "hello there",
      `polled=${polled.length} status=${res.status} text=${body.text}`
    );
  }
} finally {
  globalThis.fetch = realFetch;
  setSafeOutboundPinnedFetchTestOverride(undefined);
  dns.promises.lookup = realLookup;
}

console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
