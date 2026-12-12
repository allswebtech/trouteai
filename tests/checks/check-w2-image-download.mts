// Image generation (Freepik, Haiper, Leonardo, Ideogram): the image URL named in the provider's
// answer is downloaded through the outbound guard, so an answer cannot make the gateway read a
// loopback, private or cloud-metadata address and hand its body to the client as the image, and
// a download larger than the image limit is refused. A public URL still arrives as the same image.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-image-download.mts
process.on("warning", () => {});
delete process.env.TROUTEAI_ALLOW_PRIVATE_PROVIDER_URLS;

const { handleFreepikImageGeneration } =
  await import("../../open-sse/handlers/imageGeneration/providers/freepik.ts");
const { handleHaiperImageGeneration } =
  await import("../../open-sse/handlers/imageGeneration/providers/haiper.ts");
const { handleLeonardoImageGeneration } =
  await import("../../open-sse/handlers/imageGeneration/providers/leonardo.ts");
const { handleIdeogramImageGeneration } =
  await import("../../open-sse/handlers/imageGeneration/providers/ideogram.ts");
const { setPinnedFetchTestOverride } = await import("../../open-sse/utils/remoteMediaFetch.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

// Haiper and Leonardo wait a fixed 5 s between polls; the check does not.
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = ((fn: (...a: unknown[]) => void, ms?: number, ...rest: unknown[]) =>
  realSetTimeout(fn, ms === 5000 ? 0 : ms, ...rest)) as typeof setTimeout;

const IMAGE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const realFetch = globalThis.fetch;
const API = "https://image-api.example";

type Handler = (args: Record<string, unknown>) => Promise<{
  success: boolean;
  status?: number;
  data?: { data: Array<{ b64_json?: string }> };
}>;

// Each provider: its handler, its config and the answers that name the image URL.
const providers: Array<{
  name: string;
  handler: Handler;
  body?: Record<string, unknown>;
  answer: (path: string, imageUrl: string) => unknown;
}> = [
  {
    name: "freepik",
    handler: handleFreepikImageGeneration as unknown as Handler,
    body: { poll_interval_ms: 250 },
    answer: (path, imageUrl) =>
      path === "/gen"
        ? { data: { task_id: "task-1" } }
        : { data: { status: "COMPLETED", generated: [imageUrl] } },
  },
  {
    name: "haiper",
    handler: handleHaiperImageGeneration as unknown as Handler,
    answer: (path, imageUrl) =>
      path === "/gen" ? { job_id: "job-1" } : { status: "completed", creation_url: imageUrl },
  },
  {
    name: "leonardo",
    handler: handleLeonardoImageGeneration as unknown as Handler,
    answer: (path, imageUrl) =>
      path === "/gen"
        ? { sdGenerationJob: { generationId: "gen-1" } }
        : { generations_by_pk: { status: "COMPLETE", generated_images: [{ url: imageUrl }] } },
  },
  {
    name: "ideogram",
    handler: handleIdeogramImageGeneration as unknown as Handler,
    answer: (_path, imageUrl) => ({ data: [{ url: imageUrl }] }),
  },
];

function install(
  answer: (path: string, imageUrl: string) => unknown,
  imageUrl: string,
  download?: () => Response
) {
  const downloads: string[] = [];
  const stub = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith(API)) {
      return new Response(JSON.stringify(answer(new URL(url).pathname, imageUrl)), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    downloads.push(url);
    return download
      ? download()
      : new Response(IMAGE, { status: 200, headers: { "content-type": "image/png" } });
  }) as typeof fetch;
  // A pinned download opens its own connection, past globalThis.fetch: it gets the same stub.
  globalThis.fetch = stub;
  setPinnedFetchTestOverride(stub);
  return downloads;
}

const generate = (p: (typeof providers)[number]) =>
  p.handler({
    model: "check-model",
    provider: p.name,
    providerConfig: { baseUrl: `${API}/gen`, statusUrl: `${API}/jobs` },
    body: { prompt: "a red square", ...(p.body || {}) },
    credentials: { apiKey: "image-check-key" },
    log: null,
  });

const blocked = [
  "http://127.0.0.1:20160/private.png",
  "http://169.254.169.254/latest/meta-data/",
  "http://10.0.0.5/internal.png",
  "http://[::1]:20161/x.png",
];

try {
  for (const p of providers) {
    for (const url of blocked) {
      const downloads = install(p.answer, url);
      let threw = "";
      let result: Awaited<ReturnType<Handler>> | null = null;
      try {
        result = await generate(p);
      } catch (err) {
        threw = err instanceof Error ? err.message : String(err);
      }
      check(
        `${p.name}: an answer naming ${url} is not downloaded`,
        downloads.length === 0 && !threw && result?.success === false,
        `requested=${downloads.length > 0} success=${result?.success}${threw ? ` threw=${threw}` : ""}`
      );
    }

    {
      const downloads = install(p.answer, "https://93.184.215.14/out/a.png");
      const result = await generate(p);
      const b64 = result.data?.data?.[0]?.b64_json;
      check(
        `${p.name}: a public image URL arrives as the same image`,
        downloads.length === 1 &&
          result.success === true &&
          b64 === Buffer.from(IMAGE).toString("base64"),
        `success=${result.success} downloads=${downloads.length}`
      );
    }

    {
      install(
        p.answer,
        "https://93.184.215.14/out/huge.png",
        () =>
          new Response(IMAGE, {
            status: 200,
            headers: { "content-type": "image/png", "content-length": String(64 * 1024 * 1024) },
          })
      );
      const result = await generate(p);
      check(
        `${p.name}: a download declaring 64 MB is refused`,
        result.success === false,
        `success=${result.success}`
      );
    }

    {
      install(
        p.answer,
        "https://93.184.215.14/out/gone.png",
        () =>
          new Response("<Error>NoSuchKey</Error>", {
            status: 404,
            headers: { "content-type": "application/xml" },
          })
      );
      const result = await generate(p);
      check(
        `${p.name}: a failed download is not a success`,
        result.success === false && (result.status ?? 0) >= 400,
        `success=${result.success} status=${result.status}`
      );
    }
  }
} finally {
  globalThis.fetch = realFetch;
  setPinnedFetchTestOverride(undefined);
  globalThis.setTimeout = realSetTimeout;
}

console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
