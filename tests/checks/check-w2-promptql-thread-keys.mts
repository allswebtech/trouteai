// PromptQL thread keys (open-sse/executors/promptql/threadSticky.ts). The messages a client sends
// are cleaned and hashed to find their PromptQL thread. Two patterns took time in the square of
// the text: /[ \t]+\n/g on a long run of spaces (normalizeForFingerprint), and
// /\[tool result for\s+([^\]]+)\]/gi on many "[tool result for" pieces with no "]" after them
// (extractToolNameSignature). A message of a few hundred KB held the server for many seconds.
// The keys themselves stay the same. No network.
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-promptql-thread-keys.mts
const { normalizeForFingerprint, extractToolNameSignature } =
  await import("../../open-sse/executors/promptql/threadSticky.ts");

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
}
function timed(fn: () => void): number {
  const t0 = performance.now();
  fn();
  return Math.round(performance.now() - t0);
}

// The old whitespace step, for short texts the other cleaning steps leave alone.
const oldCollapse = (s: string) =>
  s
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, 2000);
const texts = [
  "a  \nb\t\t\nc",
  "x \n\n\n\n y  ",
  "line \r\n next \t",
  " \n \n",
  "",
  "only",
  "end  \n",
  "\t\n\t\n\tz",
  "one\n\n\n\n\ntwo   \n\n three",
];
const differ = texts.filter((s) => normalizeForFingerprint(s) !== oldCollapse(s));
check(
  "cleaned text is the same as before: spaces before a line end cut, blank lines folded",
  differ.length === 0,
  JSON.stringify(differ)
);

// The old tool-name step, for short texts.
const oldToolNames = (s: string) => {
  const names = new Set<string>();
  for (const m of s.matchAll(/\[tool result for\s+([^\]]+)\]/gi)) {
    names.add(m[1]!.trim().toLowerCase());
  }
  return [...names].sort().join(",");
};
const toolTexts = [
  "[tool result for  shop ]",
  "[Tool Result For alpha] and [tool result for beta]",
  "[tool result for x",
  "no tags at all",
  "[tool result for a] tail [tool result for b",
  "[tool result for  ]",
  "[tool result for ]",
  "[tool result for\nmulti\nline] end",
];
const toolDiffer = toolTexts.filter((s) => extractToolNameSignature(s) !== oldToolNames(s));
check(
  "tool names from [tool result for ...] are the same as before",
  toolDiffer.length === 0,
  JSON.stringify(toolDiffer.map((s) => [s, extractToolNameSignature(s), oldToolNames(s)]))
);
check(
  "the other tool name forms still count",
  extractToolNameSignature('"tool": "Read" tool_call:Write:{} [tool result for grep]') ===
    "grep,read,write",
  extractToolNameSignature('"tool": "Read" tool_call:Write:{} [tool result for grep]')
);

const spaces = "a" + " ".repeat(80_000) + "b";
const msSpaces = timed(() => normalizeForFingerprint(spaces));
check(
  "a message with 80 000 spaces in a row is cleaned in under a second",
  msSpaces < 1000,
  `${msSpaces} ms`
);

const unclosed = "[tool result for a".repeat(20_000);
const msUnclosed = timed(() => extractToolNameSignature(unclosed));
check(
  "20 000 unclosed [tool result for pieces are read in under a second",
  msUnclosed < 1000,
  `${msUnclosed} ms`
);
check("unclosed pieces give no tool name", extractToolNameSignature(unclosed) === "");
process.exit(failed ? 1 : 0);
