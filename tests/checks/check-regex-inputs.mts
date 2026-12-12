// Text from outside that meets a regular expression: base URLs lose their trailing slashes and
// "/v1" repeats in linear time, the Z.ai "Bearer" credential is read in linear time, and the
// patterns of a client's tool schema and of the operator's PII rules are read by our own
// reader (open-sse/utils/regexSyntax.ts), which agrees with the engine and writes the pattern
// again from its tokens. The PII gate refuses patterns that are slow on a long run.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-regex-inputs.mts
import fs from "node:fs";

import { stripTrailingRepeats, stripTrailingSlashes } from "../../open-sse/utils/urlSanitize.ts";
import { isValidRegExpSyntax, readRegExpSource } from "../../open-sse/utils/regexSyntax.ts";
import { extractZaiToken } from "../../open-sse/executors/zai-web/protocol.ts";
import { stripInvalidRegexPatterns } from "../../open-sse/translator/helpers/schemaCoercion.ts";
import { embeddingEndpoint } from "../../open-sse/services/cache/embeddingEndpoint.ts";
import { normalizeClaudeBaseUrl } from "../../src/shared/services/claudeCliConfig.ts";
import { ensurePiV1BaseUrl } from "../../src/shared/services/piConfig.ts";
import { normalizeQwenCodeBaseUrl } from "../../src/shared/services/qwenCodeConfig.ts";
import { buildOpenCodeProviderConfig } from "../../src/shared/services/opencodeConfig.ts";
import { buildStandardCreditsQuotaEndpoint } from "../../src/shared/utils/compatibleQuotaCheck.ts";
import {
  compilePiiCustomPattern,
  previewPiiCustomPattern,
} from "../../src/shared/utils/piiCustomPatterns.ts";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const timeMs = (fn: () => unknown) => {
  const start = performance.now();
  fn();
  return performance.now() - start;
};
const BOUND_MS = 250;
let seed = 23;
const rand = (n: number) => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed % n;
};
const fuzz = (parts: string[], count: number, maxParts = 8) =>
  Array.from({ length: count }, () =>
    Array.from({ length: 1 + rand(maxParts) }, () => parts[rand(parts.length)]).join("")
  );
const compiles = (source: string, flags = "") => {
  try {
    new RegExp(source, flags);
    return true;
  } catch {
    return false;
  }
};

