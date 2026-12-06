// A key's "Allowed accounts" on the media routes. A key limited to some accounts may use only
// those, as on the chat path and /v1/images/edits; the moderation, OCR, rerank, speech, image and
// provider embedding routes picked any account of the provider, so a key limited to account beta
// spent account alpha. A key with no account list keeps every account.
// In-process, fetch replaced, no server and no network.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-key-accounts.mts
//
// The routes load the proxy module, which puts its own fetch in place: they are imported before
// the fake fetch below replaces it.
import { POST as moderations } from "../../src/app/api/v1/moderations/route.ts";
import { POST as ocr } from "../../src/app/api/v1/ocr/route.ts";
import { POST as rerank } from "../../src/app/api/v1/rerank/route.ts";
import { POST as speech } from "../../src/app/api/v1/audio/speech/route.ts";
import { POST as transcriptions } from "../../src/app/api/v1/audio/transcriptions/route.ts";
import { POST as translations } from "../../src/app/api/v1/audio/translations/route.ts";
import { POST as images } from "../../src/app/api/v1/images/generations/route.ts";
import { POST as providerImages } from "../../src/app/api/v1/providers/[provider]/images/generations/route.ts";
import { POST as providerEmbeddings } from "../../src/app/api/v1/providers/[provider]/embeddings/route.ts";
import { POST as music } from "../../src/app/api/v1/music/generations/route.ts";
import { POST as videos } from "../../src/app/api/v1/videos/generations/route.ts";
import { POST as search } from "../../src/app/api/v1/search/route.ts";
import { POST as webFetch } from "../../src/app/api/v1/web/fetch/route.ts";
import { createApiKey, updateApiKeyPermissions } from "../../src/lib/db/apiKeys.ts";
import { createProviderConnection } from "../../src/lib/db/providers.ts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

process.env.API_KEY_SECRET ||= "made-up-" + "check-secret-0000000000000000";
delete process.env.JWT_SECRET;

// The account an upstream call was made with, read from its key header.
// The Kie stand-in answers without a task id, so a music or video request ends after one call.
const UPSTREAMS = [
  "https://api.openai.com/",
  "https://api.mistral.ai/",
  "https://api.cohere.com/",
  "https://api.kie.ai/",
  "https://google.serper.dev/",
  "https://api.firecrawl.dev/",
];
const used: string[] = [];
globalThis.fetch = (async (input: unknown, init: { headers?: any } = {}) => {
  const url = String(input instanceof Request ? input.url : input);
  const headers = new Headers(init.headers || (input instanceof Request ? input.headers : {}));
  const auth = headers.get("authorization") || headers.get("x-api-key") || "";
  if (UPSTREAMS.some((base) => url.startsWith(base))) {
    used.push(/alpha/.test(auth) ? "alpha" : /beta/.test(auth) ? "beta" : `other:${auth.length}`);
    return Response.json({
      id: "made-up-1",
      results: [],
      data: [{ embedding: [0.1], index: 0, b64_json: "aGk=" }],
      pages: [],
      usage: {},
    });
  }
  return new Response("{}", { status: 404 });
}) as never;

const allowed: string[] = [];
for (const provider of ["openai", "mistral", "cohere", "kie", "serper-search", "firecrawl"]) {
  for (const [i, name] of ["alpha", "beta"].entries()) {
    const conn = (await createProviderConnection({
      provider,
      authType: "apikey",
      name: `${provider}-${name}`,
      apiKey: "sk-" + `made-up-${name}-0000`,
      isActive: true,
      priority: i + 1,
    })) as { id: string };
    if (name === "beta") allowed.push(conn.id);
  }
}

const limited = (await createApiKey("w2-accounts", "made-up-machine-0001")) as {
  id: string;
  key: string;
};
await updateApiKeyPermissions(limited.id, { allowedConnections: allowed });
const open = (await createApiKey("w2-open", "made-up-machine-0002")) as { id: string; key: string };

