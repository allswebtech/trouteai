// A cached or forced non-streamed reply with two or more tool calls streams every call: each
// synthesized tool_call delta carries its own index (a call's own valid index is kept; a missing,
// invalid or repeated one gets the lowest free slot), so clients do not merge them into one call.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-cache-sse-tool-indexes.mts
process.on("warning", () => {});

const { synthesizeOpenAiSseFromJson, withToolCallIndexes } =
  await import("../../open-sse/utils/jsonToSse.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const call = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  type: "function",
  function: { name: `f_${id}`, arguments: "{}" },
  ...extra,
});
const indexesOf = (calls: unknown[]) => calls.map((c) => (c as { index?: unknown }).index);

const sse = synthesizeOpenAiSseFromJson(
  JSON.stringify({
    id: "x",
    model: "m",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: null,
          tool_calls: [call("a"), call("b"), call("c")],
        },
        finish_reason: "tool_calls",
      },
    ],
  })
);
const events = sse
  .split("\n\n")
  .filter((e) => e.startsWith("data: {"))
  .map((e) => JSON.parse(e.slice(6)));
const toolDelta = events.find((e) => e.choices?.[0]?.delta?.tool_calls)?.choices[0].delta
  .tool_calls;
check(
  "three calls get indexes 0, 1, 2",
  JSON.stringify(indexesOf(toolDelta)) === "[0,1,2]",
  JSON.stringify(toolDelta)
);
check("ids and names are kept", toolDelta.map((c: { id: string }) => c.id).join() === "a,b,c");
// Merge as a streaming client does: by index.
const merged = new Map<number, unknown>();
for (const c of toolDelta) merged.set(c.index, c);
check("a client that merges by index sees three calls", merged.size === 3);

check(
  "own valid indexes are kept",
  JSON.stringify(
    indexesOf(withToolCallIndexes([call("a", { index: 1 }), call("b", { index: 0 })]))
  ) === "[1,0]"
);
check(
  "a repeated index gets the lowest free slot",
  JSON.stringify(
    indexesOf(withToolCallIndexes([call("a", { index: 0 }), call("b", { index: 0 })]))
  ) === "[0,1]"
);
check(
  "missing and invalid indexes fill the free slots",
  JSON.stringify(
    indexesOf(
      withToolCallIndexes([
        call("a", { index: 2 }),
        call("b"),
        call("c", { index: -1 }),
        call("d", { index: 1.5 }),
        call("e", { index: "0" }),
      ])
    )
  ) === "[2,0,1,3,4]"
);
check(
  "a later valid index is kept even when an earlier call had none",
  JSON.stringify(indexesOf(withToolCallIndexes([call("a"), call("b", { index: 0 })]))) === "[1,0]"
);
const odd = withToolCallIndexes([null, "x", call("a")]);
check(
  "non-object entries pass unchanged",
  odd[0] === null && odd[1] === "x" && (odd[2] as { index: number }).index === 0
);
const input = [call("a")];
withToolCallIndexes(input);
check("the input is not changed", !("index" in input[0]));
check(
  "one call keeps working",
  JSON.stringify(indexesOf(withToolCallIndexes([call("a")]))) === "[0]"
);

console.log(failed === 0 ? "PASS  check-cache-sse-tool-indexes" : `FAIL  ${failed} case(s)`);
process.exit(failed === 0 ? 0 : 1);
