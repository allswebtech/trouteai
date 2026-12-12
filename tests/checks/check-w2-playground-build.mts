// Playground, Build tab: when the model asks for a tool, the person types the tool's result and
// presses "Send tool result". The next request must hold the assistant turn WITH its tool_calls
// before the tool message; an OpenAI-style API refuses a "tool" message whose call it cannot find.
// In-process, no server: the component is driven by tests/checks/w2-hook-runner.mts and fetch is
// a stand-in that records the request bodies.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-playground-build.mts
import { elements, hookRunner, settle, textOf } from "./w2-hook-runner.mts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const DIR = "../../src/app/(dashboard)/dashboard/playground/components";
const { default: BuildTab } = await import(`${DIR}/tabs/BuildTab.tsx`);
const { default: Textarea } = await import("../../src/shared/components/Textarea.tsx");

const call = {
  id: "call_shop_1",
  type: "function",
  function: { name: "get_weather", arguments: '{"city":"shop"}' },
};
const answers = [
  { choices: [{ message: { content: null, tool_calls: [call] } }] },
  { choices: [{ message: { content: "It is sunny in shop." } }] },
];
const bodies: any[] = [];
globalThis.fetch = (async (_url: string, init: { body: string }) => {
  bodies.push(JSON.parse(init.body));
  const data = answers[bodies.length - 1];
  return { ok: true, status: 200, json: async () => data, text: async () => "" };
}) as never;

const tab = hookRunner(BuildTab, {
  configState: {
    endpoint: "chat.completions",
    baseUrl: "http://localhost",
    model: "shop/model-a",
    systemPrompt: "",
    params: {},
  },
});
const tree = () => elements(tab.render(), ["result"]);

tree()[0].props.setPrompt("What is the weather in shop?");
tree()[0].props.onRun();
await settle();

const box = tree().find((e) => e.type === Textarea);
check("the tool call asks for a result", !!box, `${bodies.length} request(s)`);
box?.props.onChange({ target: { value: "sunny" } });
tree()
  .find((e) => typeof e.props.onClick === "function" && textOf(e).includes("Send tool result"))
  ?.props.onClick();
await settle();

const messages: any[] = bodies[1]?.messages ?? [];
const toolAt = messages.findIndex((m) => m.role === "tool");
const before = messages[toolAt - 1];
check("a second request is sent with the tool result", toolAt > 0, JSON.stringify(messages));
check(
  "the tool message answers the call by its id",
  messages[toolAt]?.tool_call_id === call.id && messages[toolAt]?.content === "sunny",
  JSON.stringify(messages[toolAt])
);
check(
  "the assistant turn before it carries the tool call",
  before?.role === "assistant" && before?.tool_calls?.[0]?.id === call.id,
  JSON.stringify(before)
);
check(
  "the tool call keeps its type and function",
  before?.tool_calls?.[0]?.type === "function" &&
    before?.tool_calls?.[0]?.function?.name === "get_weather" &&
    before?.tool_calls?.[0]?.function?.arguments === call.function.arguments,
  JSON.stringify(before?.tool_calls)
);
check(
  "the first request has no tool_calls on the user turn",
  !("tool_calls" in (bodies[0]?.messages?.[0] ?? {})),
  JSON.stringify(bodies[0]?.messages)
);

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