function post(path: string, body: unknown, apiKey: string): Request {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function postForm(path: string, model: string, apiKey: string): Request {
  const form = new FormData();
  form.set("model", model);
  form.set("file", new Blob([new Uint8Array([0, 1, 2, 3])], { type: "audio/wav" }), "a.wav");
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}` },
    body: form,
  });
}

type Case = { name: string; call: (apiKey: string) => Promise<unknown> };
const providerParams = (provider: string) => ({ params: Promise.resolve({ provider }) });
// Search answers from its cache for a query it has seen: every call asks a new one.
let queryCount = 0;
const cases: Case[] = [
  {
    name: "/v1/search",
    call: (k) =>
      search(
        post(
          "/v1/search",
          { query: `made-up query ${++queryCount}`, provider: "serper-search" },
          k
        ),
        {}
      ),
  },
  {
    name: "/v1/web/fetch",
    call: (k) =>
      webFetch(post("/v1/web/fetch", { url: "https://example.com/", provider: "firecrawl" }, k)),
  },
  {
    name: "/v1/music/generations",
    call: (k) =>
      music(post("/v1/music/generations", { model: "kie/suno-v4.0", prompt: "a song" }, k), {}),
  },
  {
    name: "/v1/videos/generations",
    call: (k) =>
      videos(
        post("/v1/videos/generations", { model: "kie/veo/veo-3-1-fast", prompt: "a cat" }, k),
        {}
      ),
  },
  {
    name: "/v1/moderations",
    call: (k) =>
      moderations(
        post("/v1/moderations", { model: "openai/omni-moderation-latest", input: "hi" }, k),
        {}
      ),
  },
  {
    name: "/v1/ocr",
    call: (k) =>
      ocr(
        post(
          "/v1/ocr",
          {
            model: "mistral/mistral-ocr-latest",
            document: { type: "document_url", document_url: "https://example.com/a.pdf" },
          },
          k
        ),
        {}
      ),
  },
  {
    name: "/v1/rerank",
    call: (k) =>
      rerank(
        post("/v1/rerank", { model: "cohere/rerank-v3.5", query: "q", documents: ["a"] }, k),
        {}
      ),
  },
  {
    name: "/v1/audio/speech",
    call: (k) => speech(post("/v1/audio/speech", { model: "openai/tts-1", input: "hi" }, k), {}),
  },
  {
    name: "/v1/audio/transcriptions",
    call: (k) => transcriptions(postForm("/v1/audio/transcriptions", "openai/whisper-1", k)),
  },
  {
    name: "/v1/audio/translations",
    call: (k) => translations(postForm("/v1/audio/translations", "openai/whisper-1", k)),
  },
  {
    name: "/v1/images/generations",
    call: (k) =>
      images(
        post("/v1/images/generations", { model: "openai/gpt-image-2", prompt: "a cat" }, k),
        {}
      ),
  },
  {
    name: "/v1/providers/openai/images/generations",
    call: (k) =>
      providerImages(
        post(
          "/v1/providers/openai/images/generations",
          { model: "openai/gpt-image-2", prompt: "a cat" },
          k
        ),
        providerParams("openai")
      ),
  },
  {
    name: "/v1/providers/openai/embeddings",
    call: (k) =>
      providerEmbeddings(
        post(
          "/v1/providers/openai/embeddings",
          { model: "openai/text-embedding-3-small", input: "hi" },
          k
        ),
        providerParams("openai")
      ),
  },
];

for (const c of cases) {
  used.length = 0;
  try {
    await c.call(limited.key);
  } catch (err) {
    used.push(`threw:${err instanceof Error ? err.name : "error"}`);
  }
  check(
    `${c.name}: a key limited to account beta uses only beta`,
    used.length > 0 && used.every((a) => a === "beta"),
    used.join(",") || "no upstream call"
  );
  used.length = 0;
  try {
    await c.call(open.key);
  } catch (err) {
    used.push(`threw:${err instanceof Error ? err.name : "error"}`);
  }
  check(
    `${c.name}: a key with no account list still reaches the provider`,
    used.length > 0 && used.every((a) => a === "alpha" || a === "beta"),
    used.join(",") || "no upstream call"
  );
}

process.exit(failed > 0 ? 1 : 0);
