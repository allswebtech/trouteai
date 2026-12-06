// Headroom compaction on client text: the search for json fences (smartcrusher.ts) runs in
// linear time and finds the same fences as the old expression /```json\n([\s\S]*?)\n```/g.
// With many fence openings and no closing fence, that expression rescanned the rest of the text
// from every opening (quadratic time).
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-json-fence-time.mts
const { crushText, collectCompactableArrays, tryCompactJson } =
  await import("../../open-sse/services/compression/engines/headroom/smartcrusher.ts");
const { headroomEngine } =
  await import("../../open-sse/services/compression/engines/headroom/index.ts");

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
let seed = 11;
const rand = (n: number) => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed % n;
};
const fuzz = (parts: string[], count: number, maxParts = 12) =>
  Array.from({ length: count }, () =>
    Array.from({ length: 1 + rand(maxParts) }, () => parts[rand(parts.length)]).join("")
  );

// The two loops as they were, with the old expression.
const OLD_FENCE_RE = /```json\n([\s\S]*?)\n```/g;
const oldCrushText = (text: string, minRows = 8): string => {
  const trimmed = text.trimStart();
  if (trimmed.startsWith("[")) {
    const compacted = tryCompactJson(text.trim(), minRows);
    if (compacted !== null) return compacted;
  }
  let result = text;
  let offset = 0;
  const regex = new RegExp(OLD_FENCE_RE.source, "g");
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const compacted = tryCompactJson(match[1].trim(), minRows);
    if (compacted !== null) {
      const start = match.index + offset;
      result = result.slice(0, start) + compacted + result.slice(start + match[0].length);
      offset += compacted.length - match[0].length;
    }
  }
  return result;
};
const oldFenceInners = (text: string): string[] =>
  [...text.matchAll(new RegExp(OLD_FENCE_RE.source, "g"))].map((m) => m[1].trim());

const rows = JSON.stringify(
  Array.from({ length: 9 }, (_, i) => ({ id: i, name: `item-${i}`, ok: i % 2 === 0 }))
);
const parts = ["```json\n", "\n```", "```json", "```", "\n", "`", "x", " ", rows, rows, "[1]"];
const inputs = [
  "```json\n" + rows + "\n```",
  "a\n```json\n" + rows + "\n```\nb\n```json\n" + rows + "\n```",
  "```json\n\n```",
  "```json\n```json\n" + rows + "\n```",
  "```json\n" + rows + "\n````",
  ...fuzz(parts, 4000),
];
{
  const diff = inputs.find((s) => crushText(s) !== oldCrushText(s));
  const changed = inputs.filter((s) => oldCrushText(s) !== s).length;
  check(
    `crushText: same text as the old loop on ${inputs.length} inputs`,
    diff === undefined && changed > 0,
    diff === undefined ? `${changed} compacted` : JSON.stringify(diff.slice(0, 200))
  );
}
{
  const diff = inputs.find((s) => {
    const now = collectCompactableArrays([{ role: "user", content: s }]);
    const before = oldFenceInners(s);
    const expected = [...(s.trimStart().startsWith("[") ? [s.trim()] : []), ...before].flatMap(
      (json) => {
        try {
          const parsed = JSON.parse(json);
          return Array.isArray(parsed) &&
            parsed.length >= 8 &&
            parsed.every((v) => v !== null && typeof v === "object" && !Array.isArray(v))
            ? [parsed]
            : [];
        } catch {
          return [];
        }
      }
    );
    return JSON.stringify(now) !== JSON.stringify(expected);
  });
  check(
    `collectCompactableArrays: same arrays as the old loop on ${inputs.length} inputs`,
    diff === undefined,
    diff === undefined ? "" : JSON.stringify(diff.slice(0, 200))
  );
}

// Through the engine, as a request with the headroom step on.
for (const [label, text] of [
  ["360k of fence openings", "```json\nx".repeat(40000)],
  ["360k of fence openings, then a fence", "```json\nx".repeat(40000) + "\n```"],
] as const) {
  const ms = timeMs(() =>
    headroomEngine.apply({ messages: [{ role: "user", content: text }] }, { stepConfig: {} })
  );
  check(`headroom on ${label} under ${BOUND_MS} ms`, ms < BOUND_MS, `${ms.toFixed(1)} ms`);
}

process.exitCode = failed ? 1 : 0;
