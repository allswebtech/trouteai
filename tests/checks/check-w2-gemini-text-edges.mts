// The Gemini -> OpenAI stream translator (open-sse/translator/response/gemini-to-openai.ts) reads
// <think> tags in Gemini's text and holds back the end of a chunk that could begin one ("<",
// "<thi"). When the held text turns out to be no tag, the answer still gets it byte for byte:
// the whitespace before it, and the held text itself when the answer ends there. Reasoning tags
// are read as before. No network: the translator is called directly. Run from the repository
// root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-gemini-text-edges.mts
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
const finishChunk = (text?: string) => ({
  candidates: [
    {
      content: { role: "model", parts: text === undefined ? [] : [{ text }] },
      finishReason: "STOP",
      index: 0,
    },
  ],
  usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 },
  modelVersion: "gemini-2.5-pro",
});

/** The content and reasoning a Chat client gets for the text pieces, then a finish. */
function stream(pieces: string[], lastText?: string) {
  const state: any = initState(FORMATS.OPENAI);
  const out: any[] = [];
  for (const p of pieces) out.push(...(geminiToOpenAIResponse(textChunk(p), state) || []));
  out.push(...(geminiToOpenAIResponse(finishChunk(lastText), state) || []));
  const deltas = out.map((c) => c?.choices?.[0]?.delta || {});
  return {
    content: deltas.map((d) => d.content || "").join(""),
    reasoning: deltas.map((d) => d.reasoning_content || "").join(""),
    tools: deltas
      .flatMap((d) => d.tool_calls || [])
      .map((t: any) => `${t.function?.name}:${t.function?.arguments}`)
      .join(" "),
    finish: out.at(-1)?.choices?.[0]?.finish_reason,
  };
}

const CASES: Array<{
  name: string;
  pieces: string[];
  last?: string;
  content: string;
  reasoning?: string;
  tools?: string;
  finish?: string;
}> = [
  // The faults: text the model wrote, lost at a chunk edge.
  {
    name: "a space before a '<' at the end of a chunk",
    pieces: ["Use the", " <", "div> tag."],
    content: "Use the <div> tag.",
  },
  {
    name: "a space before '<thi' that is no tag",
    pieces: ["Is a", " <thi", "ng> tag?"],
    content: "Is a <thing> tag?",
  },
  { name: "an answer that ends with ' <'", pieces: ["x is", " <"], content: "x is <" },
  { name: "an answer that ends with '<thin'", pieces: ["Check <thin"], content: "Check <thin" },
  {
    name: "an answer whose last chunk ends with '<'",
    pieces: ["Compare: a"],
    last: " <",
    content: "Compare: a <",
  },
  // Unchanged: tags are reasoning; whitespace in front of a tag is dropped as before.
  {
    name: "unchanged: plain text over chunks",
    pieces: ["Hello", " ", "world."],
    content: "Hello world.",
  },
  {
    name: "unchanged: text and a blank line before a '<' at a chunk end",
    pieces: ["Intro.\n\n<", "b>bold</b>"],
    content: "Intro.\n\n<b>bold</b>",
  },
  {
    name: "unchanged: a <think> block, then the answer",
    pieces: ["<think>plan</think>Answer"],
    content: "Answer",
    reasoning: "plan",
  },
  {
    name: "unchanged: whitespace before <think> is dropped",
    pieces: ["\n\n<think>plan</think>Answer"],
    content: "Answer",
    reasoning: "plan",
  },
  {
    name: "unchanged: a <think> tag cut after '<thi'",
    pieces: ["<thi", "nk>plan</think>Answer"],
    content: "Answer",
    reasoning: "plan",
  },
  {
    name: "unchanged: whitespace and a tag cut after '<thi'",
    pieces: ["\n\n<thi", "nk>plan</think>Answer"],
    content: "Answer",
    reasoning: "plan",
  },
  {
    name: "unchanged: a lone '<' and a tag cut after it",
    pieces: [" <", "think>plan</think>Answer"],
    content: "Answer",
    reasoning: "plan",
  },
  {
    name: "unchanged: text, then a tag",
    pieces: ["Intro ", "<think>plan</think>Answer"],
    content: "Intro Answer",
    reasoning: "plan",
  },
  {
    name: "unchanged: a '<' inside a chunk",
    pieces: ["if a < b then", " go"],
    content: "if a < b then go",
  },
  {
    name: "unchanged: an open <think> at the end is reasoning",
    pieces: ["<think>still thinking"],
    content: "",
    reasoning: "still thinking",
  },
  // Text held as a possible textual tool call ("[") keeps its place before the held '<'.
  {
    name: "a held '[' and then a held ' <' at the end",
    pieces: ["See [", " <"],
    content: "See [ <",
  },
  // A textual tool call stays a tool call; the '<' the model wrote after it is kept as text.
  {
    name: "a textual tool call, then a held '<' kept as text",
    pieces: ['[Tool call: read_file]\nArguments: {"path":"a.txt"}\n<'],
    content: "<",
    tools: 'read_file:{"path":"a.txt"}',
    finish: "tool_calls",
  },
];
for (const c of CASES) {
  const r = stream(c.pieces, c.last);
  const ok =
    r.content === c.content &&
    r.reasoning === (c.reasoning ?? "") &&
    r.tools === (c.tools ?? "") &&
    r.finish === (c.finish ?? "stop");
  check(c.name, ok, ok ? "" : JSON.stringify(r));
}

process.stdout.write(failed ? `${failed} failed\n` : "all passed\n");
process.exit(failed ? 1 : 0);
