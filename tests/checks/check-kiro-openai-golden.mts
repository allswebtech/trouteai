// Proves that the OpenAI-format Kiro path still produces the same bytes as on main: the Kiro
// request built from OpenAI chat bodies (buildKiroPayload, and translateRequest from "openai")
// and from Responses-API bodies (translateRequest from "openai-responses"), the OpenAI SSE that
// the executor writes from Kiro's event stream (transformEventStreamToSSE), and what
// KiroExecutor.execute() sends to Kiro and returns to an OpenAI client (normal answer, refusal
// with the fallback answer, 400 / 429 / 500 / 403 and other failures). A seeded generator makes
// the same inputs on every run; each output is hashed (sha256) and compared with
// kiro-openai-golden.json next to this file, which holds the hashes main produced. The check
// calls only functions that main has too, so the same file runs on main and on a branch. Fake
// data only; no network. Run from the repository root:
//   sh tests/checks/run.sh check-kiro-openai-golden.mts
// The hashes assume an empty database (run.sh gives every check a new DATA_DIR): capability or
// context-window overrides stored there change the bytes.
// When the OpenAI path is changed on purpose, write the golden file again (it then holds the
// new behaviour, no longer main's) and say in the change why the bytes differ:
//   WRITE_GOLDEN=tests/checks/kiro-openai-golden.json DATA_DIR=$(mktemp -d) \
//     npx tsx --tsconfig tsconfig.json tests/checks/check-kiro-openai-golden.mts
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

type Json = Record<string, unknown>;
type Limits = { stop?: string[]; maxTokens?: number };

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

// The switches the code under test reads from the environment are cleared, so that a setting in
// the shell cannot change the bytes. The cases that test a switch set it themselves.
for (const name of [
  "TROUTEAI_KIRO_SPLIT_SYSTEM",
  "TROUTEAI_KIRO_SEND_THINKING",
  "TROUTEAI_KIRO_REFUSAL_FALLBACK",
  "TROUTEAI_KIRO_RUNTIME_URL",
  "TROUTEAI_KIRO_CLAUDE_DIRECT",
  "KIRO_VERIFY_FULL_CRC",
]) {
  delete process.env[name];
}

// The code under test logs (database setup, warnings about Kiro answers). Only this check's own
// lines are printed.
const quiet = () => {};
console.log = quiet;
console.info = quiet;
console.warn = quiet;
console.error = quiet;
console.debug = quiet;

// Loaded only now: the database opens (and logs) and the event-stream reader reads its switch
// while these modules load.
const { buildKiroPayload } = await import("../../open-sse/translator/request/openai-to-kiro.ts");
const { initTranslators, translateRequest } = await import("../../open-sse/translator/index.ts");
const { KiroExecutor } = await import("../../open-sse/executors/kiro.ts");
const { crc32 } = await import("../../open-sse/executors/kiro/eventstream.ts");
initTranslators();

// A clock that starts at the same instant for every call under test and moves on one second
// each time Date.now() is read. The time line of the request, the chatcmpl id and `created` of
// the answer, and the time part of the ids made for tool calls that came without one are then
// the same on every run. The answer reader's 2.5-second limit after a stop-sequence or
// max_tokens cut is also reached after a few frames, as with a model that keeps writing.
// `new Date()` reads the clock without moving it. Changing the start changes every hash.
const RealDate = Date;
const CLOCK_START_MS = 1_800_000_000_000;
let clockMs = CLOCK_START_MS;
class CheckDate extends RealDate {
  constructor(...args: unknown[]) {
    if (args.length === 0) super(clockMs);
    else super(...(args as [number]));
  }
  static now(): number {
    const now = clockMs;
    clockMs += 1000;
    return now;
  }
  // Dates made before the swap still count as dates.
  static [Symbol.hasInstance](value: unknown): boolean {
    return value instanceof RealDate;
  }
}
const resetClock = () => {
  clockMs = CLOCK_START_MS;
};

// Values that are random on main and on the branch alike are replaced before hashing; nothing
// else is touched:
// - the random part of the tool call ids that translateRequest makes for assistant tool calls
//   that came without an id (ensureToolCallIds: `call_<time>_<Math.random>`). Each distinct id
//   becomes `call_<time>_random<n>` in order of first appearance, so equal ids stay equal;
// - the Amz-Sdk-Invocation-Id header of a request to Kiro (a new uuid v4 per request).
// The uuid v4 placeholder of conversationId needs nothing: the uuid v5 of the first question
// always replaces it.
const GENERATED_CALL_ID = /\bcall_([0-9a-z]{6,10})_[0-9a-z]{1,7}\b/g;
function normalizeGeneratedCallIds(text: string): string {
  const seen = new Map<string, string>();
  return text.replace(GENERATED_CALL_ID, (id: string, time: string) => {
    if (!seen.has(id)) seen.set(id, `call_${time}_random${seen.size + 1}`);
    return seen.get(id) as string;
  });
}
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
function sentHeaders(headers: unknown): Json {
  const copy = { ...(headers as Record<string, string>) };
  if (UUID_V4.test(copy["Amz-Sdk-Invocation-Id"] || "")) {
    copy["Amz-Sdk-Invocation-Id"] = "<random uuid>";
  }
  return copy;
}

// A seeded generator (mulberry32, seeded with the FNV-1a hash of the case name): every case
// gets its own inputs, and adding a case does not change the others.
type Rng = () => number;
function seeded(label: string): Rng {
  let seed = 0x811c9dc5;
  for (let i = 0; i < label.length; i++) {
    seed ^= label.charCodeAt(i);
    seed = Math.imul(seed, 0x01000193) >>> 0;
  }
  return () => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const int = (r: Rng, lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1));
const chance = (r: Rng, p: number) => r() < p;
function pick<T>(r: Rng, items: readonly T[]): T {
  return items[Math.floor(r() * items.length)];
}
function weighted<T>(r: Rng, items: ReadonlyArray<readonly [T, number]>): T {
  const total = items.reduce((sum, [, w]) => sum + w, 0);
  let x = r() * total;
  for (const [value, w] of items) {
    x -= w;
    if (x < 0) return value;
  }
  return items[items.length - 1][0];
}
const ALNUM = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
function alnum(r: Rng, n: number): string {
  let s = "";
  for (let i = 0; i < n; i++) s += ALNUM[int(r, 0, ALNUM.length - 1)];
  return s;
}
function b64(r: Rng, n: number): string {
  const bytes = new Uint8Array(n);
  for (let i = 0; i < n; i++) bytes[i] = int(r, 0, 255);
  return Buffer.from(bytes).toString("base64");
}

// Words of the generated texts, with the characters JSON has to escape, non-ASCII text, tags
// the answer reader looks for and the stop sequences the corpus uses.
const WORDS = [
  "the",
  "file",
  "list",
  "run",
  "tests",
  "config",
  "fix",
  "the bug",
  "read",
  "write",
  "path",
  "src/index.ts",
  "npm",
  "build",
  "error",
  "line",
  "42",
  "value",
  "JSON",
  "schema",
  "über",
  "naïve",
  "日本語",
  "🙂",
  '"quoted"',
  "back\\slash",
  "tab\there",
  "a < b",
  "x > y",
  "&amp;",
  "<block>",
  "</block>",
  "<thinking>",
  "</thinking>",
  "STOP",
  "END",
  '{"k": 1}',
  "[1, 2]",
  "null",
  "---",
  "##",
  "`code`",
  "\u2028",
  "  ",
  "\n",
  "\n\n",
  "Human:",
  "</answer>",
];
function sentence(r: Rng, min = 1, max = 12): string {
  const words: string[] = [];
  for (let n = int(r, min, max); n > 0; n--) words.push(pick(r, WORDS));
  return words.join(" ");
}
function textOf(r: Rng): string {
  const k = r();
  if (k < 0.04) return "";
  if (k < 0.07) return "  \n ";
  return sentence(r, 1, 18);
}
function dataUrl(r: Rng): string {
  if (chance(r, 0.05)) return `data:image/png,${alnum(r, 8)}`;
  const type = pick(r, ["image/png", "image/jpeg", "image/webp", "image/gif", ""]);
  return `data:${type};base64,${b64(r, int(r, 3, 30))}`;
}

const TOOL_NAMES = [
  "Bash",
  "Read",
  "Edit",
  "Write",
  "Glob",
  "Grep",
  "WebFetch",
  "TodoWrite",
  "shell",
  "apply_patch",
  "mcp__github__create_issue",
  "list_files",
];
// Over 64 characters, like the MCP tool names of some clients.
function longToolName(r: Rng): string {
  const parts = ["server", "workspace", "analytics", "query", "builder", "project", "pipeline"];
  const words: string[] = [];
  for (let n = int(r, 8, 12); n > 0; n--) words.push(pick(r, parts));
  return `mcp__${words.join("_")}`;
}
const toolNameOf = (r: Rng, known: string[]) =>
  known.length > 0 && chance(r, 0.85) ? pick(r, known) : pick(r, TOOL_NAMES);

