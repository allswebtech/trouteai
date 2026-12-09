// When the tool list is truncated to the provider's cap, the tool a forced tool_choice
// names and every tool the conversation already called are kept instead of being cut by
// position. Covers OpenAI (function.name, tool_calls) and Claude (name, tool_use) shapes.
// Fake data only; no network.
//   sh tests/checks/run.sh check-stream-tool-cap.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { __test } = await import("../../open-sse/handlers/chatCore/upstreamBody.ts");
const { truncateToolList, collectRequiredToolNames, toolName } = __test;

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
const names = (tools: any[]) => tools.map((t) => toolName(t));

// toolName across shapes.
check("toolName openai", toolName({ type: "function", function: { name: "f1" } }) === "f1");
check("toolName claude", toolName({ name: "c1" }) === "c1");
check("toolName garbage", toolName(null) === null && toolName("x") === null);

// collectRequiredToolNames: forced tool_choice + called tools, both formats.
{
  const req = collectRequiredToolNames({
    tool_choice: { type: "function", function: { name: "forced" } },
    messages: [
      { role: "assistant", tool_calls: [{ type: "function", function: { name: "called_oai" } }] },
      { role: "assistant", content: [{ type: "tool_use", name: "called_claude", id: "t1" }] },
    ],
  });
  check("required has forced", req.has("forced"));
  check("required has openai called", req.has("called_oai"));
  check("required has claude called", req.has("called_claude"));
  check("required size exact", req.size === 3, [...req].join(","));
}
{
  const req = collectRequiredToolNames({
    tool_choice: { type: "tool", name: "claude_forced" },
    messages: null,
  });
  check("required claude forced tool_choice", req.has("claude_forced") && req.size === 1);
}
check("no tool_choice/history → empty required", collectRequiredToolNames({}).size === 0);

// truncateToolList: last (required) tool survives a 200→128 positional cut.
{
  const many = Array.from({ length: 200 }, (_, i) => ({
    type: "function",
    function: { name: `tool_${i}` },
  }));
  const body: any = {
    tools: many,
    tool_choice: { type: "function", function: { name: "tool_199" } },
  };
  const out = truncateToolList(body, "openai", false);
  const outNames = names(out.tools as any[]);
  check(
    "truncated to the 128 cap",
    (out.tools as any[]).length === 128,
    `len=${(out.tools as any[]).length}`
  );
  check("forced last tool survived truncation", outNames.includes("tool_199"));
  check("positional head still kept", outNames.includes("tool_0"));
}

// The kept tools stay in their original order: a required tool is not moved to the front, so
// the tools[] prefix the provider caches does not shift when a tool becomes required.
{
  const many = Array.from({ length: 200 }, (_, i) => ({
    type: "function",
    function: { name: `tool_${i}` },
  }));
  const plain = names(truncateToolList({ tools: many } as any, "openai", false).tools as any[]);
  const withCalled = names(
    truncateToolList(
      {
        tools: many,
        messages: [
          { role: "assistant", tool_calls: [{ type: "function", function: { name: "tool_150" } }] },
        ],
      } as any,
      "openai",
      false
    ).tools as any[]
  );
  const expected = [...plain.slice(0, 127), "tool_150"];
  check(
    "order kept: positional head first, the called tool in its own place",
    withCalled.join(",") === expected.join(","),
    withCalled.slice(-3).join(",")
  );
  check(
    "order kept: the first 127 tools are the same as without the called tool",
    withCalled.slice(0, 127).join(",") === plain.slice(0, 127).join(",")
  );
  // More required tools than the cap: the first `limit` required ones by position, in order.
  const allCalled = names(
    truncateToolList(
      {
        tools: many,
        messages: [
          {
            role: "assistant",
            tool_calls: many.slice(50).map((t) => ({ type: "function", function: t.function })),
          },
        ],
      } as any,
      "openai",
      false
    ).tools as any[]
  );
  check(
    "required beyond the cap: the first 128 required tools, in order",
    allCalled.length === 128 &&
      allCalled.join(",") ===
        many
          .slice(50, 178)
          .map((t) => t.function.name)
          .join(","),
    `${allCalled[0]}..${allCalled[allCalled.length - 1]} len=${allCalled.length}`
  );
}

// No truncation when under the cap: list unchanged (same reference ok).
{
  const body: any = { tools: [{ name: "a" }, { name: "b" }] };
  const out = truncateToolList(body, "openai", false);
  check("under cap: unchanged", (out.tools as any[]).length === 2);
}

// bypassDefaultToolLimit keeps everything.
{
  const many = Array.from({ length: 200 }, (_, i) => ({ name: `t${i}` }));
  const out = truncateToolList({ tools: many } as any, "openai", true);
  check("bypass keeps all tools", (out.tools as any[]).length === 200);
}

process.stdout.write(failed === 0 ? "PASS  all\n" : `FAIL  ${failed} case(s)\n`);
process.exit(failed === 0 ? 0 : 1);
