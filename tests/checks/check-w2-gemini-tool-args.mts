// The two writers that give a Gemini-format client a streamed tool call (open-sse/translator/
// response/openai-to-antigravity.ts for the main pipeline, openai-to-gemini-sse.ts for the
// /v1beta route) collect the argument fragments as the other writers do
// (utils/toolCallArguments.ts): an upstream that resends all arguments so far in each chunk, or
// sends them as an object, still gives the call its arguments, not {}. Incremental fragments
// give the bytes they gave. No network. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-gemini-tool-args.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { openaiToAntigravityResponse } =
  await import("../../open-sse/translator/response/openai-to-antigravity.ts");
const { openAIChunkToGeminiChunk } =
  await import("../../open-sse/translator/response/openai-to-gemini-sse.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

const toolChunk = (args: unknown, first: boolean, finish: string | null = null) => ({
  id: "chatcmpl-fake",
  object: "chat.completion.chunk",
  created: 1,
  model: "fake-model",
  choices: [
    {
      index: 0,
      delta:
        args === undefined
          ? {}
          : {
              tool_calls: [
                first
                  ? {
                      index: 0,
                      id: "call_1",
                      type: "function",
                      function: { name: "run_command", arguments: args },
                    }
                  : { index: 0, function: { arguments: args } },
              ],
            },
      finish_reason: finish,
    },
  ],
});

/** The functionCall each writer gives for the argument pieces. */
function calls(pieces: unknown[]) {
  const chunks = [
    ...pieces.map((p, i) => toolChunk(p, i === 0)),
    toolChunk(undefined, false, "tool_calls"),
  ];
  const ag: any = {};
  let agCall: any = null;
  for (const c of chunks) {
    const out: any = openaiToAntigravityResponse(c, ag);
    const fc = out?.response?.candidates?.[0]?.content?.parts?.find((p: any) => p.functionCall);
    if (fc) agCall = fc.functionCall;
  }
  const gs: any = {};
  let gsCall: any = null;
  for (const c of chunks) {
    const out: any = openAIChunkToGeminiChunk(c as any, "gemini-fake", gs);
    const fc = out?.candidates?.[0]?.content?.parts?.find((p: any) => p.functionCall);
    if (fc) gsCall = fc.functionCall;
  }
  return { Antigravity: agCall, "Gemini SDK": gsCall };
}

const cases: Array<{ name: string; pieces: unknown[]; want: unknown; unchanged?: boolean }> = [
  {
    name: "incremental fragments",
    pieces: ['{"cmd":', '"ls -l', 'l"}'],
    want: { cmd: "ls -ll" },
    unchanged: true,
  },
  {
    name: "fragments that repeat the tail (xx)",
    pieces: ['{"cmd":"x', 'x"}'],
    want: { cmd: "xx" },
    unchanged: true,
  },
  {
    name: "the whole arguments in one chunk",
    pieces: ['{"cmd":"pwd"}'],
    want: { cmd: "pwd" },
    unchanged: true,
  },
  {
    name: "snapshots: each chunk resends all arguments so far",
    pieces: ['{"cmd":', '{"cmd":"ls', '{"cmd":"ls"}'],
    want: { cmd: "ls" },
  },
  {
    name: "the same full arguments sent twice",
    pieces: ['{"cmd":"ls"}', '{"cmd":"ls"}'],
    want: { cmd: "ls" },
  },
  { name: "arguments sent as an object", pieces: [{ cmd: "ls" }], want: { cmd: "ls" } },
];
for (const c of cases) {
  for (const [writer, call] of Object.entries(calls(c.pieces))) {
    const ok =
      call?.name === "run_command" && JSON.stringify(call?.args) === JSON.stringify(c.want);
    check(`${c.unchanged ? "unchanged: " : ""}${writer}, ${c.name}`, ok, JSON.stringify(call));
  }
}

process.stdout.write(failed ? `${failed} failed\n` : "all passed\n");
process.exit(failed ? 1 : 0);