// Tool schemas: plain ones and those Kiro needs rewritten (anyOf / oneOf at the root, $ref with
// $defs or definitions, keyword-named properties, required names that are not declared).
function schemaOf(r: Rng): unknown {
  const str = { type: "string", description: sentence(r, 1, 6) };
  switch (int(r, 0, 9)) {
    case 0:
      return {
        type: "object",
        properties: { command: str, timeout: { type: "number" } },
        required: ["command"],
      };
    case 1:
      return {
        type: "object",
        anyOf: [
          {
            properties: { path: { type: "string" }, text: { type: "string" } },
            required: ["path", "text"],
          },
          {
            properties: { path: { type: "string" }, url: { type: "string", format: "uri" } },
            required: ["path"],
          },
        ],
      };
    case 2:
      return {
        type: "object",
        properties: { item: { $ref: "#/$defs/Item" } },
        $defs: {
          Item: {
            type: "object",
            properties: { id: { type: "integer" }, tags: { type: "array", items: str } },
          },
        },
        additionalProperties: false,
      };
    case 3:
      return {
        type: "object",
        properties: { node: { $ref: "#/definitions/Node" } },
        definitions: {
          Node: {
            type: "object",
            properties: {
              next: { $ref: "#/definitions/Node" },
              value: { type: ["string", "null"] },
            },
          },
        },
      };
    case 4:
      return {
        type: "object",
        oneOf: [{ properties: { a: str } }, { properties: { b: { type: "boolean" } } }],
        properties: { shared: { type: "string", enum: ["x", "y"] } },
      };
    case 5:
      return {
        type: "object",
        properties: {
          if: str,
          then: { type: "string", anyOf: [] },
          query: { anyOf: [str, { type: "null" }], default: null },
        },
        required: ["if", "missing"],
      };
    case 6:
      return {};
    case 7:
      return undefined;
    case 8:
      return { type: "object", properties: {}, required: [] };
    default:
      return {
        $schema: "http://json-schema.org/draft-07/schema#",
        type: "object",
        properties: {
          list: {
            type: "array",
            items: {
              type: "object",
              properties: { name: { type: "string", minLength: 1 } },
              required: ["name"],
            },
          },
          mode: { type: "string", enum: ["fast", "safe"] },
        },
      };
  }
}

// A tool of the request: names over 64 characters, empty and over-long descriptions (Kiro takes
// at most 10,000 characters), schemas as above, sometimes in Anthropic's shape.
function toolOf(r: Rng, names: string[]): Json {
  const name = chance(r, 0.12)
    ? longToolName(r)
    : `${pick(r, TOOL_NAMES)}${chance(r, 0.3) ? `_${int(r, 1, 9)}` : ""}`;
  names.push(name);
  const kind = r();
  const description =
    kind < 0.1
      ? ""
      : kind < 0.22
        ? `${sentence(r)} ${"Long tool documentation line. ".repeat(int(r, 340, 420))}END-OF-DOC`
        : sentence(r, 2, 30);
  const parameters = schemaOf(r);
  if (chance(r, 0.1)) return { name, description, input_schema: parameters };
  const fn: Json = { name, description };
  if (parameters !== undefined) fn.parameters = parameters;
  if (chance(r, 0.1)) fn.strict = true;
  return { type: "function", function: fn };
}

// One part of a user message: text, images as data URLs (and the shapes Kiro cannot take, which
// throw), and parts the translator ignores.
function userPart(r: Rng): unknown {
  const k = r();
  if (k < 0.52) return { type: "text", text: textOf(r) };
  if (k < 0.55) return { type: "text", text: textOf(r), cache_control: { type: "ephemeral" } };
  if (k < 0.75) {
    const detail = chance(r, 0.3) ? { detail: pick(r, ["low", "high", "auto"]) } : {};
    return { type: "image_url", image_url: { url: dataUrl(r), ...detail } };
  }
  if (k < 0.8) {
    const mediaType = pick(r, ["image/png", "image/jpeg", "image/webp", ""]);
    return { type: "image", source: { type: "base64", media_type: mediaType, data: b64(r, 9) } };
  }
  if (k < 0.83) return { type: "image", image: dataUrl(r) };
  if (k < 0.86) return { type: "input_text", text: textOf(r) };
  if (k < 0.9) return { text: textOf(r) };
  if (k < 0.906) return { type: "image_url", image_url: { url: "https://example.com/cat.png" } };
  if (k < 0.91) return { type: "image", source: { type: "url", url: "https://example.com/a.png" } };
  if (k < 0.96) return { type: "file", file: { filename: "notes.txt", file_data: "data:,aGk=" } };
  return { type: "input_audio", input_audio: { data: b64(r, 8), format: "wav" } };
}
function userContent(r: Rng): unknown {
  if (chance(r, 0.6)) return textOf(r);
  if (chance(r, 0.03)) return null;
  return Array.from({ length: int(r, 1, 4) }, () => userPart(r));
}

function toolResultContent(r: Rng): unknown {
  const k = r();
  if (k < 0.6) return textOf(r);
  if (k < 0.75)
    return [
      { type: "text", text: textOf(r) },
      { type: "text", text: textOf(r) },
    ];
  if (k < 0.8) return "";
  if (k < 0.85) return { result: sentence(r), ok: true };
  if (k < 0.88) return null;
  if (k < 0.92)
    return [
      { type: "image_url", image_url: { url: dataUrl(r) } },
      { type: "text", text: "shot" },
    ];
  return JSON.stringify({ stdout: sentence(r), exitCode: int(r, 0, 2) });
}
function argsObject(r: Rng): Json {
  const out: Json = {};
  const keys = ["command", "path", "file_path", "query", "pattern", "content", "limit", "items"];
  for (let n = int(r, 0, 3); n > 0; n--) {
    const k = r();
    out[pick(r, keys)] =
      k < 0.4
        ? sentence(r, 1, 4)
        : k < 0.6
          ? int(r, 0, 500)
          : k < 0.7
            ? true
            : k < 0.75
              ? null
              : k < 0.9
                ? [sentence(r, 1, 2), int(r, 0, 9)]
                : { nested: sentence(r, 1, 3) };
  }
  return out;
}
// Tool call arguments as clients send them: JSON text, but also empty, cut off, not an object,
// or an object instead of text.
function argsOf(r: Rng): unknown {
  const k = r();
  if (k < 0.55) return JSON.stringify(argsObject(r));
  if (k < 0.65) return "";
  if (k < 0.72) return '{"command": "ls -la';
  if (k < 0.8) return argsObject(r);
  if (k < 0.85) return "[]";
  if (k < 0.9) return "null";
  if (k < 0.95) return "{}";
  return JSON.stringify(argsObject(r), null, 2);
}
// An assistant message: text, text parts, no content; earlier reasoning with and without a
// signature, and Kiro's redacted reasoning.
function assistantMessage(r: Rng): Json {
  const msg: Json = { role: "assistant" };
  const k = r();
  msg.content =
    k < 0.55 ? textOf(r) : k < 0.72 ? [{ type: "text", text: textOf(r) }] : k < 0.9 ? null : "";
  if (chance(r, 0.12)) msg.reasoning_content = sentence(r, 3, 20);
  if (chance(r, 0.1)) msg.reasoning_signature = chance(r, 0.15) ? "" : `SIG${b64(r, 30)}`;
  if (chance(r, 0.05)) msg.reasoning_redacted = b64(r, 24);
  if (chance(r, 0.03)) msg.refusal = null;
  if (chance(r, 0.03)) msg.tool_calls = [];
  return msg;
}

// An assistant turn with tool calls and the tool results after it: ids of several shapes or
// none, results the client lost, results without a matching call, assistant text between two
// results of one turn, and sometimes Anthropic-style tool_use / tool_result blocks.
function toolTurn(r: Rng, messages: Json[], known: string[]): void {
  const count = int(r, 1, 3);
  if (chance(r, 0.07)) {
    const blocks = Array.from({ length: count }, () => ({
      type: "tool_use",
      id: `toolu_${alnum(r, 16)}`,
      name: toolNameOf(r, known),
      input: argsObject(r),
    }));
    messages.push({ role: "assistant", content: [{ type: "text", text: textOf(r) }, ...blocks] });
    const results: Json[] = blocks
      .filter(() => chance(r, 0.9))
      .map((b) => ({
        type: "tool_result",
        tool_use_id: b.id,
        content: chance(r, 0.5) ? textOf(r) : [{ type: "text", text: textOf(r) }],
        ...(chance(r, 0.15) ? { is_error: true } : {}),
      }));
    if (chance(r, 0.3)) results.push({ type: "text", text: textOf(r) });
    messages.push({ role: "user", content: results });
    return;
  }
  const msg = assistantMessage(r);
  const ids: unknown[] = [];
  msg.tool_calls = Array.from({ length: count }, () => {
    const k = r();
    const id =
      k < 0.7
        ? `call_${alnum(r, 24)}`
        : k < 0.8
          ? `toolu_${alnum(r, 20)}`
          : k < 0.9
            ? undefined
            : k < 0.95
              ? ""
              : null;
    ids.push(id);
    const call: Json = {
      type: "function",
      function: { name: toolNameOf(r, known), arguments: argsOf(r) },
    };
    if (id !== undefined) call.id = id;
    if (chance(r, 0.05)) delete call.type;
    return call;
  });
  messages.push(msg);
  ids.forEach((id, i) => {
    if (!chance(r, 0.9)) return;
    const result: Json = { role: "tool", content: toolResultContent(r) };
    if (typeof id === "string" && id) result.tool_call_id = id;
    else if (chance(r, 0.5)) result.tool_call_id = `call_${alnum(r, 24)}`;
    messages.push(result);
    if (i < ids.length - 1 && chance(r, 0.15)) {
      messages.push({ role: "assistant", content: textOf(r) });
    }
  });
}

// Roles Kiro has no turn for: the old "function" role, made-up ones, none at all.
function oddMessage(r: Rng): Json {
  switch (int(r, 0, 3)) {
    case 0:
      return { role: "function", name: "legacy_lookup", content: textOf(r) };
    case 1:
      return { role: "critic", content: textOf(r) };
    case 2:
      return { content: textOf(r) };
    default:
      return { role: "model", content: [{ type: "text", text: textOf(r) }] };
  }
}
const systemMessage = (r: Rng): Json => ({
  role: "system",
  content: chance(r, 0.75)
    ? sentence(r, 3, 40)
    : [
        { type: "text", text: sentence(r, 3, 20) },
        { type: "text", text: sentence(r) },
      ],
});
// A conversation: system and developer prompts (also in the middle), user turns, assistant
// answers and tool turns; it mostly ends with the user, sometimes with an assistant or a tool.
function messagesOf(r: Rng, known: string[]): Json[] {
  const messages: Json[] = [];
  if (chance(r, 0.55)) {
    for (let n = int(r, 1, 2); n > 0; n--) messages.push(systemMessage(r));
  }
  if (chance(r, 0.15)) {
    const developer = { role: "developer", content: sentence(r, 3, 20) };
    messages.splice(chance(r, 0.5) ? 0 : messages.length, 0, developer);
  }
  const turns = int(r, 1, 6);
  for (let t = 0; t < turns; t++) {
    if (chance(r, 0.9)) {
      const user: Json = { role: "user", content: userContent(r) };
      if (chance(r, 0.04)) user.name = "alice";
      messages.push(user);
    }
    if (chance(r, 0.06)) messages.push(oddMessage(r));
    if (chance(r, 0.05)) messages.push(systemMessage(r));
    if (chance(r, 0.04)) messages.push({ role: "developer", content: textOf(r) });
    if (t === turns - 1 && chance(r, 0.75)) break;
    if (chance(r, 0.45)) toolTurn(r, messages, known);
    else messages.push(assistantMessage(r));
  }
  if (chance(r, 0.03)) messages.push(assistantMessage(r));
  return messages;
}

