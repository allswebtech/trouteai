// OpenAI explicit prompt caching (GPT-5.6+) marks prefix ends with `prompt_cache_breakpoint` on
// content parts. The OpenAI-format filter keeps it on text and image parts (it drops only
// `signature`, and `cache_control` unless the provider takes it), for string and array content,
// through the full request translation to openai and openrouter.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-cache-openai-breakpoint.mts
process.on("warning", () => {});
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};

const { filterToOpenAIFormat } = await import("../../open-sse/translator/helpers/openaiHelper.ts");
const { translateRequest } = await import("../../open-sse/translator/index.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

const body = () => ({
  model: "gpt-5.6",
  messages: [
    {
      role: "system",
      content: [
        { type: "text", text: "Long stable instructions.", prompt_cache_breakpoint: { ttl: "1h" } },
      ],
    },
    {
      role: "user",
      content: [
        {
          type: "image_url",
          image_url: { url: "https://example.invalid/a.png" },
          prompt_cache_breakpoint: {},
        },
        {
          type: "text",
          text: "Question",
          signature: "drop-me",
          cache_control: { type: "ephemeral" },
        },
      ],
    },
  ],
});
const parts = (b: any) =>
  b.messages.flatMap((m: any) => (Array.isArray(m.content) ? m.content : []));

const filtered = filterToOpenAIFormat(body());
const p = parts(filtered);
check(
  "text part keeps prompt_cache_breakpoint",
  JSON.stringify(p[0].prompt_cache_breakpoint) === '{"ttl":"1h"}'
);
check("image part keeps prompt_cache_breakpoint", p[1].prompt_cache_breakpoint !== undefined);
check(
  "signature and cache_control are still dropped",
  !("signature" in p[2]) && !("cache_control" in p[2])
);

for (const provider of ["openai", "openrouter"]) {
  const out = translateRequest(
    FORMATS.OPENAI,
    FORMATS.OPENAI,
    "gpt-5.6",
    body(),
    false,
    null,
    provider
  ) as any;
  check(
    `${provider}: the translated request keeps the breakpoint`,
    parts(out)[0]?.prompt_cache_breakpoint?.ttl === "1h",
    JSON.stringify(parts(out)[0])
  );
}

process.stdout.write(failed ? `\n${failed} check(s) FAILED\n` : "\nAll checks passed\n");
process.exit(failed ? 1 : 0);
