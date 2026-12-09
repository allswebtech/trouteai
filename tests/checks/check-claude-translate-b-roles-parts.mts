// Roles and content parts on the OpenAI leg: the system fold keeps image parts, the developer
// role survives for targets that accept it (and the final filter agrees), Responses developer
// instructions reach Gemini / Antigravity, and known-type content parts are rebuilt from a
// field allowlist. No network.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-claude-translate-b-roles-parts.mts
import {
  normalizeSystemRole,
  normalizeRoles,
  resolvePreserveDeveloperRole,
} from "../../open-sse/services/roleNormalizer.ts";
import { filterToOpenAIFormat } from "../../open-sse/translator/helpers/openaiHelper.ts";
import { translateRequest } from "../../open-sse/translator/index.ts";
import { FORMATS } from "../../open-sse/translator/formats.ts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug"] as const) console[k] = () => {};

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
type Rec = Record<string, any>;

// --- system fold keeps non-text parts --------------------------------------------------------
{
  const img = { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } };
  const folded = normalizeSystemRole(
    [
      { role: "system", content: "Be brief." },
      { role: "user", content: [{ type: "text", text: "what is this" }, img] },
    ],
    "zai",
    "glm-4.6"
  ) as Rec[];
  const c = folded[0].content;
  check(
    "fold with an image keeps an array",
    Array.isArray(c) && folded.length === 1,
    JSON.stringify(folded).slice(0, 120)
  );
  check(
    "instructions lead as a text part",
    c?.[0]?.type === "text" &&
      c[0].text.startsWith("[System Instructions]\nBe brief.") &&
      c[0].text.endsWith("[User Message]")
  );
  check("original parts follow unchanged", c?.[1]?.text === "what is this" && c?.[2] === img);
  const flat = normalizeSystemRole(
    [
      { role: "system", content: "Be brief." },
      { role: "user", content: [{ type: "text", text: "hi" }] },
    ],
    "zai",
    "glm-4.6"
  ) as Rec[];
  check(
    "text-only fold stays a flat string",
    flat[0].content === "[System Instructions]\nBe brief.\n\n[User Message]\nhi"
  );
  const str = normalizeSystemRole(
    [
      { role: "system", content: "S" },
      { role: "user", content: "u" },
    ],
    "zai",
    "glm-4.6"
  ) as Rec[];
  check(
    "string fold unchanged",
    str[0].content === "[System Instructions]\nS\n\n[User Message]\nu"
  );
  const glm51 = normalizeSystemRole(
    [
      { role: "system", content: "S" },
      { role: "user", content: [img] },
    ],
    "zai",
    "glm-5.1"
  ) as Rec[];
  check("GLM 5.1 keeps its system role", glm51[0].role === "system");
}

// --- developer role decision ------------------------------------------------------------------
{
  check("openai keeps developer by default", resolvePreserveDeveloperRole(undefined, "openai"));
  check("azure keeps developer by default", resolvePreserveDeveloperRole(undefined, "azure"));
  check("github lowers developer", !resolvePreserveDeveloperRole(undefined, "github"));
  check(
    "custom openai-compatible node lowers developer",
    !resolvePreserveDeveloperRole(undefined, "openai-compatible-abc")
  );
  check(
    "azure-openai-gov keeps developer",
    resolvePreserveDeveloperRole(undefined, "azure-openai-gov")
  );
  check("explicit true wins", resolvePreserveDeveloperRole(true, "openai-compatible-abc"));
  check("explicit false wins", !resolvePreserveDeveloperRole(false, "openai"));

  const body = () => ({
    model: "m",
    messages: [
      { role: "developer", content: "rules" },
      { role: "user", content: "hi" },
    ],
  });
  const keep = translateRequest(
    FORMATS.OPENAI,
    FORMATS.OPENAI,
    "gpt-5",
    body(),
    false,
    null,
    "openai"
  ) as Rec;
  check(
    "openai target keeps developer end to end",
    keep.messages[0].role === "developer",
    keep.messages[0].role
  );
  const lower = translateRequest(
    FORMATS.OPENAI,
    FORMATS.OPENAI,
    "m",
    body(),
    false,
    null,
    "openai-compatible-x"
  ) as Rec;
  check("custom node gets system", lower.messages[0].role === "system", lower.messages[0].role);
  const forced = translateRequest(
    FORMATS.OPENAI,
    FORMATS.OPENAI,
    "m",
    body(),
    false,
    null,
    "openai-compatible-x",
    null,
    { preserveDeveloperRole: true }
  ) as Rec;
  check(
    "compat toggle keeps developer on a custom node",
    forced.messages[0].role === "developer",
    forced.messages[0].role
  );
  const off = translateRequest(
    FORMATS.OPENAI,
    FORMATS.OPENAI,
    "gpt-5",
    body(),
    false,
    null,
    "openai",
    null,
    { preserveDeveloperRole: false }
  ) as Rec;
  check("compat toggle off lowers on openai", off.messages[0].role === "system");
  check(
    "filter lowers developer by default",
    (filterToOpenAIFormat(body(), {}) as Rec).messages[0].role === "system"
  );
  check(
    "filter keeps developer when asked",
    (filterToOpenAIFormat(body(), { preserveDeveloperRole: true }) as Rec).messages[0].role ===
      "developer"
  );
}