// Model ids of the corpus, weighted: effort and thinking suffixes, the dash form, a model id
// with Anthropic's "[1m]" (Kiro refuses it: the error message is what gets hashed), a dated id,
// models that cannot see images or have no adaptive thinking, and aliases that throw.
const MODELS = [
  ["claude-sonnet-5", 22],
  ["claude-opus-5.5-max", 14],
  ["claude-sonnet-4.5", 14],
  ["claude-haiku-5.5-thinking", 14],
  ["claude-sonnet-4-6", 14],
  ["claude-opus-5.5", 6],
  ["claude-sonnet-5[1m]", 3],
  ["deepseek-3.2", 3],
  ["gpt-5.6-sol", 3],
  ["claude-haiku-4-5-20251001", 3],
  ["claude-sonnet-4.5-thinking", 1],
  ["auto-kiro", 1],
] as const;

const US_PROFILE = "arn:aws:codewhisperer:us-east-1:111122223333:profile/FAKEPROFILE";
const EU_PROFILE = "arn:aws:codewhisperer:eu-central-1:444455556666:profile/FAKEEU";
// The account, with and without a profile, and (as chatCore passes it) the client's body from
// before compression, whose first user message seeds the conversation id.
function credentialsOf(r: Rng): { credentials: Json; preCompressionBody?: Json } {
  const providerSpecificData: Json = {};
  if (chance(r, 0.5)) providerSpecificData.profileArn = pick(r, [US_PROFILE, EU_PROFILE]);
  if (chance(r, 0.3)) {
    providerSpecificData.authMethod = pick(r, ["builder-id", "idc", "social", "api_key"]);
  }
  const k = r();
  const preCompressionBody =
    k < 0.06
      ? {
          messages: [
            { role: "system", content: "rules" },
            { role: "user", content: sentence(r) },
          ],
        }
      : k < 0.1
        ? {
            messages: [
              {
                role: "user",
                content: [
                  { type: "text", text: sentence(r) },
                  { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
                  { type: "text", text: sentence(r) },
                ],
              },
            ],
          }
        : k < 0.12
          ? { messages: [{ role: "assistant", content: "only an answer" }] }
          : k < 0.13
            ? { model: "no messages" }
            : undefined;
  return { credentials: { providerSpecificData }, preCompressionBody };
}

type RequestCase = {
  model: string;
  body: Json;
  stream: boolean;
  credentials: Json;
  preCompressionBody?: Json;
  env: Record<string, string>;
};
const TOKEN_COUNTS = [0, 1, 5, 64, 1000, 4096, 32000, 64000, 128000, 200000];
// An OpenAI chat body with the fields an OpenAI client sends (and some Anthropic ones that the
// translator reads too). Without tools but with tool calls in the history the translator makes
// the tool schemas up from the history.
function chatCase(r: Rng): RequestCase {
  const model = weighted(r, MODELS);
  const known: string[] = [];
  const body: Json = {};
  const toolKind = r();
  if (toolKind < 0.5) body.tools = Array.from({ length: int(r, 1, 4) }, () => toolOf(r, known));
  else if (toolKind < 0.6) body.tools = [];
  if (!chance(r, 0.02)) body.messages = messagesOf(r, known);
  if (chance(r, 0.35)) {
    body.reasoning_effort = pick(r, [
      "none",
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
      "HIGH",
      "extreme",
    ]);
  } else if (chance(r, 0.04)) {
    body.thinking = pick(r, [
      { type: "enabled", budget_tokens: 4000 },
      { type: "enabled", budget_tokens: 20000 },
      { type: "enabled", budget_tokens: 40000 },
      { type: "adaptive" },
      { type: "disabled" },
    ]);
  } else if (chance(r, 0.03)) {
    body.output_config = { effort: pick(r, ["low", "high", "max"]) };
  }
  const format = r();
  if (format < 0.12) {
    const schema = {
      type: "object",
      properties: { title: { type: "string" }, tags: { type: "array", items: { type: "string" } } },
      required: ["title"],
      additionalProperties: false,
    };
    body.response_format = {
      type: "json_schema",
      json_schema: { name: "answer", strict: true, schema },
    };
  } else if (format < 0.14) {
    body.response_format = { type: "json_schema", json_schema: { name: "no_schema" } };
  } else if (format < 0.21) {
    body.response_format = { type: "json_object" };
  } else if (format < 0.24) {
    body.response_format = { type: "text" };
  }
  const stop = r();
  if (stop < 0.15) body.stop = pick(r, ["</block>", "END", "\n\n", "STOP"]);
  else if (stop < 0.3) {
    body.stop = Array.from({ length: int(r, 0, 3) }, () =>
      pick(r, ["</block>", "END", "", "\n\nHuman:", "STOP", 7])
    );
  } else if (stop < 0.32) body.stop = null;
  const tokens = r();
  if (tokens < 0.3) body.max_tokens = pick(r, TOKEN_COUNTS);
  else if (tokens < 0.45) body.max_completion_tokens = pick(r, TOKEN_COUNTS);
  else if (tokens < 0.5) {
    body.max_tokens = pick(r, TOKEN_COUNTS);
    body.max_completion_tokens = pick(r, TOKEN_COUNTS);
  }
  if (chance(r, 0.3)) body.temperature = pick(r, [0, 0.2, 0.7, 1, 1.3]);
  if (chance(r, 0.2)) body.top_p = pick(r, [0.1, 0.5, 0.95, 1]);
  if (chance(r, 0.15)) {
    body.tool_choice = pick(r, [
      "auto",
      "none",
      "required",
      { type: "function", function: { name: "Bash" } },
    ]);
  }
  if (chance(r, 0.1)) body.parallel_tool_calls = chance(r, 0.5);
  if (chance(r, 0.1)) body.stream_options = { include_usage: true };
  if (chance(r, 0.05)) body.user = `user-${alnum(r, 6)}`;
  if (chance(r, 0.05)) body.metadata = { session: alnum(r, 8) };
  const { credentials, preCompressionBody } = credentialsOf(r);
  const stream = chance(r, 0.7);
  const envKind = r();
  const env: Record<string, string> =
    envKind < 0.04
      ? { TROUTEAI_KIRO_SPLIT_SYSTEM: "first" }
      : envKind < 0.08
        ? { TROUTEAI_KIRO_SEND_THINKING: "0" }
        : {};
  return { model, body, stream, credentials, preCompressionBody, env };
}

// A Responses-API input: messages with and without `type`, function calls and their outputs
// (also with an empty call id or name, which the translator drops), reasoning items, Codex's
// custom tool calls, and an item type it cannot take.
function responsesItem(r: Rng, role: string): Json {
  if (chance(r, 0.2)) return { role, content: textOf(r) };
  const kind = role === "assistant" ? "output_text" : "input_text";
  const content: Json[] = [{ type: kind, text: textOf(r) }];
  if (role === "user" && chance(r, 0.2)) {
    content.push({
      type: "input_image",
      image_url: dataUrl(r),
      ...(chance(r, 0.5) ? { detail: "high" } : {}),
    });
  }
  if (role === "assistant" && chance(r, 0.05)) content.push({ type: "refusal", refusal: "no" });
  return {
    type: "message",
    role,
    content,
    ...(role === "assistant" ? { id: `msg_${alnum(r, 10)}`, status: "completed" } : {}),
  };
}
function responsesInput(r: Rng, known: string[]): Json[] {
  const items: Json[] = [];
  if (chance(r, 0.15)) items.push(responsesItem(r, "developer"));
  if (chance(r, 0.1)) items.push({ role: "system", content: sentence(r) });
  const turns = int(r, 1, 5);
  for (let t = 0; t < turns; t++) {
    items.push(responsesItem(r, "user"));
    if (t === turns - 1 && chance(r, 0.7)) break;
    if (chance(r, 0.3)) {
      const summary = [{ type: "summary_text", text: sentence(r) }];
      items.push({
        type: "reasoning",
        id: `rs_${alnum(r, 12)}`,
        summary,
        ...(chance(r, 0.5) ? { encrypted_content: b64(r, 30) } : {}),
      });
    }
    if (chance(r, 0.5)) {
      const ids: string[] = [];
      for (let n = int(r, 1, 3); n > 0; n--) {
        const callId = chance(r, 0.92) ? `call_${alnum(r, 24)}` : "";
        ids.push(callId);
        items.push({
          type: "function_call",
          id: `fc_${alnum(r, 10)}`,
          call_id: callId,
          name: chance(r, 0.95) ? toolNameOf(r, known) : "",
          arguments: chance(r, 0.85) ? JSON.stringify(argsObject(r)) : argsObject(r),
        });
      }
      for (const callId of ids) {
        if (!chance(r, 0.9)) continue;
        const k = r();
        const output =
          k < 0.7 ? textOf(r) : k < 0.85 ? [{ type: "input_text", text: textOf(r) }] : { ok: true };
        items.push({ type: "function_call_output", call_id: callId, output });
      }
      if (chance(r, 0.2)) items.push(responsesItem(r, "assistant"));
    } else {
      items.push(responsesItem(r, "assistant"));
    }
    if (chance(r, 0.05)) {
      const callId = `call_${alnum(r, 24)}`;
      items.push({
        type: "custom_tool_call",
        call_id: callId,
        name: "apply_patch",
        input: "*** Begin Patch\n*** End Patch",
      });
      items.push({
        type: "custom_tool_call_output",
        call_id: callId,
        output: JSON.stringify({ output: "Done!", metadata: { exit_code: 0 } }),
      });
    }
    if (chance(r, 0.03)) items.push({ type: "tool_search_call", id: `ts_${alnum(r, 6)}` });
  }
  if (chance(r, 0.02)) items.push({ type: "web_search_call", id: "ws_1", status: "completed" });
  return items;
}

// Responses tools: functions, Codex's custom and local_shell tools, an MCP namespace, hosted
// tools that pass through or are dropped, and one the translator refuses.
function responsesTools(r: Rng, known: string[]): Json[] {
  return Array.from({ length: int(r, 1, 4) }, () => {
    const k = r();
    if (k < 0.6) {
      const name = chance(r, 0.1) ? longToolName(r) : pick(r, TOOL_NAMES);
      known.push(name);
      const parameters = schemaOf(r) ?? { type: "object", properties: {} };
      return {
        type: "function",
        name,
        description: sentence(r, 1, 20),
        parameters,
        strict: chance(r, 0.3),
      };
    }
    if (k < 0.7) {
      known.push("apply_patch");
      return {
        type: "custom",
        name: "apply_patch",
        description: "Apply a patch",
        format: { type: "grammar", syntax: "lark", definition: "start: /.+/" },
      };
    }
    if (k < 0.78) {
      known.push("shell");
      return { type: "local_shell" };
    }
    if (k < 0.88) {
      return {
        type: "namespace",
        name: "mcp__docs",
        description: "docs server",
        tools: [
          {
            name: "search",
            description: "search docs",
            parameters: { type: "object", properties: { q: { type: "string" } } },
          },
          { name: "fetch_page", type: "custom", description: "fetch a page" },
        ],
      };
    }
    if (k < 0.93) return { type: "web_search" };
    if (k < 0.985) return { type: "image_generation" };
    return { type: "file_search", vector_store_ids: ["vs_1"] };
  });
}

// A Responses-API body as Codex, OpenCode and other Responses clients send it.
function responsesCase(r: Rng): RequestCase {
  const model = weighted(r, MODELS);
  const known: string[] = [];
  const body: Json = { model };
  if (chance(r, 0.5)) body.tools = responsesTools(r, known);
  body.input = chance(r, 0.25) ? textOf(r) : responsesInput(r, known);
  if (chance(r, 0.5)) body.instructions = sentence(r, 3, 40);
  const format = r();
  if (format < 0.15) {
    const schema = {
      type: "object",
      properties: { answer: { type: "string" } },
      required: ["answer"],
      additionalProperties: false,
    };
    body.text = {
      format: { type: "json_schema", name: "result", strict: true, schema },
      ...(chance(r, 0.3) ? { verbosity: "low" } : {}),
    };
  } else if (format < 0.22) {
    body.text = { format: { type: "json_object" } };
  } else if (format < 0.27) {
    body.text = { format: { type: "text" }, verbosity: "medium" };
  }
  if (chance(r, 0.4)) {
    const effort = pick(r, ["none", "minimal", "low", "medium", "high", "xhigh"]);
    body.reasoning = { effort, ...(chance(r, 0.5) ? { summary: "auto" } : {}) };
  }
  if (chance(r, 0.4)) body.max_output_tokens = pick(r, [16, 1000, 32000, 128000]);
  if (chance(r, 0.2)) body.temperature = pick(r, [0, 0.5, 1]);
  if (chance(r, 0.15)) body.top_p = 0.9;
  if (chance(r, 0.6)) body.stream = chance(r, 0.8);
  if (chance(r, 0.3)) body.store = chance(r, 0.5);
  if (chance(r, 0.2)) body.include = ["reasoning.encrypted_content"];
  if (chance(r, 0.15)) {
    body.tool_choice = pick(r, [
      "auto",
      "required",
      { type: "function", name: known[0] || "shell" },
    ]);
  }
  if (chance(r, 0.1)) body.parallel_tool_calls = false;
  if (chance(r, 0.1)) body.prompt_cache_key = `pck-${alnum(r, 10)}`;
  if (chance(r, 0.05)) body.truncation = "auto";
  if (chance(r, 0.03)) body.background = true;
  const { credentials, preCompressionBody } = credentialsOf(r);
  if (chance(r, 0.1)) {
    (credentials.providerSpecificData as Json).openaiStoreEnabled = true;
  }
  return { model, body, stream: chance(r, 0.7), credentials, preCompressionBody, env: {} };
}

// Kiro's answer frames, encoded as check-kiro-wire.mts does: prelude (total, headers length,
// CRC), string headers, payload, CRC. `extra` adds headers (an error frame's code and message).
const enc = new TextEncoder();
const frameKind = new WeakMap<Uint8Array, string>();
function frame(
  eventType: string,
  payload: unknown,
  messageType = "event",
  extra: Array<[string, string]> = []
): Uint8Array {
  const headerBytes: number[] = [];
  const headers: Array<[string, string]> = [
    [":message-type", messageType],
    [":content-type", "application/json"],
  ];
  headers.push(
    messageType === "exception" ? [":exception-type", eventType] : [":event-type", eventType]
  );
  headers.push(...extra);
  for (const [name, value] of headers) {
    const n = enc.encode(name);
    const v = enc.encode(value);
    headerBytes.push(n.length, ...n, 7, v.length >> 8, v.length & 0xff, ...v);
  }
  const body =
    typeof payload === "string" ? enc.encode(payload) : enc.encode(JSON.stringify(payload));
  const total = 12 + headerBytes.length + body.length + 4;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, total);
  view.setUint32(4, headerBytes.length);
  view.setUint32(8, crc32(out.slice(0, 8)));
  out.set(headerBytes, 12);
  out.set(body, 12 + headerBytes.length);
  view.setUint32(total - 4, crc32(out.slice(0, total - 4)));
  frameKind.set(out, messageType === "event" ? eventType : messageType);
  return out;
}
function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
// The answer body as eventStream() in check-kiro-wire.mts gives it, but cut into pieces of
// random size (byte by byte up to whole answers), so frames are split across network chunks.
function eventStream(bytes: Uint8Array, r: Rng): ReadableStream<Uint8Array> {
  let max = pick(r, [1, 3, 17, 64, 512, 1 << 20]);
  if (bytes.length > 3000) max = Math.max(max, 17);
  const pieces: Uint8Array[] = [];
  for (let at = 0; at < bytes.length;) {
    const size = int(r, 1, max);
    pieces.push(bytes.slice(at, at + size));
    at += size;
  }
  return new ReadableStream({
    start(c) {
      for (const p of pieces) c.enqueue(p);
      c.close();
    },
  });
}

