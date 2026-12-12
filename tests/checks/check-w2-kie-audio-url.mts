// Kie text to speech: the audio URL named in Kie's answer is downloaded through the outbound
// guard, so an answer cannot make the gateway read a loopback, private or cloud-metadata address
// and hand its body to the client. A public URL still arrives as audio; a failed download is an
// error, not a 200 answer.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-kie-audio-url.mts
process.on("warning", () => {});
delete process.env.TROUTEAI_ALLOW_PRIVATE_PROVIDER_URLS;

const { handleAudioSpeech } = await import("../../open-sse/handlers/audioSpeech.ts");
const { setPinnedFetchTestOverride } = await import("../../open-sse/utils/remoteMediaFetch.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const AUDIO = new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 1, 2, 3]);
const realFetch = globalThis.fetch;

type Plan = { create: unknown; record?: unknown; download?: () => Response };

function install(plan: Plan) {
  const downloads: string[] = [];
  const stub = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    const json = (value: unknown) =>
      new Response(JSON.stringify(value), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    if (url.includes("/api/v1/jobs/createTask")) return json(plan.create);
    if (url.includes("/api/v1/jobs/recordInfo")) return json(plan.record);
    downloads.push(url);
    return plan.download
      ? plan.download()
      : new Response(AUDIO, { status: 200, headers: { "content-type": "audio/mpeg" } });
  }) as typeof fetch;
  // The audio download is pinned to the checked address and opens its own connection, past
  // globalThis.fetch: it gets the same fake.
  globalThis.fetch = stub;
  setPinnedFetchTestOverride(stub);
  return downloads;
}

const speak = () =>
  handleAudioSpeech({
    body: { model: "kie/elevenlabs/text-to-speech-multilingual-v2", input: "hello", voice: "nova" },
    credentials: { apiKey: "kie-check-token" },
  }) as Promise<Response>;

const direct = (url: string) => ({ code: 200, data: { response: { audio_url: url } } });
const polled = (url: string): Plan => ({
  create: { code: 200, data: { taskId: "task-1" } },
  record: {
    code: 200,
    data: { state: "success", resultJson: JSON.stringify({ resultUrls: [url] }) },
  },
});

const blocked = [
  "http://127.0.0.1:20160/private.mp3",
  "http://169.254.169.254/latest/meta-data/",
  "http://10.0.0.5/internal.mp3",
  "http://[::1]:20161/x.mp3",
];

try {
  for (const url of blocked) {
    for (const [way, plan] of [
      ["direct", { create: direct(url) }],
      ["polled", polled(url)],
    ] as Array<[string, Plan]>) {
      const downloads = install(plan);
      let status = 0;
      let threw = "";
      try {
        status = (await speak()).status;
      } catch (err) {
        threw = err instanceof Error ? err.message : String(err);
      }
      check(
        `${way} answer naming ${url} is not downloaded`,
        downloads.length === 0 && !threw && status >= 400,
        `requested=${downloads.length > 0} status=${status}${threw ? ` threw=${threw}` : ""}`
      );
    }
  }

  // A public URL still arrives as the same audio
  for (const [way, plan] of [
    ["direct", { create: direct("https://93.184.215.14/voice/a.mp3") }],
    ["polled", polled("https://93.184.215.14/voice/b.mp3")],
  ] as Array<[string, Plan]>) {
    const downloads = install(plan);
    const res = await speak();
    const bytes = new Uint8Array(await res.arrayBuffer());
    check(
      `${way} public audio URL: 200, audio type and the same bytes`,
      downloads.length === 1 &&
        res.status === 200 &&
        res.headers.get("content-type") === "audio/mpeg" &&
        bytes.length === AUDIO.length &&
        bytes.every((b, i) => b === AUDIO[i]),
      `status=${res.status} type=${res.headers.get("content-type")} bytes=${bytes.length}`
    );
  }

  // A download without a content type is still answered as audio/mpeg
  {
    install({
      create: direct("https://93.184.215.14/voice/untyped.mp3"),
      download: () => new Response(AUDIO, { status: 200 }),
    });
    const res = await speak();
    check(
      "a download without a content type is answered as audio/mpeg",
      res.status === 200 && res.headers.get("content-type") === "audio/mpeg",
      `status=${res.status} type=${res.headers.get("content-type")}`
    );
  }

  // A download that fails is an error for the client, not audio
  {
    install({
      create: direct("https://93.184.215.14/voice/gone.mp3"),
      download: () =>
        new Response("<Error>NoSuchKey</Error>", {
          status: 404,
          headers: { "content-type": "application/xml" },
        }),
    });
    const res = await speak();
    check("a 404 download is not answered as 200 audio", res.status >= 400, `status=${res.status}`);
  }
} finally {
  globalThis.fetch = realFetch;
  setPinnedFetchTestOverride(undefined);
}

console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
