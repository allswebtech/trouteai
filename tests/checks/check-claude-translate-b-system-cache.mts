// System/developer turns lifted into a Claude request's top-level `system`: a cache marker the
// client put on such a turn moves to the nearest earlier block that can carry it (the
// conversation keeps its breakpoint), never onto thinking or an empty block, both markers stay
// when the target is taken (unless a 5m one would come before a 1h one), and the client's body
// is not changed. Text that replaces a marked file or tool_result block keeps the marker. No
// network.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-claude-translate-b-system-cache.mts
import {
  extractSystemRoleMessages,
  relocateHoistedCacheBoundary,
} from "../../open-sse/handlers/chatCore/claudeSystemRole.ts";
import {
  extractSystemMessagesToBody,
  normalizeClaudeUpstreamMessages,
} from "../../open-sse/handlers/chatCore/claudeUpstreamMessages.ts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug"] as const) console[k] = () => {};

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
type Rec = Record<string, any>;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const eph = { type: "ephemeral" };
const hour = { type: "ephemeral", ttl: "1h" };

const body = (systemMarker: Rec | null = eph, lastBlocks: Rec[] | null = null) => ({
  system: "base",
  messages: [
    { role: "user", content: [{ type: "text", text: "one" }] },
    {
      role: "assistant",
      content: lastBlocks ?? [
        { type: "text", text: "answer" },
        { type: "thinking", thinking: "t", signature: "s" },
      ],
    },
    {
      role: "system",
      content: [
        {
          type: "text",
          text: "hook context",
          ...(systemMarker ? { cache_control: systemMarker } : {}),
        },
      ],
    },
    { role: "user", content: [{ type: "text", text: "two" }] },
  ],
});

for (const [name, run] of [
  ["extractSystemRoleMessages", (p: Rec) => extractSystemRoleMessages(p)],
  ["extractSystemMessagesToBody", (p: Rec) => extractSystemMessagesToBody(p)],
] as const) {
  {
    const original = body();
    const snapshot = JSON.stringify(original);
    const payload: Rec = { ...original };
    run(payload);
    const lifted = (payload.system as Rec[]).find((b) => b.text === "hook context");
    const answer = payload.messages[1].content;
    check(
      `${name}: the marker moves onto the last block before it that can carry one`,
      !("cache_control" in lifted) &&
        same(answer[0].cache_control, eph) &&
        !("cache_control" in answer[1]),
      JSON.stringify({ lifted, answer })
    );
    check(`${name}: the system turn left messages`, payload.messages.length === 3);
    check(`${name}: the client's body is not changed`, JSON.stringify(original) === snapshot);
  }
  {
    const payload: Rec = { ...body(eph, [{ type: "text", text: "a", cache_control: eph }]) };
    run(payload);
    const lifted = (payload.system as Rec[]).find((b) => b.text === "hook context");
    check(
      `${name}: target already marked -> both markers stay`,
      same(lifted.cache_control, eph) && same(payload.messages[1].content[0].cache_control, eph)
    );
  }
  {
    const payload: Rec = { ...body(eph, [{ type: "text", text: "a", cache_control: hour }]) };
    run(payload);
    const lifted = (payload.system as Rec[]).find((b) => b.text === "hook context");
    check(
      `${name}: a 5m marker before a 1h one is dropped`,
      !("cache_control" in lifted) && same(payload.messages[1].content[0].cache_control, hour)
    );
  }
  {
    const payload: Rec = { ...body(hour, [{ type: "text", text: "a", cache_control: eph }]) };
    run(payload);
    const lifted = (payload.system as Rec[]).find((b) => b.text === "hook context");
    check(`${name}: a 1h marker before a 5m one stays on both`, same(lifted.cache_control, hour));
  }
  {
    const payload: Rec = {
      system: "base",
      messages: [
        { role: "system", content: [{ type: "text", text: "first", cache_control: eph }] },
      ],
    };
    run(payload);
    check(
      `${name}: nothing before it -> the marker stays on the lifted block`,
      same((payload.system as Rec[])[1].cache_control, eph)
    );
  }
  {
    const payload: Rec = { ...body(null) };
    run(payload);
    const lifted = (payload.system as Rec[]).find((b) => b.text === "hook context");
    check(
      `${name}: no marker -> nothing moves`,
      !("cache_control" in lifted) &&
        !payload.messages.some((m: Rec) => JSON.stringify(m).includes("cache_control"))
    );
  }
}
{
  const staying = [
    {
      role: "user",
      content: [
        { type: "text", text: "" },
        { type: "thinking", thinking: "x" },
      ],
    },
    { role: "assistant", content: "a plain string cannot carry a marker" },
  ];
  check(
    "only empty text, thinking and strings before it -> kept on the lifted block",
    relocateHoistedCacheBoundary(eph, staying) === "kept"
  );
  const withResult = [
    {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "t", content: [{ type: "text", text: "ok" }] }],
    },
  ];
  check(
    "a tool_result with text can take the marker",
    relocateHoistedCacheBoundary(eph, withResult) === "moved" &&
      same((withResult[0].content as Rec[])[0].cache_control, eph)
  );
  const emptyResult = [
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: [] }] },
  ];
  check("an empty tool_result cannot", relocateHoistedCacheBoundary(eph, emptyResult) === "kept");
}
{
  // Mid-conversation system turns kept in place (models that take them) are not lifted at all.
  const payload: Rec = {
    messages: [
      { role: "user", content: [{ type: "text", text: "u" }] },
      { role: "system", content: [{ type: "text", text: "kept", cache_control: eph }] },
      { role: "assistant", content: [{ type: "text", text: "a" }] },
    ],
  };
  extractSystemRoleMessages(payload, { keepMidConversation: true });
  check(
    "a kept mid-conversation system turn keeps its marker where it is",
    payload.messages.length === 3 && same(payload.messages[1].content[0].cache_control, eph)
  );
}
{
  // The marker moved onto a tool_result survives the tool_result -> text rewrite.
  const payload: Rec = {
    system: "base",
    messages: [
      { role: "user", content: [{ type: "text", text: "go" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "f", input: {} }] },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t1", content: "result text" }],
      },
      { role: "system", content: [{ type: "text", text: "after", cache_control: eph }] },
    ],
  };
  normalizeClaudeUpstreamMessages(payload);
  const last = payload.messages[payload.messages.length - 1].content;
  check(
    "tool_result turned into text keeps the moved marker",
    last.length === 1 && last[0].type === "text" && same(last[0].cache_control, eph),
    JSON.stringify(last)
  );
  const filePayload: Rec = {
    messages: [
      {
        role: "user",
        content: [{ type: "file", file: { name: "a.txt", content: "body" }, cache_control: eph }],
      },
    ],
  };
  normalizeClaudeUpstreamMessages(filePayload);
  const fileBlock = filePayload.messages[0].content[0];
  check(
    "an inlined file block keeps its marker",
    fileBlock.type === "text" && same(fileBlock.cache_control, eph),
    JSON.stringify(fileBlock)
  );
}

write(failed === 0 ? "PASS  all system cache checks" : `FAIL  ${failed} system cache checks`);
process.exit(failed === 0 ? 0 : 1);
