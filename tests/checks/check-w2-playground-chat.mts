// Playground, Chat tab: a streamed answer is shown whole, and the token counter under it is the
// one of that answer. The network hands a stream over in pieces that can end in the middle of a
// "data:" line; the tab must join such a line before it reads it. In-process, no server: the
// component is driven by tests/checks/w2-hook-runner.mts and fetch is a stand-in.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-playground-chat.mts
import { elements, hookRunner, settle, streamOf, textOf } from "./w2-hook-runner.mts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const DIR = "../../src/app/(dashboard)/dashboard/playground/components";
const { default: ChatTab } = await import(`${DIR}/tabs/ChatTab.tsx`);
const { default: MarkdownMessage } = await import(`${DIR}/MarkdownMessage.tsx`);
const { default: TokenCostCounter } = await import(`${DIR}/TokenCostCounter.tsx`);
const { default: Textarea } = await import("../../src/shared/components/Textarea.tsx");

const event = (payload: unknown) => `data: ${JSON.stringify(payload)}\n\n`;
const delta = (content: string) => event({ choices: [{ delta: { content } }] });

function answerWith(parts: string[]) {
  globalThis.fetch = (async () => ({ ok: true, status: 200, body: streamOf(parts) })) as never;
}

const reported: Array<{ tokensIn: number; tokensOut: number }> = [];
const props = {
  configState: {
    endpoint: "chat.completions",
    baseUrl: "http://localhost",
    model: "shop/model-a",
    systemPrompt: "",
    params: {
      temperature: 1.0,
      max_tokens: 1024,
      top_p: 1.0,
      presence_penalty: 0,
      frequency_penalty: 0,
      seed: null,
      stop: "",
      jsonMode: false,
      effort: "",
      thinking: false,
    },
  },
  onMetricsUpdate: (m: { tokensIn: number; tokensOut: number }) => reported.push(m),
};
const tab = hookRunner(ChatTab, props);

async function send(text: string) {
  let tree = elements(tab.render());
  tree.find((e) => e.type === Textarea)!.props.onChange({ target: { value: text } });
  tree = elements(tab.render());
  tree
    .find((e) => typeof e.props.onClick === "function" && textOf(e).includes("send"))!
    .props.onClick();
  for (let i = 0; i < 100; i++) {
    await settle();
    tree = elements(tab.render());
    if (tree.find((e) => e.type === Textarea)?.props.disabled === false) break;
  }
  return tree;
}

// First answer: "Hel" + "lo", the second event cut in two by the network, then the usage.
const secondEvent = delta("lo");
answerWith([
  delta("Hel"),
  secondEvent.slice(0, 20),
  secondEvent.slice(20),
  event({ choices: [], usage: { prompt_tokens: 7, completion_tokens: 3 } }),
  "data: [DONE]\n\n",
]);
let tree = await send("hello?");
const answers = () => tree.filter((e) => e.type === MarkdownMessage).map((e) => e.props.content);
const counters = () => tree.filter((e) => e.type === TokenCostCounter).map((e) => e.props);
check("the answer is shown whole across a cut line", answers()[0] === "Hello", JSON.stringify(answers()));
check(
  "the counter under the first answer shows its tokens (7 in, 3 out)",
  counters()[0]?.tokensIn === 7 && counters()[0]?.tokensOut === 3,
  JSON.stringify(counters()[0])
);
check(
  "the top bar gets the first answer's tokens",
  reported[0]?.tokensIn === 7 && reported[0]?.tokensOut === 3,
  JSON.stringify(reported[0])
);

// Second answer, lines whole: the counter shows the second answer, not the first.
answerWith([
  delta("Fine"),
  event({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 1 } }),
  "data: [DONE]\n\n",
]);
tree = await send("and now?");
check("the second answer is shown", answers()[1] === "Fine", JSON.stringify(answers()));
check(
  "the counter under the second answer shows its own tokens (12 in, 1 out)",
  counters()[1]?.tokensIn === 12 && counters()[1]?.tokensOut === 1,
  JSON.stringify(counters()[1])
);

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
