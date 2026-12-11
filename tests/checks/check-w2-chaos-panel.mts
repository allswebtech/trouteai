// The auto/chaos panel: a panel model that answers with an error status is a failed part, not
// an answer. Its error text never becomes the final answer, and a panel where every model
// answered with an error ends with the "all failed" line.
// In-process, stand-in models that answer at once.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-chaos-panel.mts
import { handleChaosChat } from "../../open-sse/services/autoCombo/chaosEngine.ts";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const answer = (text: string) =>
  new Response(
    JSON.stringify({
      id: "chatcmpl-fake",
      object: "chat.completion",
      choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
const failure = (status: number) =>
  new Response(JSON.stringify({ error: { message: "upstream is down", type: "server_error" } }), {
    status,
    headers: { "content-type": "application/json" },
  });

// Reads the chaos stream: the part events and the content of the final answer chunk.
async function readPanel(res: Response) {
  const text = await res.text();
  const parts: Array<{ model: string; ok: boolean; error?: string }> = [];
  let finalContent: string | null = null;
  for (const block of text.split("\n\n")) {
    const data = block.split("\n").find((line) => line.startsWith("data: "));
    if (!data || data === "data: [DONE]") continue;
    const json = JSON.parse(data.slice(6));
    if (json.type === "omni-chaos-part") parts.push(json);
    else if (json.object === "chat.completion.chunk") finalContent = json.choices[0].delta.content;
  }
  return { parts, finalContent };
}

const quiet = { info() {}, warn() {} };
// A streamed request that asks for the per-model part events (a plain request gets one JSON
// answer, and a streamed one only SSE comments, which OpenAI-style clients ignore).
const STREAMED = {
  messages: [{ role: "user", content: "hello" }],
  stream: true,
  stream_options: { include_chaos_parts: true },
};

// 1. The primary model fails with a 500; the other one answers. The answer is the other one's.
{
  const res = await handleChaosChat({
    body: STREAMED,
    models: ["alpha/model-a", "bravo/model-b"],
    handleSingleModel: (async (_body: unknown, model: string) =>
      model === "alpha/model-a" ? failure(500) : answer("the answer of bravo")) as never,
    log: quiet,
    comboName: "shop-chaos",
    primaryModel: "alpha/model-a",
  });
  const { parts, finalContent } = await readPanel(res);
  const alpha = parts.find((p) => p.model === "alpha/model-a");
  check(
    "a panel model that answered 500 is a failed part",
    alpha?.ok === false,
    JSON.stringify(alpha)
  );
  check(
    "the final answer is the model that answered, not the error text of the primary",
    finalContent === "the answer of bravo",
    String(finalContent)
  );
}

// 2. Every panel model answers with an error status: the panel says all failed.
{
  const res = await handleChaosChat({
    body: STREAMED,
    models: ["alpha/model-a", "bravo/model-b"],
    handleSingleModel: (async () => failure(503)) as never,
    log: quiet,
    comboName: "shop-chaos-down",
  });
  const { parts, finalContent } = await readPanel(res);
  check(
    "every part is failed when every model answered 503",
    parts.length === 2 && parts.every((p) => p.ok === false),
    JSON.stringify(parts)
  );
  check(
    "the final line says all panel models failed",
    finalContent === "All chaos panel models failed",
    String(finalContent)
  );
}

// 3. Both answer: the primary's answer is the final one, and both parts are good.
{
  const res = await handleChaosChat({
    body: STREAMED,
    models: ["alpha/model-a", "bravo/model-b"],
    handleSingleModel: (async (_body: unknown, model: string) =>
      answer(`the answer of ${model.split("/")[0]}`)) as never,
    log: quiet,
    comboName: "shop-chaos-ok",
    primaryModel: "alpha/model-a",
  });
  const { parts, finalContent } = await readPanel(res);
  check(
    "two good answers: both parts good, the primary's answer is the final one",
    parts.length === 2 && parts.every((p) => p.ok) && finalContent === "the answer of alpha",
    `${JSON.stringify(parts)} ${finalContent}`
  );
}

if (failed > 0) process.exitCode = 1;
