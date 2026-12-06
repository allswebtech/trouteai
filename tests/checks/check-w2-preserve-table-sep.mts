// Prompt compression, preservation: the markdown table separator pattern finds the same rows as
// before, without the time that grew with the cube of the input on blank lines (2000 newlines
// took seconds, 4000 took most of a minute) or with the square of the spaces after a row.
// Ultra mode runs this on every message, so a short client message could stall the server.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-preserve-table-sep.mts
const { extractPreservedBlocks } =
  await import("../../open-sse/services/compression/preservation.ts");
const { applyCompression } =
  await import("../../open-sse/services/compression/strategySelector.ts");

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
let seed = 7;
const rand = (n: number) => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed % n;
};

// The separator pattern as it was. The other patterns before it (front matter, table rows)
// are kept out of the inputs below, and the ones after it match none of these characters.
const OLD_SEP = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/gm;
const TABLE_ROW = /^\s*\|.*\|\s*$/gm;
const mark = (text: string) => text.replace(/\u0000[^\u0000]*\u0000/g, "#");

{
  const parts = ["|", "-", "---", ":", " ", "\t", "\n", "a", " | ", "--- |"];
  let compared = 0;
  let diff = "";
  for (let i = 0; i < 6000 && !diff; i++) {
    const text = Array.from({ length: 1 + rand(12) }, () => parts[rand(parts.length)]).join("");
    TABLE_ROW.lastIndex = 0;
    if (text.startsWith("---\n") || TABLE_ROW.test(text)) continue;
    compared++;
    const expectedBlocks: string[] = [];
    const expectedText = text.replace(OLD_SEP, (m) => {
      if (!m) return m;
      expectedBlocks.push(m);
      return "#";
    });
    const r = extractPreservedBlocks(text);
    const sameBlocks =
      JSON.stringify(r.blocks.map((b) => [b.kind, b.content])) ===
      JSON.stringify(expectedBlocks.map((m) => ["markdown_table", m]));
    if (!sameBlocks || mark(r.text) !== expectedText) diff = JSON.stringify(text);
  }
  check(
    `the separator rows found are the same as with the old pattern on ${compared} inputs`,
    diff === "" && compared > 1000,
    diff
  );
}

{
  const text = "name | price\n--- | ---:\nshop | 3";
  const r = extractPreservedBlocks(text);
  check(
    "a separator row without outer pipes is still kept as a table block",
    r.blocks.some((b) => b.kind === "markdown_table" && b.content === "--- | ---:"),
    JSON.stringify(r.blocks)
  );
}

{
  const blank = "\n".repeat(2000);
  const ms = timeMs(() => extractPreservedBlocks(blank));
  check(`2000 blank lines under ${BOUND_MS} ms`, ms < BOUND_MS, `${ms.toFixed(1)} ms`);
}

{
  const spaced = " \n".repeat(1000);
  const ms = timeMs(() => extractPreservedBlocks(spaced));
  check(`1000 lines of one space under ${BOUND_MS} ms`, ms < BOUND_MS, `${ms.toFixed(1)} ms`);
}

{
  const row = "|---|---" + " ".repeat(20000) + "x";
  const ms = timeMs(() => extractPreservedBlocks(row));
  check(`a separator row and 20000 spaces under ${BOUND_MS} ms`, ms < BOUND_MS, `${ms.toFixed(1)} ms`);
}

{
  const content = `Please read this.${"\n".repeat(2000)}Then tell me what you think of it.`;
  const ms = timeMs(() =>
    applyCompression({ messages: [{ role: "user", content }] }, "ultra", {
      config: { enabled: true } as never,
    })
  );
  check("ultra mode on a message with 2000 blank lines under 1000 ms", ms < 1000, `${ms.toFixed(1)} ms`);
}

process.exit(failed ? 1 : 0);