// ── Trailing slashes and "/v1" repeats ───────────────────────────────────────
{
  const inputs = [
    "",
    "/",
    "//",
    "a",
    "a/",
    "/v1",
    "a/v1/v1",
    "a/v1/",
    ...fuzz(["/", "v1", "a", "/v1", "\n"], 3000),
  ];
  const slashDiff = inputs.find((s) => s.replace(/\/+$/, "") !== stripTrailingSlashes(s));
  check(
    `stripTrailingSlashes: same result as /\\/+$/ on ${inputs.length} inputs`,
    slashDiff === undefined,
    JSON.stringify(slashDiff ?? "")
  );
  const v1Diff = inputs.find((s) => s.replace(/(?:\/v1)+$/, "") !== stripTrailingRepeats(s, "/v1"));
  check(
    `stripTrailingRepeats: same result as /(?:\\/v1)+$/ on ${inputs.length} inputs`,
    v1Diff === undefined,
    JSON.stringify(v1Diff ?? "")
  );
  check(
    "stripTrailingRepeats with an empty suffix keeps the text",
    stripTrailingRepeats("a//", "") === "a//"
  );

  const slashes = "http://h" + "/".repeat(40000) + "x";
  const v1s = "http://h" + "/v1".repeat(20000) + "x";
  const calls: Array<[string, () => unknown]> = [
    ["normalizeClaudeBaseUrl", () => normalizeClaudeBaseUrl(slashes)],
    ["ensurePiV1BaseUrl", () => ensurePiV1BaseUrl(slashes)],
    ["normalizeQwenCodeBaseUrl", () => normalizeQwenCodeBaseUrl(slashes)],
    [
      "buildOpenCodeProviderConfig",
      () => buildOpenCodeProviderConfig({ baseUrl: slashes, apiKey: "k", model: "m" } as never),
    ],
    ["buildStandardCreditsQuotaEndpoint", () => buildStandardCreditsQuotaEndpoint(slashes)],
    ['stripTrailingRepeats on 20k "/v1"', () => stripTrailingRepeats(v1s, "/v1")],
  ];
  for (const [name, fn] of calls) {
    const ms = timeMs(fn);
    check(
      `${name} on ${slashes.length} crafted chars under ${BOUND_MS} ms`,
      ms < BOUND_MS,
      `${ms.toFixed(1)} ms`
    );
  }
  check(
    "base URL helpers keep their results",
    normalizeClaudeBaseUrl(" https://h/api/// ") === "https://h/api" &&
      ensurePiV1BaseUrl("https://h//") === "https://h/v1" &&
      ensurePiV1BaseUrl("https://h/v1/") === "https://h/v1" &&
      normalizeQwenCodeBaseUrl("https://h/") === "https://h/v1" &&
      normalizeQwenCodeBaseUrl("") === "" &&
      buildStandardCreditsQuotaEndpoint("https://h//", "/credits").url === "https://h/credits" &&
      embeddingEndpoint("https://api.example.com/v1/") ===
        "https://api.example.com/v1/embeddings" &&
      embeddingEndpoint("https://api.example.com//") === "https://api.example.com/v1/embeddings"
  );
  const files = [
    "open-sse/services/cache/embeddingClient.ts",
    "open-sse/services/cache/embeddingEndpoint.ts",
    "src/app/api/cli-tools/crush-settings/route.ts",
    "src/app/api/cli-tools/guide-settings/[toolId]/route.ts",
    "src/app/(dashboard)/dashboard/cli-code/components/GrokBuildToolCard.tsx",
    "src/lib/db/providers.ts",
    "src/shared/services/claudeCliConfig.ts",
    "src/shared/services/opencodeConfig.ts",
    "src/shared/services/piConfig.ts",
    "src/shared/services/qwenCodeConfig.ts",
    "src/shared/utils/compatibleQuotaCheck.ts",
  ];
  const left = files.filter((f) => {
    const text = fs.readFileSync(f, "utf8");
    return text.includes(".replace(/\\/+$/") || text.includes("(?:\\/v1)+$");
  });
  check(
    'no base URL file keeps a trailing-slash or "/v1" repeat expression',
    left.length === 0,
    left.join(", ")
  );
}

// ── Z.ai "Bearer" credential ─────────────────────────────────────────────────
{
  const old = (raw: string) => {
    const trimmed = raw.trim();
    const bearer = trimmed.match(/^(?:Authorization:\s*)?Bearer\s+(.+)$/i);
    return bearer ? bearer[1].trim() : null;
  };
  const edges = [
    "Bearer abc",
    "bearer\tabc",
    "Authorization: Bearer abc",
    "AUTHORIZATION:BEARER   abc def",
    "Bearer\n\nabc",
    "Bearer abc\nx",
    "Bearer \t x",
    "Bearerabc",
    "Authorization: Basic abc",
  ];
  const inputs = [
    ...edges,
    ...fuzz(
      ["Bearer", "bearer", "Authorization:", " ", "\t", "\n", " ", " ", "abc", ";", "x"],
      4000
    ),
  ];
  // Only the "Bearer" shape: other shapes go on to the cookie reader, whose result is not compared.
  const diff = inputs.find((s) => {
    const want = old(s);
    return want !== null && extractZaiToken(s) !== want;
  });
  check(
    `Z.ai Bearer credential: same token as the old expression on ${inputs.length} inputs`,
    diff === undefined,
    JSON.stringify(diff ?? "")
  );
  // The old expression is slow when `.+` must start on the tabs and then meets a line break
  // it cannot cross: \s+ gives the tabs back one by one, and .+ runs to the break each time.
  const crafted = "bearer\t" + "\t".repeat(60000) + "x\ny";
  const ms = timeMs(() => extractZaiToken(crafted));
  check(
    `Z.ai credential "bearer", 60k tabs, then x, a line break and y, under ${BOUND_MS} ms`,
    ms < BOUND_MS,
    `${ms.toFixed(1)} ms`
  );
}