const text = (content: string) => frame("assistantResponseEvent", { content });
const reasoning = (payload: unknown) => frame("reasoningContentEvent", payload);
const toolUse = (payload: unknown) => frame("toolUseEvent", payload);
const meta = (payload: Json) => frame("metadataEvent", payload);
const stopReason = (reason: string) => meta({ stopReason: reason });
const contextUsage = (percent: number) =>
  frame("contextUsageEvent", { contextUsagePercentage: percent });
const metering = () =>
  frame("meteringEvent", { unit: "credit", unitPlural: "credits", usage: 0.12 });
const exception = (type: string, payload: unknown) => frame(type, payload, "exception");
const closing = (reason = "END_TURN", percent = 2.5) => [
  stopReason(reason),
  contextUsage(percent),
  metering(),
];
const REFUSAL_NOTE =
  "The selected model cannot continue this conversation. Please select a different model.";
// Kiro's refusal: no content, a metadataEvent CONTENT_FILTERED with stopDetails.refusal.
const refusal = (category: string) =>
  meta({
    stopDetails: { refusal: { category, explanation: REFUSAL_NOTE } },
    stopReason: "CONTENT_FILTERED",
  });
const SIG = `TESTSIG${"x".repeat(700)}`;
const digits = (n: number) => Array.from({ length: n }, () => text("0123456789"));

