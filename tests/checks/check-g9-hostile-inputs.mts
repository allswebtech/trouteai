// Inputs from requests that reach a URL path, a file path, a timer or an object walk are refused
// or held in bounds, and what was accepted before still works:
// - an image model id with a dot segment, an encoded dot, a query or a backslash is refused before
//   any request to Cloudflare Workers AI or fal (it would reach another endpoint of the same API
//   host with the account's token); plain model ids still reach their URL unchanged;
// - a Kiro API key region outside the known list is refused before any request;
// - a backup id that is not a plain file name of the backup folder is refused;
// - a Gemini tool-output path through a prototype member writes nothing outside the response;
// - a request's Cursor image timeout stays at the upper bound;
// - an unknown translator pair gives no translator.
// In-process with a fake upstream; no server, no network. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-g9-hostile-inputs.mts
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.on("warning", () => {});
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
const write = (line: string) => process.stdout.write(line + "\n");
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { modelIdUrlPath } = await import("../../open-sse/utils/modelIdSafety.ts");
const { handleImageGeneration } = await import("../../open-sse/handlers/imageGeneration.ts");
const { KiroService } = await import("../../src/lib/oauth/services/kiro.ts");
const { resolveBackupFile } = await import("../../src/lib/db/backupPaths.ts");
const { projectGeminiToolOutputs } =
  await import("../../open-sse/services/compression/geminiToolOutputs.ts");
const { resolveCursorImageTimeoutMs } =
  await import("../../open-sse/handlers/imageGeneration/providers/cursorAgentImage.ts");
const { getRequestTranslator, getResponseTranslator } =
  await import("../../open-sse/translator/registry.ts");

// The import chain patches globalThis.fetch, so the fake goes in after it.
const urls: string[] = [];
const fakeFetch = (async (input: string | URL | Request) => {
  urls.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  return new Response(JSON.stringify({ error: "fake upstream" }), {
    status: 500,
    headers: { "content-type": "application/json" },
  });
}) as typeof fetch;
globalThis.fetch = fakeFetch;
if (globalThis.fetch !== fakeFetch) {
  write("FAIL  the fake upstream is not in place; no request sent");
  process.exit(1);
}

// 1. The model path check itself.
for (const id of [
  "@cf/black-forest-labs/flux-1-schnell",
  "fal-ai/flux-pro/v1.1-ultra",
  "bytedance/seedream/v4.5/text-to-image",
  "flux-2-max",
  "fal-ai/nano-banana-pro",
]) {
  check(`model path ${id} is accepted unchanged`, modelIdUrlPath(id) === id);
}
for (const id of [
  "../admin",
  "@cf/../../../../user/tokens",
  "fal-ai/./flux",
  "fal-ai/%2e%2e/flux",
  "fal-ai/flux?x=1",
  "fal-ai/flux#x",
  "fal-ai\\..\\flux",
  "fal ai/flux",
  "fal-ai//flux",
  "/fal-ai/flux",
  "fal-ai/flux/",
  ".hidden/flux",
  "",
]) {
  check(`model path ${JSON.stringify(id)} is refused`, modelIdUrlPath(id) === null);
}
check("a model path that is not a string is refused", modelIdUrlPath(42) === null);

type ImageResult = { success: boolean; status?: number };
// The registry path refuses unsafe ids at entry (hasUnsafeModelIdSyntax); a custom model the
// route has resolved itself arrives with resolvedProvider and skips that parse, so the hostile
// ids go that way to reach the provider handlers' own check.
const image = (model: string, credentials: Record<string, unknown>, resolvedProvider?: string) =>
  handleImageGeneration({
    body: { model, prompt: "a cat on a roof" },
    credentials,
    log: null,
    ...(resolvedProvider ? { resolvedProvider } : {}),
  }) as Promise<ImageResult>;

// 2. Cloudflare Workers AI: the model is the URL path under the account on Cloudflare's API host.
const cloudflare = { apiKey: "cf-" + "check-token", providerSpecificData: { accountId: "a1b2c3" } };
urls.length = 0;
{
  const r = await image("cloudflare-ai/@cf/../../../../user/tokens", cloudflare, "cloudflare-ai");
  check(
    "Cloudflare: a model with dot segments is refused with 400",
    !r.success && r.status === 400,
    `status ${r.status}`
  );
  check("Cloudflare: a refused model sends no request", urls.length === 0, urls.join(" "));
}
urls.length = 0;
{
  await image("cloudflare-ai/@cf/black-forest-labs/flux-1-schnell", cloudflare);
  check(
    "Cloudflare: a plain model reaches its own URL",
    urls[0] ===
      "https://api.cloudflare.com/client/v4/accounts/a1b2c3/ai/run/@cf/black-forest-labs/flux-1-schnell",
    urls.join(" ")
  );
}