// --- Responses developer instructions reach Gemini / Antigravity -------------------------------
{
  const responsesBody = () => ({
    model: "gemini-2.5-pro",
    input: [
      {
        type: "message",
        role: "developer",
        content: [{ type: "input_text", text: "Answer in French." }],
      },
      { type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] },
    ],
  });
  for (const [target, provider] of [
    [FORMATS.GEMINI, "gemini"],
    [FORMATS.ANTIGRAVITY, "antigravity"],
  ] as const) {
    const out = translateRequest(
      FORMATS.OPENAI_RESPONSES,
      target,
      "gemini-2.5-pro",
      responsesBody(),
      false,
      null,
      provider
    ) as Rec;
    const text = JSON.stringify(out);
    check(
      `${target}: developer instructions kept`,
      text.includes("Answer in French."),
      text.slice(0, 160)
    );
  }
  // Same normalization on a role list is idempotent (a second pass changes nothing).
  const once = normalizeRoles(
    [
      { role: "developer", content: "x" },
      { role: "user", content: "y" },
    ],
    "gemini",
    "m",
    FORMATS.GEMINI
  ) as Rec[];
  const twice = normalizeRoles(once, "gemini", "m", FORMATS.GEMINI);
  check("role normalization is idempotent", JSON.stringify(once) === JSON.stringify(twice));
}

// --- content parts rebuilt from a field allowlist ---------------------------------------------
{
  const out = filterToOpenAIFormat(
    {
      messages: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: "hi",
              message_id: "m1",
              signature: "s",
              cache_control: { type: "ephemeral" },
            },
            { type: "image_url", image_url: { url: "https://x/y.png", detail: "low" }, id: "p2" },
            { type: "input_audio", input_audio: { data: "AA", format: "wav" }, extra: 1 },
            {
              type: "image",
              source: { type: "base64", media_type: "image/png", data: "AA" },
              meta: 2,
            },
            { type: "file", file: { content: "body", name: "a.txt" }, foo: 3 },
          ],
        },
      ],
    },
    {}
  ) as Rec;
  const parts = out.messages[0].content;
  check(
    "text part keeps only type+text",
    JSON.stringify(parts[0]) === '{"type":"text","text":"hi"}',
    JSON.stringify(parts[0])
  );
  check(
    "image_url keeps its payload, drops id",
    JSON.stringify(parts[1]) ===
      '{"type":"image_url","image_url":{"url":"https://x/y.png","detail":"low"}}'
  );
  check(
    "input_audio drops extra",
    JSON.stringify(parts[2]) === '{"type":"input_audio","input_audio":{"data":"AA","format":"wav"}}'
  );
  check(
    "image keeps a Claude-style source",
    parts[3].source?.data === "AA" && parts[3].meta === undefined
  );
  check(
    "inline file still becomes text",
    parts[4].type === "text" && parts[4].text === "[a.txt]\nbody"
  );
  const kept = filterToOpenAIFormat(
    {
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral" }, x: 1 }],
        },
      ],
    },
    { preserveCacheControl: true }
  ) as Rec;
  check(
    "cache_control kept last when preserved",
    JSON.stringify(kept.messages[0].content[0]) ===
      '{"type":"text","text":"hi","cache_control":{"type":"ephemeral"}}'
  );
  const video = filterToOpenAIFormat(
    {
      messages: [
        { role: "user", content: [{ type: "video_url", video_url: { url: "u" }, junk: 1 }] },
      ],
    },
    { preserveVideoUrl: true }
  ) as Rec;
  check(
    "video_url keeps its payload when allowed",
    JSON.stringify(video.messages[0].content[0]) === '{"type":"video_url","video_url":{"url":"u"}}'
  );
}

write(failed ? `\nFAIL  ${failed} check(s) failed` : "\nPASS  all role and content-part checks");
process.exit(failed ? 1 : 0);