// Scripted Kiro answers (model claude-sonnet-5 unless named). `thinking` is the executor's
// thinkingExpected (the request carried the thinking directive), `limits` the client's stop
// sequences and max_tokens, `cut` bytes missing at the end of the stream.
type Scripted = {
  label: string;
  frames: Uint8Array[];
  model?: string;
  thinking?: boolean;
  limits?: Limits;
  cut?: number;
};
const scripted: Scripted[] = [
  // Text and the closing frames.
  { label: "text in pieces", frames: [text("Hello"), text(", world"), text("!"), ...closing()] },
  {
    label: "text with escapes and unicode",
    frames: [text('naïve 🙂 "quoted" \\ back\nslash \u2028 <b>&amp;</b>'), ...closing()],
  },
  {
    label: "empty content frames",
    frames: [text(""), frame("assistantResponseEvent", {}), text("after"), ...closing()],
  },
  { label: "text, then only the stop reason", frames: [text("short"), stopReason("END_TURN")] },
  { label: "text, then only context usage", frames: [text("short"), contextUsage(3)] },
  { label: "text, then only metering", frames: [text("short"), metering()] },
  { label: "text cut off before any closing frame", frames: [text("half an ans"), text("wer")] },
  { label: "no frames at all", frames: [] },
  { label: "the last frame cut in the middle", frames: [text("whole"), text("cut frame")], cut: 9 },
  {
    label: "a long answer",
    frames: [
      ...Array.from({ length: 60 }, (_, i) => text(`Line ${i}: ${"lorem ipsum ".repeat(30)}\n`)),
      ...closing("END_TURN", 6),
    ],
  },
  // Reasoning frames.
  {
    label: "reasoning, signature, answer",
    frames: [
      reasoning({ text: "plan: read the file, " }),
      reasoning({ text: "then edit it" }),
      reasoning({ signature: SIG }),
      text("Done."),
      ...closing(),
    ],
  },
  {
    label: "reasoningText objects in both cases",
    frames: [
      reasoning({ reasoningText: { Text: "upper " } }),
      reasoning({ reasoningText: { text: "lower", signature: "SIG-IN-OBJECT" } }),
      text("answer"),
      ...closing(),
    ],
  },
  {
    label: "reasoningText as a string",
    frames: [reasoning({ reasoningText: "plain reasoning" }), text("answer"), ...closing()],
  },
  {
    label: "reasoningText on an answer frame",
    frames: [
      frame("assistantResponseEvent", { reasoningText: { text: "hidden" }, content: "not shown" }),
      text("shown"),
      ...closing(),
    ],
  },
  {
    label: "a signature before any reasoning",
    frames: [reasoning({ signature: SIG }), text("answer"), ...closing()],
  },
  {
    label: "redacted reasoning",
    frames: [reasoning({ redactedContent: "RW5jcnlwdGVkIHRoaW5raW5n" }), text("ok"), ...closing()],
  },
  {
    label: "reasoning text and signature in one frame",
    frames: [
      reasoning({ text: "short plan", signature: "SIG-ONE-FRAME" }),
      text("ok"),
      ...closing(),
    ],
  },
  {
    label: "redacted reasoning after reasoning text",
    frames: [
      reasoning({ text: "visible" }),
      reasoning({ redactedContent: "UkVEQUNURUQ=" }),
      text("ok"),
      ...closing(),
    ],
  },
  {
    label: "fields of the wrong type",
    frames: [
      frame("assistantResponseEvent", { content: 5 }),
      text("fine"),
      frame("contextUsageEvent", { contextUsagePercentage: "7" }),
      meta({ stopReason: 3 }),
      stopReason("END_TURN"),
    ],
  },
  { label: "reasoning, then the stream ends", frames: [reasoning({ text: "thinking..." })] },
  {
    label: "reasoning, then a refusal",
    model: "claude-opus-5.5",
    frames: [reasoning({ text: "hmm" }), refusal("REASONING_EXTRACTION"), contextUsage(4.9)],
  },
  // Inline <thinking> text (with the thinking directive the model writes its reasoning inline).
  {
    label: "inline thinking",
    thinking: true,
    frames: [text("<thinking>plan the work</thinking>\n\nThe answer."), ...closing()],
  },
  {
    label: "inline thinking split over frames",
    thinking: true,
    frames: [
      text("<thin"),
      text("king>step one"),
      text(" and two</thi"),
      text("nking>Final"),
      text(" text."),
      ...closing(),
    ],
  },
  {
    label: "inline thinking never closed",
    thinking: true,
    frames: [text("<thinking>still going"), ...closing()],
  },
  { label: "a tag start at the very end", thinking: true, frames: [text("Answer <thi")] },
  {
    label: "inline thinking tags without thinkingExpected",
    frames: [text("<thinking>plan the work</thinking>\n\nThe answer."), ...closing()],
  },
  {
    label: "inline thinking with a stop sequence",
    thinking: true,
    limits: { stop: ["</answer>"] },
    frames: [
      text("<thinking>a </answer> inside</thinking><answer>yes</answer> more"),
      ...closing(),
    ],
  },
  {
    label: "inline thinking with max_tokens",
    thinking: true,
    limits: { maxTokens: 4 },
    frames: [
      text("<thinking>reasoning that is not counted</thinking>"),
      ...digits(2),
      ...closing(),
    ],
  },
  {
    label: "native reasoning and inline thinking",
    thinking: true,
    frames: [
      reasoning({ text: "native" }),
      text("<thinking>inline</thinking>visible"),
      ...closing(),
    ],
  },
  // Tool calls.
  {
    label: "tool call in string fragments",
    frames: [
      toolUse({ toolUseId: "tooluse_1", name: "Bash", input: '{"comm' }),
      toolUse({ toolUseId: "tooluse_1", name: "Bash", input: 'and":"ls -la"}' }),
      toolUse({ toolUseId: "tooluse_1", name: "Bash", stop: true }),
      ...closing("TOOL_USE"),
    ],
  },
  {
    label: "tool call as growing objects",
    frames: [
      toolUse({ toolUseId: "tooluse_2", name: "Read", input: { file_path: "/a" } }),
      toolUse({ toolUseId: "tooluse_2", name: "Read", input: { file_path: "/a/b.txt" } }),
      toolUse({
        toolUseId: "tooluse_2",
        name: "Read",
        input: { file_path: "/a/b.txt", limit: 20 },
        stop: true,
      }),
      ...closing("TOOL_USE"),
    ],
  },
  {
    label: "growing objects flushed at messageStopEvent",
    frames: [
      toolUse({ toolUseId: "tooluse_3", name: "Edit", input: { path: "x" } }),
      frame("messageStopEvent", {}),
      toolUse({ toolUseId: "tooluse_3", name: "Edit", input: { path: "x", text: "y" } }),
      ...closing("TOOL_USE"),
    ],
  },
  {
    label: "several tool calls interleaved",
    frames: [
      text("Running three things."),
      toolUse({ toolUseId: "t_a", name: "Bash", input: '{"command":' }),
      toolUse({ toolUseId: "t_b", name: "Read", input: { file_path: "README.md" } }),
      toolUse({ toolUseId: "t_a", name: "Bash", input: '"pwd"}' }),
      toolUse({ toolUseId: "t_c", name: "TodoWrite" }),
      toolUse({ toolUseId: "t_b", name: "Read", input: { file_path: "README.md", offset: 3 } }),
      ...closing("TOOL_USE"),
    ],
  },
  {
    label: "tool calls without input",
    frames: [
      toolUse({ toolUseId: "t_e1", name: "ListFiles" }),
      toolUse({ toolUseId: "t_e1", name: "ListFiles", stop: true }),
      toolUse({ toolUseId: "t_e2", name: "Status", input: "" }),
      ...closing("TOOL_USE"),
    ],
  },
  {
    label: "tool calls without ids",
    frames: [
      toolUse({ name: "Bash", input: '{"command":"ls"}' }),
      toolUse({ name: "Read", input: { file_path: "a" } }),
      ...closing("TOOL_USE"),
    ],
  },
  {
    label: "a tool use frame with a list of calls",
    frames: [
      toolUse([
        { toolUseId: "t_l1", name: "A", input: "{}" },
        { toolUseId: "t_l2", name: "B", input: { x: 1 } },
      ]),
      ...closing("TOOL_USE"),
    ],
  },
  {
    label: "text, tool call, text",
    frames: [
      text("Before. "),
      toolUse({ toolUseId: "t_m", name: "Bash", input: '{"command":"date"}' }),
      text("After."),
      ...closing("TOOL_USE"),
    ],
  },
  {
    label: "a client tool named tool_call",
    frames: [
      toolUse({ toolUseId: "w1", name: "tool_call", input: '{"query":"x"}' }),
      stopReason("TOOL_USE"),
    ],
  },
  {
    label: "string, then object input for one call",
    frames: [
      toolUse({ toolUseId: "t_mix", name: "Write", input: '{"path":"a"' }),
      toolUse({ toolUseId: "t_mix", name: "Write", input: { path: "a", content: "b" } }),
      ...closing("TOOL_USE"),
    ],
  },
  {
    label: "a tool call without a name",
    frames: [toolUse({ toolUseId: "t_noname", input: '{"a":1}' }), ...closing("TOOL_USE")],
  },
  {
    label: "a tool call cut off",
    frames: [toolUse({ toolUseId: "t_cut", name: "Bash", input: '{"command":"l' })],
  },
  // Refusals and Kiro's stop reasons.
  {
    label: "refusal before any content",
    model: "claude-opus-5.5",
    frames: [refusal("CYBER"), contextUsage(4.9)],
  },
  {
    label: "refusal after some text",
    model: "claude-opus-5.5",
    frames: [text("I started, "), refusal("CYBER"), contextUsage(4.9), metering()],
  },
  {
    label: "guardrail stop",
    frames: [text("partial"), stopReason("GUARDRAIL_INTERVENED"), contextUsage(1)],
  },
  {
    label: "refusal details without a stop reason",
    frames: [
      meta({
        stopDetails: { refusal: { category: "REASONING_EXTRACTION", explanation: REFUSAL_NOTE } },
      }),
      contextUsage(2),
    ],
  },
  {
    label: "refusal with a tool call",
    frames: [toolUse({ toolUseId: "t_r", name: "Bash", input: "{}" }), refusal("CYBER")],
  },
  {
    label: "Kiro's own MAX_TOKENS stop",
    frames: [text("a long answer"), ...closing("MAX_TOKENS")],
  },
  {
    label: "stop reason in lower case",
    frames: [text("ok"), stopReason("end_turn"), contextUsage(1)],
  },
  {
    label: "an unknown stop reason",
    frames: [text("ok"), stopReason("WHATEVER"), contextUsage(1)],
  },
  {
    label: "MAX_OUTPUT_TOKENS, then LENGTH",
    frames: [text("a"), stopReason("MAX_OUTPUT_TOKENS"), stopReason("LENGTH"), contextUsage(1)],
  },
  // The client's stop sequences (Kiro has none: the executor cuts the text).
  {
    label: "stop sequence in its own frame",
    limits: { stop: ["</block>"] },
    frames: [text("<block>no"), text("</block>"), text(" and more text"), ...closing()],
  },
  {
    label: "stop sequence split over two frames",
    limits: { stop: ["</severity>"] },
    frames: [text("<severity>7</sev"), text("erity> trailing"), ...closing()],
  },
  {
    label: "the earliest of several stop sequences",
    limits: { stop: ["STOP", "</x>"] },
    frames: [text("one </x> two STOP three"), ...closing()],
  },
  {
    label: "a held-back start that is no stop sequence",
    limits: { stop: ["</block>"] },
    frames: [text("a < b and </bl"), text("ah, nothing"), ...closing()],
  },
  {
    label: "a held-back tail at the end",
    limits: { stop: ["</block>"] },
    frames: [text("ends with </blo"), ...closing()],
  },
  {
    label: "a held-back tail when the stream is cut off",
    limits: { stop: ["</block>"] },
    frames: [text("ends with </blo")],
  },
  {
    label: "frames after a stop sequence until the 2.5-second limit",
    limits: { stop: ["</a>"] },
    frames: [
      text("x</a>"),
      ...Array.from({ length: 6 }, (_, i) => text(`after ${i}`)),
      ...closing(),
    ],
  },
  {
    label: "context usage right after a stop sequence",
    limits: { stop: ["END"] },
    frames: [text("abc END def"), contextUsage(2), metering()],
  },
  {
    label: "a stop sequence, then the stop reason",
    limits: { stop: ["\n\n"] },
    frames: [text("para one\n\npara two"), stopReason("END_TURN"), contextUsage(2)],
  },
  {
    label: "a stop sequence inside reasoning does not count",
    limits: { stop: ["</block>"], maxTokens: 5 },
    frames: [
      reasoning({ text: "the stop text </block> inside thinking does not count" }),
      text("<block>yes"),
      text("</block>"),
      stopReason("END_TURN"),
    ],
  },
  {
    label: "a stop sequence in a code frame",
    limits: { stop: ["#end"] },
    frames: [frame("codeEvent", { content: "print(1)\n#end\nprint(2)" }), ...closing()],
  },
  // The client's max_tokens (characters per token: 2.5 on Claude 5.x, 3.3 on 4.5, 4 otherwise).
  {
    label: "max_tokens 5 on Sonnet 5",
    limits: { maxTokens: 5 },
    frames: [...digits(3), ...closing()],
  },
  {
    label: "max_tokens 5 on DeepSeek",
    model: "deepseek-3.2",
    limits: { maxTokens: 5 },
    frames: [...digits(3), ...closing()],
  },
  {
    label: "max_tokens 3 on Sonnet 4.5",
    model: "claude-sonnet-4.5",
    limits: { maxTokens: 3 },
    frames: [text("abcdefghijklmnopqrstuvwxyz"), ...closing()],
  },
  {
    label: "max_tokens exactly reached",
    limits: { maxTokens: 4 },
    frames: [...digits(1), ...closing()],
  },
  {
    label: "max_tokens not reached",
    limits: { maxTokens: 1000 },
    frames: [text("short answer"), ...closing()],
  },
  {
    label: "max_tokens before the stop sequence",
    limits: { stop: ["</block>"], maxTokens: 2 },
    frames: [text("0123456789</block>"), ...closing()],
  },
  {
    label: "max_tokens cut, then tool calls",
    limits: { maxTokens: 2 },
    frames: [
      ...digits(1),
      toolUse({ toolUseId: "t_after1", name: "Bash", input: "{}" }),
      toolUse({ toolUseId: "t_after2", name: "Bash", input: "{}" }),
      toolUse({ toolUseId: "t_after3", name: "Bash", input: "{}" }),
      ...closing("TOOL_USE"),
    ],
  },
  {
    label: "limits and a tool call",
    limits: { stop: ["never"], maxTokens: 64000 },
    frames: [
      text("calling"),
      toolUse({ toolUseId: "t1", name: "Bash", input: '{"command":"ls"}' }),
      ...closing("TOOL_USE"),
    ],
  },
  // EventStream exceptions.
  {
    label: "exception after content",
    frames: [
      text("Partial answer"),
      exception("InternalServerException", { message: "Encountered unexpectedly high load" }),
    ],
  },
  {
    label: "throttling after reasoning",
    frames: [
      reasoning({ text: "half a thought" }),
      exception("ThrottlingException", { message: "Too many requests" }),
    ],
  },
  {
    label: "capacity exception mid-answer",
    frames: [
      text("some"),
      exception("ThrottlingException", { message: "busy", reason: "INSUFFICIENT_MODEL_CAPACITY" }),
    ],
  },
  {
    label: "validation exception first",
    frames: [exception("ValidationException", { message: "Improperly formed request." })],
  },
  {
    label: "access denied exception",
    frames: [text("x"), exception("AccessDeniedException", { message: "denied" })],
  },
  {
    label: "exception without a message",
    frames: [text("x"), exception("ServiceQuotaExceededException", {})],
  },
  {
    label: "error frame with an error code",
    frames: [
      text("x"),
      frame("", { note: "no message" }, "error", [
        [":error-code", "ServiceUnavailable"],
        [":error-message", "Service unavailable, try later"],
      ]),
    ],
  },
  {
    label: "exception after the stop reason",
    frames: [
      text("done"),
      stopReason("END_TURN"),
      exception("InternalServerException", { message: "late" }),
      contextUsage(1),
    ],
  },
  {
    label: "exception after a stop-sequence cut",
    limits: { stop: ["!"] },
    frames: [text("hi! there"), exception("InternalServerException", { message: "late" })],
  },
  // Usage frames.
  {
    label: "metricsEvent counts",
    frames: [
      text("hi"),
      frame("metricsEvent", {
        inputTokens: 1200,
        outputTokens: 34,
        cacheReadTokens: 800,
        cacheCreationTokens: 100,
      }),
      ...closing(),
    ],
  },
  {
    label: "nested metricsEvent without output",
    frames: [
      text("hello there"),
      frame("metricsEvent", { metricsEvent: { inputTokens: 5 } }),
      ...closing(),
    ],
  },
  {
    label: "metadataEvent usage only",
    frames: [
      text("cached reply"),
      meta({
        stopReason: "END_TURN",
        usage: {
          inputTokens: 12,
          outputTokens: 3,
          cacheReadInputTokens: 2048,
          cacheWriteInputTokens: 512,
        },
      }),
    ],
  },
  {
    label: "nested metadataEvent usage in snake case",
    frames: [
      text("reply"),
      meta({
        metadataEvent: {
          usage: { prompt_tokens: 9, completion_tokens: 4, cache_read_input_tokens: 7 },
        },
      }),
      stopReason("END_TURN"),
    ],
  },
  {
    label: "context usage and metadataEvent usage",
    frames: [
      text("cached reply"),
      contextUsage(10),
      meta({ stopReason: "END_TURN", usage: { inputTokens: 12, outputTokens: 3 } }),
    ],
  },
  { label: "context usage zero", frames: [text("x"), contextUsage(0), stopReason("END_TURN")] },
  {
    label: "usage on Opus 5.5",
    model: "claude-opus-5.5",
    frames: [text("x".repeat(2500)), ...closing("END_TURN", 3.7)],
  },
  {
    label: "usage on GPT-5.6",
    model: "gpt-5.6-sol",
    frames: [text("abc".repeat(100)), ...closing("END_TURN", 0.4)],
  },
  {
    label: "usage on Haiku 5.5 with reasoning",
    model: "claude-haiku-5.5",
    frames: [
      reasoning({ text: "r".repeat(300) }),
      text("t".repeat(700)),
      ...closing("END_TURN", 1.2),
    ],
  },
  // Other frames.
  {
    label: "code frames",
    frames: [
      frame("codeEvent", { content: "const a = 1;\n" }),
      frame("codeEvent", { content: "" }),
      text("explained"),
      ...closing(),
    ],
  },
  {
    label: "unknown and broken frames",
    frames: [
      frame("messageMetadataEvent", { conversationId: "c1", utteranceId: "u1" }),
      frame("followupPromptEvent", { followupPrompt: { content: "next?" } }),
      frame("assistantResponseEvent", "{not json"),
      frame("supplementaryWebLinksEvent", { supplementaryWebLinks: [] }),
      text("still fine"),
      ...closing(),
    ],
  },
  {
    label: "messageStopEvent as the only closing frame",
    frames: [text("x"), frame("messageStopEvent", {})],
  },
];

