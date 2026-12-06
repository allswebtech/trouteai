// <think> tags in answer text (DeepSeek R1, QwQ, K3, MiniMax M3 on OpenAI-format tiers): the
// reasoning is split off in linear time. The old expressions tried every "<" again: an answer of
// 140,000 characters of "<think " without ">" took seconds and held the one process. The result
// stays the same as the old code's on every input checked (the old code is kept here as the
// reference). Pure text handling; no server, no network. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-reasoning-tags.mts
process.on("warning", () => {});
const write = (line: string) => process.stdout.write(line + "\n");
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { extractThinkingFromContent, cleanReasoningFragment } =
  await import("../../open-sse/handlers/responseSanitizer/reasoning.ts");

// ── The old code, as the reference ──
const NAMES = "think|thinking|thought|internal_thought";
const OLD_THINK = new RegExp(`<(${NAMES})\\b[^>]*>([\\s\\S]*?)<\\/\\1>`, "gi");
const OLD_CLOSE = new RegExp(`</(${NAMES})>`, "i");
const OLD_FRAGMENT = new RegExp(`</?(${NAMES})\\b[^>]*>`, "gi");
const OLD_CONTENT = /<content\b[^>]*>/i;
const OLD_UNCLOSED = new RegExp(`<(${NAMES})(?:\\s[^>]*)?(?:>|\\r?\\n)([\\s\\S]*)$`, "i");
const oldClean = (text: string) => text.replace(OLD_FRAGMENT, "").trim();
function oldExtract(text: string) {
  if (!text || typeof text !== "string") return { content: text || "", thinking: null };
  const thinkingParts: string[] = [];
  let hasThinkTags = false;
  let cleaned = text.replace(OLD_THINK, (_m, _t, inner) => {
    hasThinkTags = true;
    const trimmed = inner.trim();
    if (trimmed) thinkingParts.push(trimmed);
    return "";
  });
  if (!hasThinkTags) {
    const closeMatch = cleaned.match(OLD_CLOSE);
    if (closeMatch && closeMatch.index !== undefined && closeMatch.index !== 0) {
      const suffix = cleaned.slice(closeMatch.index + closeMatch[0].length);
      if (OLD_CONTENT.test(suffix)) {
        const thinking = oldClean(cleaned.slice(0, closeMatch.index));
        if (thinking) return { content: suffix.trim(), thinking };
      }
    }
  }
  const unclosed = cleaned.match(OLD_UNCLOSED);
  if (unclosed?.index !== undefined) {
    hasThinkTags = true;
    const reasoning = String(unclosed[2] || "").trim();
    if (reasoning) thinkingParts.push(reasoning);
    const prefix = cleaned.slice(0, unclosed.index);
    cleaned = /^(?:\s|§\d+§)*$/.test(prefix) ? "" : prefix;
  }
  if (!hasThinkTags) return { content: text, thinking: null };
  const contentMatch = cleaned.match(OLD_CONTENT);
  if (contentMatch && contentMatch.index !== undefined && contentMatch.index > 0) {
    const prefix = oldClean(cleaned.slice(0, contentMatch.index));
    if (prefix) thinkingParts.unshift(prefix);
    cleaned = cleaned.slice(contentMatch.index);
  }
  return {
    content: cleaned.trim(),
    thinking: thinkingParts.length > 0 ? thinkingParts.join("\n\n") : null,
  };
}

// 1. The usual forms.
const usual: Array<[string, string, string | null]> = [
  ["<think>plan</think>The answer.", "The answer.", "plan"],
  ["<THINKING>a</thinking>\n\nB", "B", "a"],
  ["<thought\nstep one", "", "step one"],
  ["Hello <think id=1>x</think> world", "Hello  world", "x"],
  ["reasons</think><content>Final</content>", "<content>Final</content>", "reasons"],
  ["plain text", "plain text", null],
];
for (const [text, content, thinking] of usual) {
  const got = extractThinkingFromContent(text);
  check(
    `split ${JSON.stringify(text.slice(0, 30))}`,
    got.content === content && got.thinking === thinking &&
      JSON.stringify(got) === JSON.stringify(oldExtract(text)),
    JSON.stringify(got)
  );
}

// 2. Same result as the old code on random texts made of the pieces that matter.
const pieces = [
  "<think>", "</think>", "<thinking>", "</THINKING>", "<thought", "</thought>", "<internal_thought ",
  "<think ", "<think\n", "<think-", "<Think\r\n", "<thinkx>", "ing", " ", "\n", "\r\n", "\t", ">",
  "<", "/", "a", "b c", "<content>", "<content ", "<contents>", "§1§", " ", "</internal_thought>",
];
let seed = 0x1b873593;
const rand = (n: number) => {
  seed = (seed ^ (seed << 13)) >>> 0;
  seed = (seed ^ (seed >>> 17)) >>> 0;
  seed = (seed ^ (seed << 5)) >>> 0;
  return seed % n;
};
let mismatches = 0;
let firstMismatch = "";
let withThinking = 0;
for (let i = 0; i < 40000; i++) {
  let text = "";
  const count = 1 + rand(12);
  for (let j = 0; j < count; j++) text += pieces[rand(pieces.length)];
  const got = JSON.stringify(extractThinkingFromContent(text));
  const want = oldExtract(text);
  if (want.thinking !== null) withThinking++;
  if (got !== JSON.stringify(want)) {
    mismatches++;
    if (!firstMismatch) firstMismatch = JSON.stringify(text);
  }
  if (cleanReasoningFragment(text) !== oldClean(text)) {
    mismatches++;
    if (!firstMismatch) firstMismatch = `fragment ${JSON.stringify(text)}`;
  }
}
check(
  "40000 random texts give what the old code gave, many with reasoning",
  mismatches === 0 && withThinking > 5000,
  `${mismatches} differ, ${withThinking} with reasoning${firstMismatch ? `, first ${firstMismatch}` : ""}`
);

// 3. Long answer texts are handled in linear time.
const timed = (name: string, run: () => unknown, chars: number) => {
  const t0 = performance.now();
  run();
  const ms = performance.now() - t0;
  check(name, ms < 200, `${ms.toFixed(0)} ms for ${chars} chars`);
};
const cases: Array<[string, string]> = [
  ["20000 open tags with a space and no >", "<think ".repeat(20000) + "x"],
  ["20000 complete open tags and no closing tag", "<think>".repeat(20000) + "x"],
  ["20000 thought tags and only a think closing tag", "<thought>".repeat(20000) + "</think>"],
  ["a closing tag, then 20000 open content tags", "x</think>" + "<content ".repeat(20000)],
  ["a block, 20000 dashed open tags, a content tag", "<think>a</think>" + "<think-".repeat(20000) + "<content>z"],
];
for (const [name, text] of cases) timed(name, () => extractThinkingFromContent(text), text.length);
const fragment = "<think-".repeat(20000);
timed("a reasoning fragment of 20000 dashed open tags", () => cleanReasoningFragment(fragment), fragment.length);

if (failed) process.exitCode = 1;
