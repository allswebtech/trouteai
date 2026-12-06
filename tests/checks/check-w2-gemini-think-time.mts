// The Gemini -> OpenAI stream translator (open-sse/translator/response/gemini-to-openai.ts) holds
// the reasoning of a textual <think> block until its close tag. Each new chunk searched the whole
// held text again, and reading a joined string copies all of it, so a long block sent in small
// pieces took time that grows with the square of its length (500 KB in 20000 pieces: about 7 s on
// the server's one thread, every other request waiting). Only the end of the held text can begin
// the close tag, so only that end and the new piece are searched now. The reasoning and the answer
// stay byte for byte the same however the text is cut. No network: the translator is called
// directly. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-gemini-think-time.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { geminiToOpenAIResponse } =
  await import("../../open-sse/translator/response/gemini-to-openai.ts");
const { initState } = await import("../../open-sse/translator/index.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

const textChunk = (text: string) => ({
  candidates: [{ content: { role: "model", parts: [{ text }] }, index: 0 }],
  modelVersion: "gemini-2.5-pro",
  responseId: "r1",
});
const finishChunk = () => ({
  candidates: [{ content: { role: "model", parts: [] }, finishReason: "STOP", index: 0 }],
  usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 },
  modelVersion: "gemini-2.5-pro",
});

/** The content and reasoning a Chat client gets for the text pieces, then a finish. */
function stream(pieces: string[]) {
  const state: any = initState(FORMATS.OPENAI);
  const out: any[] = [];
  for (const p of pieces) out.push(...(geminiToOpenAIResponse(textChunk(p), state) || []));
  out.push(...(geminiToOpenAIResponse(finishChunk(), state) || []));
  const deltas = out.map((c) => c?.choices?.[0]?.delta || {});
  return {
    content: deltas.map((d) => d.content || "").join(""),
    reasoning: deltas.map((d) => d.reasoning_content || "").join(""),
    finish: out.at(-1)?.choices?.[0]?.finish_reason,
  };
}

// 1. Time: a long block in small pieces.
{
  const piece = "step by step, the plan is";
  const count = 20000;
  const pieces = ["<think>", ...Array.from({ length: count }, () => piece), "</think>Answer"];
  const t0 = performance.now();
  const r = stream(pieces);
  const ms = Math.round(performance.now() - t0);
  check(`a 500 KB <think> block in ${count} pieces takes under 1500 ms`, ms < 1500, `${ms} ms`);
  check(
    "  and gives the whole reasoning, then the answer",
    r.reasoning === piece.repeat(count) && r.content === "Answer" && r.finish === "stop",
    `${r.reasoning.length} reasoning chars, content ${JSON.stringify(r.content)}`
  );
}

// 2. Unchanged: the same reasoning and answer for every cut of the text into two or three pieces.
const TEXTS: Array<{ name: string; text: string; reasoning: string; content: string }> = [
  {
    name: "a <think> block with a '<' and a close tag of its own inside",
    text: `<think>${"a".repeat(40)} x < y </b> z</think>Answer.`,
    reasoning: `${"a".repeat(40)} x < y </b> z`,
    content: "Answer.",
  },
  {
    name: "a <thinking> block closed in capitals",
    text: `<thinking>plan ${"b".repeat(50)}</THINKING>Done`,
    reasoning: `plan ${"b".repeat(50)}`,
    content: "Done",
  },
  {
    name: "an <internal_thought> block (the longest close tag)",
    text: `<internal_thought>${"c".repeat(45)}</internal_thought>End`,
    reasoning: "c".repeat(45),
    content: "End",
  },
  {
    name: "a block still open at the finish",
    text: `<think>${"e".repeat(40)} end`,
    reasoning: `${"e".repeat(40)} end`,
    content: "",
  },
];
for (const t of TEXTS) {
  let cuts = 0;
  let firstBad = "";
  const n = t.text.length;
  for (let i = 1; i < n && !firstBad; i++) {
    for (let j = i; j <= n && !firstBad; j++) {
      const pieces =
        j === i || j === n
          ? [t.text.slice(0, i), t.text.slice(i)]
          : [t.text.slice(0, i), t.text.slice(i, j), t.text.slice(j)];
      const r = stream(pieces);
      cuts++;
      if (r.reasoning !== t.reasoning || r.content !== t.content || r.finish !== "stop") {
        firstBad = `${JSON.stringify(pieces)} -> ${JSON.stringify(r)}`;
      }
    }
  }
  check(`unchanged over ${cuts} cuts: ${t.name}`, !firstBad, firstBad);
}

process.stdout.write(failed ? `${failed} failed\n` : "all passed\n");
process.exit(failed ? 1 : 0);