// Frames for the random answers: those of the scripted answers (at most eight of each, so the
// long answer does not crowd out the rest), and the closing ones apart.
const CLOSING_KINDS = new Set([
  "metadataEvent",
  "contextUsageEvent",
  "meteringEvent",
  "messageStopEvent",
  "metricsEvent",
]);
const framePool: Uint8Array[] = [];
const closingPool: Uint8Array[] = [];
{
  const seen = new Set<string>();
  for (const s of scripted) {
    for (const f of s.frames.slice(0, 8)) {
      const key = Buffer.from(f).toString("base64");
      if (seen.has(key)) continue;
      seen.add(key);
      framePool.push(f);
      if (CLOSING_KINDS.has(frameKind.get(f) || "")) closingPool.push(f);
    }
  }
}
const ANSWER_MODELS = [
  "claude-sonnet-5",
  "claude-opus-5.5",
  "claude-sonnet-4.5",
  "claude-haiku-5.5",
  "claude-sonnet-4.6",
  "deepseek-3.2",
  "gpt-5.6-sol",
];
const RANDOM_STOPS = ["</block>", "END", "\n\n", "STOP", "</sev", "erity>", "o", "!", "</answer>"];

// execute(): canned Kiro answers, one per fetch in order (as run() in check-kiro-refusal.mts).
type Canned = {
  status?: number;
  bytes?: Uint8Array;
  body?: string;
  headers?: Record<string, string>;
};
const answer = (words: string, reason = "END_TURN") => ({
  bytes: concat([
    reasoning({ text: "thinking about it" }),
    reasoning({ signature: SIG }),
    text(words.slice(0, 5)),
    text(words.slice(5)),
    ...closing(reason, 1.5),
  ]),
});
const refused = (category: string) => ({ bytes: concat([refusal(category), contextUsage(4.9)]) });
const httpError = (
  status: number,
  payload: unknown,
  headers: Record<string, string> = {}
): Canned => ({
  status,
  body: JSON.stringify(payload),
  headers: {
    "content-type": "application/json",
    "x-amzn-requestid": "fake-request-id",
    ...headers,
  },
});
const ACCOUNT = {
  accessToken: "fake-access-token",
  providerSpecificData: { profileArn: US_PROFILE, authMethod: "builder-id" },
};
const BASH = {
  type: "function",
  function: {
    name: "Bash",
    description: "Run a command",
    parameters: {
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
    },
  },
};
const ask = (question: string, extra: Json = {}): Json => ({
  messages: [
    { role: "system", content: "You are a coding agent." },
    { role: "user", content: question },
  ],
  tools: [BASH],
  ...extra,
});
const plain = (question: string, extra: Json = {}): Json => ({
  messages: [{ role: "user", content: question }],
  ...extra,
});
// A helper prompt (over 4 KB, no tools, no history) that the model refuses: the executor then
// remembers it and asks the fallback model directly the next time.
const helper = (variant: string, action: string): Json => ({
  messages: [
    {
      role: "system",
      content: `Helper ${variant}. ${"You are a reviewer of agent actions. ".repeat(130)}`,
    },
    { role: "user", content: action },
  ],
});