// ── The regular expression reader ────────────────────────────────────────────
{
  const parts = [
    "a",
    "b",
    "(",
    ")",
    "[",
    "]",
    "{",
    "}",
    "|",
    "*",
    "+",
    "?",
    "^",
    "$",
    ".",
    "\\",
    "-",
    ",",
    "0",
    "1",
    "8",
    ":",
    "=",
    "!",
    "<",
    ">",
    "k",
    "c",
    "x",
    "u",
    "d",
    "p",
    "i",
    "B",
    "_",
    "é",
    "😀",
    "\ud83d",
    "{2}",
    "{1,3}",
    "(?<n>",
    "\\k<n>",
    "(?:",
    "(?=",
    "(?<=",
    "(?i:",
    "(?-i:",
    "\\u0041",
    "\\u{41}",
    "\\x41",
    "\\p{L}",
    "[a-z]",
    "\\uD83D\\uDE00",
  ];
  const samples = [
    "",
    "a",
    "ab",
    "aab{2}",
    "AbC",
    "n",
    "{}",
    "éa",
    "😀",
    "a-b",
    "k<n>",
    "\\",
    "x41",
    "A",
    "a\nb",
    "pL",
    "}]",
  ];
  const patterns = fuzz(parts, 15000, 12);
  let syntaxDiff: string | undefined;
  let meaningDiff: string | undefined;
  for (const p of patterns) {
    for (const unicode of [false, true]) {
      const flags = unicode ? "u" : "";
      const engine = compiles(p, flags);
      const read = readRegExpSource(p, unicode);
      if (!unicode && isValidRegExpSyntax(p) !== engine) syntaxDiff ??= p;
      if (engine && !read) syntaxDiff ??= `${flags}:${p}`;
      if (!read) continue;
      if (compiles(read.source, flags) !== engine) syntaxDiff ??= `${flags}:${p} -> ${read.source}`;
      if (!engine) continue;
      const a = new RegExp(p, flags + "g");
      const b = new RegExp(read.source, flags + "g");
      for (const x of [...samples, p]) {
        if (JSON.stringify(x.match(a)) !== JSON.stringify(x.match(b)))
          meaningDiff ??= `${flags}:${p} on ${x}`;
      }
    }
  }
  check(
    `reader: accepts what the engine accepts on ${patterns.length} patterns, with and without u`,
    syntaxDiff === undefined,
    JSON.stringify(syntaxDiff ?? "")
  );
  check(
    "reader: the written pattern matches the same text",
    meaningDiff === undefined,
    JSON.stringify(meaningDiff ?? "")
  );
  const edges = [
    "*",
    "a**",
    "a{2,1}",
    "a{,5}",
    "\\b*",
    "(?<=a)*",
    "(?=a)*",
    "(?i-i:a)",
    "(?-:a)",
    "(?<a>x)(?<a>y)",
    "(?<a>x)|(?<a>y)",
    "(?<a>(?<a>x))",
    "\\k<b>(?<a>x)",
    "[\\k](?<a>x)",
    "[z-a]",
    "[\\d-z]",
    "[\\c-a]",
    "[😀-😁]",
    "\\",
    "[a",
    ")",
    "(a",
    "(?<$a>x)\\k<$a>",
    "(?<\\u0061>x)\\k<a>",
    "x{2}??",
  ];
  const edgeDiff = edges.find((p) => isValidRegExpSyntax(p) !== compiles(p));
  check(
    `reader: same verdict as the engine on ${edges.length} edge cases`,
    edgeDiff === undefined,
    JSON.stringify(edgeDiff ?? "")
  );
  check(
    "reader: plain characters come back escaped, syntax as it was",
    readRegExpSource("[a-z/]+{")?.source === "[a-z\\/]+\\{" &&
      readRegExpSource("\\bEMP-\\d{6}\\b")?.source === "\\bEMP-\\d{6}\\b" &&
      readRegExpSource("\\p{L}+", true)?.source === "\\p{L}+"
  );
  const long = "(?:[a-z]{1,3}|\\d+)".repeat(220);
  const ms = timeMs(() => isValidRegExpSyntax(long));
  check(
    `reader on a ${long.length}-char pattern under ${BOUND_MS} ms`,
    ms < BOUND_MS,
    `${ms.toFixed(1)} ms`
  );
  const stats = { removed: 0 };
  const schema = {
    type: "object",
    properties: { a: { type: "string", pattern: "[" }, b: { type: "string", pattern: "^\\d{3}$" } },
  };
  const out = stripInvalidRegexPatterns(schema, stats) as {
    properties: Record<string, Record<string, unknown>>;
  };
  check(
    "tool schema: an invalid pattern is dropped, a valid one kept",
    stats.removed === 1 &&
      !("pattern" in out.properties.a) &&
      out.properties.b.pattern === "^\\d{3}$"
  );
}

