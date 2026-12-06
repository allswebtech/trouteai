// RTK repeated-line folding on client text: deduplicateRepeatedLines (rtk deduplicator) runs in
// linear time and gives the same answer as before. A run of lines that is not folded (blank
// lines, or a run shorter than the threshold) moved on by one line and scanned the rest of the
// run again from there, so a long run of blank lines took quadratic time.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-rtk-dedup-time.mts
const { deduplicateRepeatedLines } =
  await import("../../open-sse/services/compression/engines/rtk/deduplicator.ts");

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

// The function as it was before the linear-time change, copied byte for byte.
function oldDeduplicate(text: string, options: { threshold?: number } = {}) {
  const threshold = Math.max(2, Math.floor(options.threshold ?? 3));
  const lines = text.split(/\r?\n/);
  const output: string[] = [];
  let collapsed = 0;

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    let runLength = 1;
    while (index + runLength < lines.length && lines[index + runLength] === line) {
      runLength++;
    }

    if (line.trim() && runLength >= threshold) {
      output.push(line);
      output.push(`[line repeated ${runLength - 1}x]`);
      output.push(`[rtk:dropped ${runLength - 1} repeated lines]`);
      collapsed += runLength - 1;
      index += runLength - 1;
      continue;
    }

    output.push(line);
  }

  return { text: output.join("\n"), collapsed };
}

{
  const parts = ["", "", " ", "\t", "a", "a", "b", "\r", "a\r"];
  const thresholds = [undefined, 0, 1.5, 2, 3, 4, 5, 9];
  const inputs: Array<[string, number | undefined]> = [];
  for (let i = 0; i < 6000; i++) {
    const lines = Array.from({ length: 1 + rand(16) }, () => parts[rand(parts.length)]);
    inputs.push([lines.join("\n"), thresholds[rand(thresholds.length)]]);
  }
  const answer = (fn: typeof oldDeduplicate, [text, threshold]: [string, number | undefined]) =>
    JSON.stringify(fn(text, { threshold }));
  const diff = inputs.find(
    (input) => answer(deduplicateRepeatedLines, input) !== answer(oldDeduplicate, input)
  );
  const folded = inputs.filter(
    ([text, threshold]) => oldDeduplicate(text, { threshold }).collapsed > 0
  ).length;
  check(
    `same answer as before on ${inputs.length} texts`,
    diff === undefined && folded > 0,
    diff === undefined ? `${folded} of them folded` : JSON.stringify(diff)
  );
}

for (const [label, unit] of [
  ["empty lines", "\n"],
  ["lines of one space", " \n"],
] as const) {
  const text = unit.repeat(80000) + "x";
  const ms = timeMs(() => deduplicateRepeatedLines(text));
  check(`folding on 80k ${label} under ${BOUND_MS} ms`, ms < BOUND_MS, `${ms.toFixed(1)} ms`);
}

// What a working client gets stays the same: a run of four lines is folded, blank lines stay.
{
  const out = deduplicateRepeatedLines("start\nsame\nsame\nsame\nsame\n\n\nend");
  check(
    "a run of four lines is folded and blank lines are kept",
    out.collapsed === 3 &&
      out.text === "start\nsame\n[line repeated 3x]\n[rtk:dropped 3 repeated lines]\n\n\nend",
    JSON.stringify(out)
  );
}

process.exitCode = failed ? 1 : 0;