type Scenario = {
  label: string;
  model: string;
  credentials?: Json;
  env?: Record<string, string>;
  stream?: boolean;
  calls: Array<{ request: Json; canned: Canned[] }>;
};
const scenarios = (variant: string): Scenario[] => [
  {
    label: "normal answer",
    model: "claude-sonnet-5",
    calls: [{ request: ask("list the files"), canned: [answer("Here are the files.")] }],
  },
  {
    label: "normal answer, stream off",
    model: "claude-sonnet-5",
    stream: false,
    calls: [{ request: ask("list the files"), canned: [answer("Here are the files.")] }],
  },
  {
    label: "tool call with stop and max_tokens",
    model: "claude-opus-5.5",
    calls: [
      {
        request: ask("run ls", { stop: ["</done>"], max_tokens: 300 }),
        canned: [
          {
            bytes: concat([
              text("Let me run it. "),
              toolUse({ toolUseId: "tooluse_x1", name: "Bash", input: '{"command":' }),
              toolUse({ toolUseId: "tooluse_x1", name: "Bash", input: '"ls"}' }),
              ...closing("TOOL_USE"),
            ]),
          },
        ],
      },
    ],
  },
  {
    label: "refusal, the fallback model answers",
    model: "claude-opus-5.5",
    calls: [
      {
        request: plain("check this command"),
        canned: [refused("CYBER"), answer("<block>no</block>")],
      },
    ],
  },
  {
    label: "refusal, no fallback model",
    model: "claude-haiku-5.5",
    calls: [{ request: plain("check this command"), canned: [refused("CYBER")] }],
  },
  {
    label: "refusal, the fallback cannot be asked",
    model: "claude-opus-5.5",
    calls: [
      {
        request: plain("check this command"),
        canned: [
          refused("CYBER"),
          httpError(402, {
            message: "You have reached the limit.",
            reason: "MONTHLY_REQUEST_COUNT",
          }),
        ],
      },
    ],
  },
  {
    label: "refusal after thinking, asked again without the directive",
    model: "claude-opus-5.5",
    calls: [
      {
        request: plain("solve it", { reasoning_effort: "high" }),
        canned: [
          {
            bytes: concat([
              reasoning({ text: "hmm" }),
              refusal("REASONING_EXTRACTION"),
              contextUsage(3),
            ]),
          },
          answer("Solved it."),
        ],
      },
    ],
  },
  {
    label: "refused helper prompt, then the fallback model directly",
    model: "claude-opus-5.5",
    calls: [
      {
        request: helper(variant, "action one"),
        canned: [refused("REASONING_EXTRACTION"), answer("<block>no</block>")],
      },
      { request: helper(variant, "action two"), canned: [answer("<block>yes</block>")] },
      // The remembered fallback cannot be asked: forgotten, and the model itself is asked.
      {
        request: helper(variant, "action three"),
        canned: [
          httpError(402, { message: "You have reached the limit." }),
          answer("<block>no</block>"),
        ],
      },
    ],
  },
  {
    label: "refusal fallback switched off",
    model: "claude-opus-5.5",
    env: { TROUTEAI_KIRO_REFUSAL_FALLBACK: "0" },
    calls: [{ request: plain("check this command"), canned: [refused("CYBER"), answer("never")] }],
  },
  {
    label: "400 input is too long",
    model: "claude-sonnet-5",
    calls: [
      {
        request: ask("summarize everything"),
        canned: [
          httpError(400, {
            message: "Input is too long.",
            reason: "CONTENT_LENGTH_EXCEEDS_THRESHOLD",
          }),
        ],
      },
    ],
  },
  {
    label: "429 with retry-after",
    model: "claude-sonnet-5",
    calls: [
      {
        request: ask("again"),
        canned: [
          httpError(
            429,
            { message: "Too many requests, please wait before trying again.", reason: null },
            { "retry-after": "17" }
          ),
        ],
      },
    ],
  },
  {
    label: "429 model capacity",
    model: "claude-sonnet-5",
    calls: [
      {
        request: ask("again"),
        canned: [
          httpError(
            429,
            {
              message: "I am experiencing high traffic, please try again shortly.",
              reason: "INSUFFICIENT_MODEL_CAPACITY",
            },
            { "retry-after": "3" }
          ),
        ],
      },
    ],
  },
  {
    label: "500",
    model: "claude-sonnet-5",
    calls: [
      {
        request: ask("again"),
        canned: [
          httpError(500, {
            message:
              "Encountered an unexpected error when processing the request, please try again.",
          }),
        ],
      },
    ],
  },
  {
    label: "403",
    model: "claude-sonnet-5",
    calls: [
      {
        request: ask("again"),
        canned: [
          httpError(403, {
            message: "The bearer token included in the request is invalid.",
            reason: null,
          }),
        ],
      },
    ],
  },
  {
    label: "400 signature invalid, sent again without the earlier thinking",
    model: "claude-sonnet-5",
    calls: [
      {
        request: {
          messages: [
            { role: "user", content: "fix it" },
            {
              role: "assistant",
              content: "Reading the file.",
              reasoning_content: "plan",
              reasoning_signature: "SIGNATURE-FROM-ANOTHER-PROVIDER",
              tool_calls: [
                {
                  id: "call_read1",
                  type: "function",
                  function: { name: "Bash", arguments: '{"command":"cat a"}' },
                },
              ],
            },
            { role: "tool", tool_call_id: "call_read1", content: "file text" },
          ],
          tools: [BASH],
        },
        canned: [
          httpError(400, {
            message: "messages.1.content.0: Invalid `signature` in `thinking` block",
            reason: "THINKING_SIGNATURE_INVALID",
          }),
          answer("Fixed it now."),
        ],
      },
    ],
  },
  {
    label: "exception before any content",
    model: "claude-sonnet-5",
    calls: [
      {
        request: ask("again"),
        canned: [{ bytes: exception("ThrottlingException", { message: "Too many requests" }) }],
      },
    ],
  },
  {
    label: "empty answer stream",
    model: "claude-sonnet-5",
    calls: [{ request: ask("again"), canned: [{ bytes: new Uint8Array(0) }] }],
  },
  {
    label: "exception in the middle of the answer",
    model: "claude-sonnet-5",
    calls: [
      {
        request: ask("explain"),
        canned: [
          {
            bytes: concat([
              text("Partial answer"),
              exception("InternalServerException", {
                message: "Encountered unexpectedly high load",
              }),
            ]),
          },
        ],
      },
    ],
  },
  {
    label: "answer cut off",
    model: "claude-sonnet-5",
    calls: [{ request: ask("explain"), canned: [{ bytes: text("half an answ") }] }],
  },
  {
    label: "api-key account in eu-central-1",
    model: "claude-sonnet-5",
    credentials: {
      apiKey: "fake-kiro-api-key",
      providerSpecificData: { authMethod: "api_key", profileArn: EU_PROFILE },
    },
    calls: [{ request: ask("list the files"), canned: [answer("Here are the files.")] }],
  },
  {
    label: "inline thinking for a request with the thinking directive",
    model: "claude-sonnet-5",
    calls: [
      {
        request: ask("plan it", { reasoning_effort: "medium" }),
        canned: [
          {
            bytes: concat([
              text("<thinking>first the plan"),
              text("</thinking>The plan."),
              ...closing(),
            ]),
          },
        ],
      },
    ],
  },
  {
    label: "inline thinking, then a refusal, asked again without the directive",
    model: "claude-opus-5.5",
    calls: [
      {
        request: plain("solve it", { reasoning_effort: "max" }),
        canned: [
          {
            bytes: concat([
              text("<thinking>hmm"),
              text("</thinking>"),
              refusal("REASONING_EXTRACTION"),
            ]),
          },
          refused("REASONING_EXTRACTION"),
          answer("From the fallback."),
        ],
      },
    ],
  },
  {
    label: "400 signature invalid without earlier thinking is not retried",
    model: "claude-sonnet-5",
    calls: [
      {
        request: ask("again"),
        canned: [
          httpError(400, {
            message: "Invalid `signature` in `thinking` block",
            reason: "THINKING_SIGNATURE_INVALID",
          }),
          answer("never"),
        ],
      },
    ],
  },
  {
    label: "capacity exception before any content",
    model: "claude-sonnet-5",
    calls: [
      {
        request: ask("again"),
        canned: [
          {
            bytes: exception("ThrottlingException", {
              message: "busy",
              reason: "INSUFFICIENT_MODEL_CAPACITY",
            }),
          },
        ],
      },
    ],
  },
  {
    label: "refusal, the fallback model refuses too",
    model: "claude-sonnet-5.5",
    calls: [{ request: plain("check this command"), canned: [refused("CYBER"), refused("CYBER")] }],
  },
];
const SILENT_LOG = { debug() {}, info() {}, warn() {}, error() {} };
const realFetch = globalThis.fetch;

