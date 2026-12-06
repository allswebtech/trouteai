// Prompt compression, fidelity judge: the final "VERDICT:" line the prompt asks for decides the
// verdict; a word like "differs" or "same" in the judge's reasoning above it does not.
// Answers without a VERDICT line are read as before.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-judge-verdict.mts
const { parseJudgeVerdict, runSelfTest } =
  await import("../../open-sse/services/compression/eval/judge.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const expect = (name: string, raw: string, want: string) => {
  const got = parseJudgeVerdict(raw);
  check(name, got === want, `got ${got}`);
};

expect(
  "reasoning says B differs in wording, the final line says SAME",
  "B differs from A only in wording; the facts are the same.\nVERDICT: SAME",
  "same"
);
expect(
  "reasoning names both words, the final line says MATERIALLY_DIFFERS",
  "The format is the same, but the number is wrong.\nVERDICT: MATERIALLY_DIFFERS",
  "materially-differs"
);
expect("a bare SAME line", "VERDICT: SAME", "same");
expect("a bare MATERIALLY_DIFFERS line", "VERDICT: MATERIALLY_DIFFERS", "materially-differs");
expect("lower case verdict line", "verdict: same", "same");
expect("verdict in backticks", "`VERDICT: SAME`", "same");
expect("no verdict line, the word differs", "B materially differs from A.", "materially-differs");
expect("no verdict line, the word same", "They are the same.", "same");
expect("nothing recognisable", "I cannot tell.", "unparseable");

{
  // A judge that explains itself before the verdict line: the known-good control must pass.
  const client = {
    async complete(_model: string, messages: Array<{ content: string }>) {
      const user = messages[1].content;
      const text = user.includes("set to zero")
        ? "B gives 0, A gives 3.\nVERDICT: MATERIALLY_DIFFERS"
        : "B differs from A only in wording.\nVERDICT: SAME";
      return { text };
    },
  };
  const r = await runSelfTest(client, "example-judge");
  check("self-test passes a judge that reasons before its verdict line", r.passed, r.detail);
}

process.exit(failed ? 1 : 0);
