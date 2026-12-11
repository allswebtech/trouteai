// Codex image generation: the request's n sets how many upstream calls run in parallel on the
// owner's ChatGPT account (one image per call). n stays inside the OpenAI image API's own limit
// of 10: a larger n is refused before any upstream call, and n up to 10 works as before.
// In-process with a fake upstream; no server, no network. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-codex-image-n.mts
process.on("warning", () => {});
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
const write = (line: string) => process.stdout.write(line + "\n");
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

let calls = 0;
const sse =
  "data: " +
  JSON.stringify({
    type: "response.output_item.done",
    item: { type: "image_generation_call", result: "aGVsbG8=", revised_prompt: null },
  }) +
  "\n\ndata: [DONE]\n\n";
const fakeFetch = (async () => {
  calls++;
  return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
}) as typeof fetch;

// The import chain patches globalThis.fetch (open-sse/utils/proxyFetch.ts), so the fake goes in
// after it; the check stops before any request when the fake is not the fetch in use.
const { handleImageGeneration } = await import("../../open-sse/handlers/imageGeneration.ts");
// The first Codex call also looks up the newest Codex CLI version once (cached for hours); a
// cache filled before the run keeps that lookup out of the image call count. The advertised
// version stays the built-in one (an older seed never replaces it).
const { seedCodexClientVersionCache } = await import("../../open-sse/config/codexClient.ts");
seedCodexClientVersionCache("0.0.1");
globalThis.fetch = fakeFetch;
if (globalThis.fetch !== fakeFetch) {
  write("FAIL  the fake upstream is not in place; no request sent");
  process.exit(1);
}

const run = (n: unknown) =>
  handleImageGeneration({
    body: { model: "codex/gpt-5.6-sol", prompt: "a cat on a roof", n, response_format: "b64_json" },
    credentials: { accessToken: "codex-" + "check-token" },
    log: null,
  }) as Promise<{ success: boolean; status?: number; data?: { data: unknown[] } }>;

// 1. A huge n: refused, no upstream call at all.
calls = 0;
{
  const r = await run(500);
  check("n=500 is refused with 400", !r.success && r.status === 400, `status ${r.status}`);
  check("n=500 sends no upstream call", calls === 0, `${calls} calls`);
}

// 2. Just over the limit.
calls = 0;
{
  const r = await run(11);
  check("n=11 is refused with 400", !r.success && r.status === 400, `status ${r.status}`);
  check("n=11 sends no upstream call", calls === 0, `${calls} calls`);
}

// 3. The limit itself and a normal n still work as before: one call and one image per n.
for (const n of [1, 3, 10]) {
  calls = 0;
  const r = await run(n);
  check(
    `n=${n} gives ${n} images from ${n} calls`,
    r.success && r.data?.data.length === n && calls === n,
    `success ${r.success}, images ${r.data?.data.length}, calls ${calls}`
  );
}

// 4. No n, or one that is not a positive whole number, is one image as before.
for (const n of [undefined, 0, -4, 2.5, "7"]) {
  calls = 0;
  const r = await run(n);
  check(
    `n=${JSON.stringify(n)} gives one image`,
    r.success && r.data?.data.length === 1 && calls === 1,
    `success ${r.success}, calls ${calls}`
  );
}

if (failed) process.exitCode = 1;