// One call under test from the clock's start; a thrown error is an output too.
function errorText(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}
function attempt(run: () => unknown): string {
  resetClock();
  try {
    return JSON.stringify(run());
  } catch (error) {
    return `throws ${errorText(error)}`;
  }
}
async function withEnv<T>(env: Record<string, string> | undefined, run: () => Promise<T> | T) {
  const saved = new Map<string, string | undefined>();
  for (const [name, value] of Object.entries(env || {})) {
    saved.set(name, process.env[name]);
    process.env[name] = value;
  }
  try {
    return await run();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

// The OpenAI SSE the executor writes for one Kiro answer.
async function sseOf(
  bytes: Uint8Array,
  r: Rng,
  model: string,
  thinking: boolean,
  limits: Limits | null
) {
  resetClock();
  try {
    const upstream = new Response(eventStream(bytes, r), { status: 200 });
    const sse = new KiroExecutor().transformEventStreamToSSE(upstream, model, {
      thinkingExpected: thinking,
      limits,
    });
    return await sse.text();
  } catch (error) {
    return `throws ${errorText(error)}`;
  }
}

// One execute() call with fetch answering from `canned`: what was sent to Kiro (URL, method,
// headers, body) and what the client gets (status, the headers that matter, the body text).
async function executeOnce(r: Rng, input: Json, canned: Canned[]): Promise<Json> {
  const sent: Json[] = [];
  let next = 0;
  globalThis.fetch = (async (
    url: unknown,
    init?: { method?: string; headers?: unknown; body?: unknown }
  ) => {
    sent.push({
      url: String(url),
      method: init?.method,
      headers: sentHeaders(init?.headers),
      body: String(init?.body ?? ""),
    });
    const c = canned[Math.min(next++, canned.length - 1)];
    const body = c.bytes ? eventStream(c.bytes, r) : (c.body ?? "");
    return new Response(body, { status: c.status ?? 200, headers: c.headers });
  }) as typeof fetch;
  try {
    const result = (await new KiroExecutor().execute({ ...input, log: SILENT_LOG } as never)) as {
      response: Response;
      url: string;
      transformedBody: unknown;
    };
    const res = result.response;
    return {
      status: res.status,
      contentType: res.headers.get("content-type"),
      retryAfter: res.headers.get("retry-after"),
      answeringModel: res.headers.get("x-trouteai-answering-model"),
      body: await res.text(),
      url: result.url,
      transformedBody: result.transformedBody,
      sent,
    };
  } catch (error) {
    return { throws: errorText(error), sent };
  } finally {
    globalThis.fetch = realFetch;
  }
}

// Every case is hashed as it runs. Without WRITE_GOLDEN the hash is compared with the golden
// file at once, and the output of the first case of a group that differs is kept for the report.
const GROUPS = [
  "requests",
  "responses-api requests",
  "scripted answers",
  "random answers",
  "execute",
] as const;
type Group = (typeof GROUPS)[number];
const writeTo = process.env.WRITE_GOLDEN;
const goldenPath = join(dirname(fileURLToPath(import.meta.url)), "kiro-openai-golden.json");
let golden: Record<string, string> = {};
if (!writeTo) {
  try {
    golden = JSON.parse(readFileSync(goldenPath, "utf8"));
  } catch (error) {
    check("golden file", false, `${goldenPath} cannot be read: ${errorText(error)}`);
    process.exit(1);
  }
}
const hashes: Record<string, string> = {};
const results = new Map<Group, { total: number; differ: string[]; firstOutput: string }>(
  GROUPS.map((group) => [group, { total: 0, differ: [], firstOutput: "" }])
);
function record(group: Group, label: string, output: string): void {
  const name = `${group}/${label}`;
  if (name in hashes) throw new Error(`two cases are named ${name}`);
  const hash = createHash("sha256").update(output).digest("hex");
  hashes[name] = hash;
  const result = results.get(group) as { total: number; differ: string[]; firstOutput: string };
  result.total++;
  if (!writeTo && golden[name] !== hash) {
    if (result.differ.length === 0) result.firstOutput = output;
    result.differ.push(name);
  }
}

globalThis.Date = CheckDate as DateConstructor;
try {
  // OpenAI chat bodies, through the builder alone and through translateRequest as chatCore calls
  // it (which also fills in tool call ids, fixes missing tool results and maps developer roles).
  for (let i = 1; i <= 2000; i++) {
    const label = String(i).padStart(4, "0");
    const c = chatCase(seeded(`requests/${label}`));
    const output = await withEnv(c.env, () => {
      const credentials = c.preCompressionBody
        ? { ...c.credentials, _preCompressionBody: c.preCompressionBody }
        : c.credentials;
      const built = attempt(() =>
        buildKiroPayload(c.model, structuredClone(c.body), c.stream, structuredClone(credentials))
      );
      const options = c.preCompressionBody
        ? { preCompressionBody: structuredClone(c.preCompressionBody) }
        : undefined;
      const translated = attempt(() =>
        translateRequest(
          "openai",
          "kiro",
          c.model,
          { model: c.model, ...structuredClone(c.body) },
          c.stream,
          structuredClone(c.credentials),
          "kiro",
          null,
          options
        )
      );
      return `buildKiroPayload ${built}\ntranslateRequest ${normalizeGeneratedCallIds(translated)}`;
    });
    record("requests", label, output);
  }

  // Responses-API bodies (/v1/responses, Codex, OpenCode).
  for (let i = 1; i <= 200; i++) {
    const label = String(i).padStart(3, "0");
    const c = responsesCase(seeded(`responses-api requests/${label}`));
    const options = c.preCompressionBody
      ? { preCompressionBody: structuredClone(c.preCompressionBody) }
      : undefined;
    const translated = attempt(() =>
      translateRequest(
        "openai-responses",
        "kiro",
        c.model,
        structuredClone(c.body),
        c.stream,
        structuredClone(c.credentials),
        "kiro",
        null,
        options
      )
    );
    record("responses-api requests", label, `translateRequest ${translated}`);
  }

  // The scripted Kiro answers.
  for (const [i, s] of scripted.entries()) {
    const label = `${String(i + 1).padStart(2, "0")} ${s.label}`;
    let bytes = concat(s.frames);
    if (s.cut) bytes = bytes.slice(0, bytes.length - s.cut);
    const r = seeded(`scripted answers/${label}`);
    const model = s.model || "claude-sonnet-5";
    record("scripted answers", label, await sseOf(bytes, r, model, !!s.thinking, s.limits || null));
  }

  // Random answers from the scripted answers' frames, with random options, sometimes cut off.
  for (let i = 1; i <= 300; i++) {
    const label = String(i).padStart(3, "0");
    const r = seeded(`random answers/${label}`);
    const frames = Array.from({ length: int(r, 1, 14) }, () => pick(r, framePool));
    if (chance(r, 0.6)) {
      for (let n = int(r, 1, 3); n > 0; n--) frames.push(pick(r, closingPool));
    }
    const model = pick(r, ANSWER_MODELS);
    const thinking = chance(r, 0.35);
    const limits: Limits = {};
    if (chance(r, 0.3)) {
      limits.stop = Array.from({ length: int(r, 1, 2) }, () => pick(r, RANDOM_STOPS));
    }
    if (chance(r, 0.25)) limits.maxTokens = int(r, 1, 120);
    let bytes = concat(frames);
    if (chance(r, 0.08)) bytes = bytes.slice(0, Math.max(0, bytes.length - int(r, 1, 40)));
    const hasLimits = Object.keys(limits).length > 0;
    record(
      "random answers",
      label,
      await sseOf(bytes, r, model, thinking, hasLimits ? limits : null)
    );
  }

  // execute() for an OpenAI client, named both ways: without a client format, and with
  // "openai". Each variant has its own helper prompt, so what the executor remembers of one
  // does not change the other.
  const variants: Array<[string, Json]> = [
    ["", {}],
    [", clientResponseFormat openai", { clientResponseFormat: "openai" }],
  ];
  for (const [suffix, extra] of variants) {
    for (const [i, s] of scenarios(suffix ? "openai" : "plain").entries()) {
      const label = `${String(i + 1).padStart(2, "0")} ${s.label}${suffix}`;
      const r = seeded(`execute/${label}`);
      const credentials = s.credentials || ACCOUNT;
      const stream = s.stream ?? true;
      const output = await withEnv(s.env, async () => {
        const calls: Json[] = [];
        for (const call of s.calls) {
          resetClock();
          let body: unknown;
          try {
            body = buildKiroPayload(
              s.model,
              structuredClone(call.request),
              stream,
              structuredClone(credentials)
            );
          } catch (error) {
            calls.push({ throws: errorText(error) });
            continue;
          }
          const input = {
            model: s.model,
            body,
            stream,
            credentials: structuredClone(credentials),
            ...extra,
          };
          calls.push(await executeOnce(r, input, call.canned));
        }
        return JSON.stringify(calls);
      });
      record("execute", label, output);
    }
  }
} catch (error) {
  check(
    "the check ran to the end",
    false,
    error instanceof Error ? error.stack || "" : String(error)
  );
} finally {
  globalThis.Date = RealDate;
  globalThis.fetch = realFetch;
}

if (writeTo) {
  // Only a complete run is written. Sorted keys: the file stays the same however the cases are
  // ordered here.
  if (!failed) {
    const sorted: Record<string, string> = {};
    for (const name of Object.keys(hashes).sort()) sorted[name] = hashes[name];
    writeFileSync(resolve(writeTo), `${JSON.stringify(sorted, null, 2)}\n`);
    const counts = GROUPS.map((group) => `${group} ${results.get(group)?.total}`).join(", ");
    check(`golden file written to ${writeTo} (${counts})`, true);
  }
} else {
  for (const group of GROUPS) {
    const result = results.get(group) as { total: number; differ: string[]; firstOutput: string };
    const missing = Object.keys(golden).filter(
      (name) => name.startsWith(`${group}/`) && !(name in hashes)
    );
    const differ = [...result.differ, ...missing];
    if (differ.length === 0) {
      check(`${group}: all ${result.total} cases match the golden hashes`, result.total > 0);
      continue;
    }
    const unknown = result.differ.filter((name) => !(name in golden)).length;
    const notes = [
      unknown ? `${unknown} not in the golden file` : "",
      missing.length ? `${missing.length} in the golden file but not run` : "",
    ].filter(Boolean);
    const shown = differ.slice(0, 5).join(", ") + (differ.length > 5 ? ", ..." : "");
    const output = result.firstOutput;
    const first = result.differ.length
      ? `; ${result.differ[0]} now gives ${JSON.stringify(output.slice(0, 1500))}` +
        (output.length > 1500 ? ` (first 1500 of ${output.length} characters)` : "")
      : "";
    check(
      group,
      false,
      `${differ.length} of ${result.total + missing.length} cases differ` +
        `${notes.length ? ` (${notes.join(", ")})` : ""}: ${shown}${first}`
    );
  }
}
process.exit(failed ? 1 : 0);