// ── Operator PII patterns ────────────────────────────────────────────────────
{
  const good = [
    "\\bEMP-\\d{6}\\b",
    "[A-Z]{2}\\d{7}",
    "(?:foo|bar)-\\d+",
    "eyJ[\\w-]+\\.[\\w-]+\\.[\\w-]+",
    "[\\w.+-]+@corp\\.example",
  ];
  const accepted = good.filter(
    (pattern) => "regex" in compilePiiCustomPattern({ type: "regex", pattern })
  );
  check(
    "PII: common patterns pass the gate",
    accepted.length === good.length,
    good.filter((p) => !accepted.includes(p)).join(" ")
  );
  const preview = previewPiiCustomPattern({
    type: "regex",
    pattern: "\\bEMP-\\d{6}\\b",
    sampleText: "id EMP-123456 and EMP-1",
  });
  check(
    "PII: the preview masks what the pattern names",
    preview.valid === true &&
      preview.count === 1 &&
      preview.preview === "id [CUSTOM_REDACTED] and EMP-1"
  );
  const unicode = compilePiiCustomPattern({
    type: "regex",
    pattern: "\\p{Lu}{3}-\\d{2}",
    flags: "u",
  });
  check(
    "PII: a u-flag pattern with \\p{...} passes",
    "regex" in unicode && unicode.regex.test("ABC-12")
  );
  const invalid = compilePiiCustomPattern({ type: "regex", pattern: "(a" });
  check(
    "PII: an invalid pattern is refused as invalid",
    "reason" in invalid && invalid.reason === "invalid"
  );
  for (const pattern of [
    "\\d+\\d+x",
    "(x|xx)+$",
    "(?:q|qq)+#",
    "(ab|ab)+$",
    "(?:ab|a|b)+$",
    "(?:ab)+(?:ab)+(?:ab)+#",
  ]) {
    let result: ReturnType<typeof compilePiiCustomPattern> | undefined;
    const ms = timeMs(() => {
      result = compilePiiCustomPattern({ type: "regex", pattern });
    });
    check(
      `PII: the slow pattern ${pattern} is refused as unsafe, in under 2000 ms`,
      result !== undefined && "reason" in result && result.reason === "unsafe" && ms < 2000,
      `${ms.toFixed(0)} ms`
    );
  }
  const slowPreview = { type: "regex" as const, pattern: "(ab|ab)+$" };
  let previewed: ReturnType<typeof previewPiiCustomPattern> | undefined;
  const previewMs = timeMs(() => {
    previewed = previewPiiCustomPattern({ ...slowPreview, sampleText: "ab".repeat(40) + "!" });
  });
  check(
    `PII: the preview refuses (ab|ab)+$ on 81 characters in under 2000 ms`,
    previewed !== undefined && previewed.valid === false && previewMs < 2000,
    `${previewMs.toFixed(0)} ms`
  );
  const periods = readRegExpSource("(?:ab|a|b)+x\\dcd[ef]gh", false);
  check(
    "reader: runs of plain characters are noted for the probe",
    JSON.stringify(periods?.sequences) === JSON.stringify(["ab", "cd", "gh"]),
    JSON.stringify(periods?.sequences)
  );
  const wildcard = compilePiiCustomPattern({ type: "wildcard", pattern: "EMP-*" });
  check("PII: a wildcard still compiles", "regex" in wildcard && wildcard.regex.test("EMP-99"));
}

console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
