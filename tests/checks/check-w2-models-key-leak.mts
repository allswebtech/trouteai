// GET /api/providers/[id]/models lists a provider's models. For Gemini the API key travels in the
// query of the models URL (?key=...); a Vertex AI express key goes in the x-goog-api-key header.
// When the request times out, the error names the full URL; the answer must not carry the key,
// which the dashboard otherwise shows only masked. A working model list stays as it was.
// In-process, no network: fetch is replaced and private URLs are allowed so no DNS lookup runs.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-models-key-leak.mts
const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

process.env.TROUTEAI_ALLOW_PRIVATE_PROVIDER_URLS = "true";

const { GET } = await import("../../src/app/api/providers/[id]/models/route.ts");
const { createProviderConnection } = await import("../../src/lib/db/providers.ts");

const SECRET = "made-up-" + "models-" + "key-4711";
const GEMINI_KEY = "AIza" + SECRET;
const VERTEX_KEY = "AQ." + SECRET;

let mode: "timeout" | "ok" = "timeout";
const seen: string[] = [];
const seenKeyHeaders: string[] = [];
globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
  seen.push(String(url));
  const keyHeader = new Headers(init?.headers).get("x-goog-api-key");
  if (keyHeader) seenKeyHeaders.push(keyHeader);
  if (mode === "timeout") {
    const err = new Error("This operation was aborted");
    err.name = "AbortError";
    throw err;
  }
  return new Response(
    JSON.stringify({
      models: [
        {
          name: "models/gemini-made-up",
          displayName: "Made-up Gemini",
          supportedGenerationMethods: ["generateContent"],
        },
      ],
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}) as typeof fetch;

const make = async (provider: string, apiKey: string) => {
  const row = (await createProviderConnection({
    provider,
    authType: "apikey",
    name: `${provider}-check`,
    apiKey,
    isActive: true,
  })) as { id: string };
  return row.id;
};

const ask = async (id: string, query = "") => {
  const res = await GET(new Request(`http://localhost/api/providers/${id}/models${query}`), {
    params: { id },
  });
  return { status: res.status, text: await res.text() };
};

// Without a refresh a connection answers from its local catalog (live discovery is an opt-in of
// the connection); the dashboard's refresh asks the provider.
const geminiId = await make("gemini", GEMINI_KEY);
let r = await ask(geminiId, "?refresh=true");
check(
  "a Gemini models request that times out did reach the stand-in",
  seen.some((u) => u.includes(SECRET)),
  `${seen.length} calls`
);
check("a Gemini models timeout answers 504", r.status === 504, `status ${r.status}`);
check(
  "the Gemini timeout answer does not carry the API key",
  !r.text.includes(SECRET),
  r.text.slice(0, 200)
);
check(
  "the Gemini timeout answer still says it timed out",
  /timed out/i.test(r.text),
  r.text.slice(0, 120)
);

const vertexId = await make("vertex", VERTEX_KEY);
seen.length = 0;
seenKeyHeaders.length = 0;
r = await ask(vertexId, "?refresh=true");
// An express key goes in the x-goog-api-key header, never in the URL, and a listing that times
// out falls back to the local catalog with a warning.
check(
  "a Vertex models request with an express key reached the stand-in, the key in its header only",
  seenKeyHeaders.includes(VERTEX_KEY) && !seen.some((u) => u.includes(SECRET)),
  `${seen.length} calls, ${seenKeyHeaders.length} with the key header`
);
let vertexBody: { source?: string; warning?: string } = {};
try {
  vertexBody = JSON.parse(r.text);
} catch {
  /* checked below */
}
check(
  "a Vertex models timeout answers the local catalog with a warning",
  r.status === 200 &&
    vertexBody.source === "local_catalog" &&
    /unavailable/i.test(vertexBody.warning ?? ""),
  `status ${r.status} source ${vertexBody.source} warning ${vertexBody.warning}`
);
check(
  "the Vertex timeout answer does not carry the API key",
  !r.text.includes(SECRET),
  r.text.slice(0, 200)
);

mode = "ok";
r = await ask(geminiId, "?refresh=true");
let body: { models?: Array<{ id?: string }>; source?: string } = {};
try {
  body = JSON.parse(r.text);
} catch {
  /* checked below */
}
check(
  "a working Gemini model list still answers 200 from the API",
  r.status === 200 && body.source === "api",
  `status ${r.status} source ${body.source}`
);
check(
  "the working list still names the model",
  Array.isArray(body.models) && body.models.some((m) => m.id === "gemini-made-up"),
  r.text.slice(0, 160)
);

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