// 3. fal: the model is the URL path on fal's host.
const fal = { apiKey: "fal-" + "check-key" };
for (const model of ["fal-ai/flux/dev/../../../admin", "fal-ai/flux%2F..%2F..%2Fadmin"]) {
  urls.length = 0;
  const r = await image(model, fal, "fal-ai");
  check(`fal: ${model} is refused with 400`, !r.success && r.status === 400, `status ${r.status}`);
  check(`fal: ${model} sends no request`, urls.length === 0, urls.join(" "));
}
urls.length = 0;
{
  await image("fal-ai/flux/dev", fal);
  check(
    "fal: a plain model reaches its own URL",
    urls[0] === "https://fal.run/fal-ai/flux/dev",
    urls.join(" ")
  );
}

// 4. Kiro API key: a region outside the known list builds no host.
urls.length = 0;
for (const region of ["evil.example.com#", "us-east-1.attacker.example", "us-west-2"]) {
  let message = "";
  try {
    await new KiroService().validateApiKey("kiro-" + "check-key", region);
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  check(`Kiro: region ${region} is refused`, message.startsWith("Invalid region"), message);
}
check("Kiro: a refused region sends no request", urls.length === 0, urls.join(" "));

// 5. Backups: an id is one plain file name of the backup folder.
const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), "check-g9-backups-"));
fs.writeFileSync(path.join(backupDir, "db_2026-01-01_manual.sqlite"), "");
check(
  "backup: a plain id resolves inside the folder",
  resolveBackupFile(backupDir, "db_2026-01-01_manual.sqlite") ===
    path.join(backupDir, "db_2026-01-01_manual.sqlite")
);
for (const id of [
  "db_/../../outside.sqlite",
  "db_..\\..\\outside.sqlite",
  "../db_x.sqlite",
  "db_x.sqlite/..",
]) {
  let refused = false;
  try {
    resolveBackupFile(backupDir, id);
  } catch {
    refused = true;
  }
  check(`backup: id ${JSON.stringify(id)} is refused`, refused);
}
fs.rmSync(backupDir, { recursive: true, force: true });

// 6. Gemini tool outputs: a write-back path through a prototype member changes nothing outside.
process.env.GEMINI_TOOL_OUTPUT_COMPRESSION_ENABLED = "true";
{
  const longText = "the full tool output ".repeat(10);
  const body = {
    contents: [
      {
        role: "user",
        parts: [{ functionResponse: { name: "t", response: { result: longText } } }],
      },
    ],
  };
  const projected = projectGeminiToolOutputs(body);
  check("Gemini: the tool output is projected", projected.adapted);
  const at = (p: string[]) => ({ contentIndex: 0, partIndex: 0, path: p });
  let threw = "";
  let restored: Record<string, unknown> = {};
  try {
    restored = projected.restore({
      messages: [
        { role: "tool", content: "x", __geminiToolOutputPath: at(["__proto__", "result"]) },
        {
          role: "tool",
          content: "x",
          __geminiToolOutputPath: at(["constructor", "prototype", "result"]),
        },
        { role: "tool", content: "x", __geminiToolOutputPath: at(["toString", "name"]) },
        { role: "tool", content: "short", __geminiToolOutputPath: at(["result"]) },
      ],
    });
  } catch (error) {
    threw = error instanceof Error ? error.message : String(error);
  }
  check("Gemini: hostile paths do not throw", threw === "", threw);
  check(
    "Gemini: Object.prototype is untouched",
    !("result" in Object.prototype) && ({} as { result?: unknown }).result === undefined
  );
  const contents = restored.contents as Array<{
    parts: Array<{ functionResponse: { response: { result: string } } }>;
  }>;
  check(
    "Gemini: the real path is still written back",
    contents?.[0]?.parts?.[0]?.functionResponse?.response?.result === "short"
  );
}
delete process.env.GEMINI_TOOL_OUTPUT_COMPRESSION_ENABLED;

// 7. Cursor image timeout from a request: held at the upper bound, absent gives the default.
check("Cursor: a huge timeout is held at 300000 ms", resolveCursorImageTimeoutMs(1e12) === 300_000);
check("Cursor: 5000 ms stays 5000 ms", resolveCursorImageTimeoutMs(5000) === 5000);
check("Cursor: no timeout gives the default", resolveCursorImageTimeoutMs(undefined) === 210_000);

// 8. Translators: an unknown or prototype-named pair gives no translator.
check("translator: an unknown pair gives none", getRequestTranslator("nope", "nope") === undefined);
check(
  "translator: a prototype name gives none",
  getResponseTranslator("constructor", "") === undefined
);

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
