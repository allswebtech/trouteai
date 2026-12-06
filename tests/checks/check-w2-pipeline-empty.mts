// The auto/smart pipeline: when every stage fails, the pipeline gives no answer of its own (it
// throws, and the combo routes the request the standard way), so the client never gets an empty
// 200 answer for an upstream that is down. A pipeline whose stages answer keeps its answer.
// In-process, a stand-in for the single-model call.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-pipeline-empty.mts
import {
  buildPipelineResponse,
  handlePipelineCombo,
} from "../../open-sse/services/autoCombo/pipelineRouter.ts";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const quiet = { info() {}, warn() {}, error() {} };
// Long enough to pass the token threshold (50 by default, about 4 characters a token).
const prompt =
  "Please write a short note for the shop team about the new opening hours of the store, " +
  "the week after the holidays, and keep it friendly and clear for every reader of it. " +
  "Say that the store opens an hour later on Mondays, that the cafe in the back stays " +
  "closed until the middle of the month, and that orders placed online are ready the next day.";
const body = { model: "auto/smart", messages: [{ role: "user", content: prompt }] };
const combo = {
  name: "auto/smart",
  models: ["openai/fake-model-a"],
  config: { pipeline_enabled: true },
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

// 1. Every stage answers 500.
{
  let calls = 0;
  let outcome = "";
  let clientGets = "";
  try {
    const result = await handlePipelineCombo({
      body,
      combo,
      handleChatCore: async () => {
        calls++;
        return new Response(JSON.stringify({ error: { message: "upstream is down" } }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      },
      log: quiet,
      settings: {},
    });
    outcome = "resolved";
    const res = result instanceof Response ? result : buildPipelineResponse(result, body as never);
    const json = await res.json();
    clientGets = `${res.status} content ${JSON.stringify(json?.choices?.[0]?.message?.content)}`;
  } catch (err) {
    outcome = `threw ${err instanceof Error ? err.message : String(err)}`;
  }
  check(
    "every stage failed: the pipeline gives no answer of its own, the combo routes the request on",
    outcome.startsWith("threw"),
    `${outcome}${clientGets ? `, the client would get ${clientGets}` : ""}, ${calls} upstream calls`
  );
}

// 2. Every stage answers: the pipeline's answer is the stage answer.
{
  let outcome = "";
  try {
    const result = await handlePipelineCombo({
      body,
      combo,
      handleChatCore: async () => answer("the note for the shop team"),
      log: quiet,
      settings: {},
    });
    const res = result instanceof Response ? result : buildPipelineResponse(result, body as never);
    const json = await res.json();
    outcome = `${res.status} ${json?.choices?.[0]?.message?.content}`;
  } catch (err) {
    outcome = `threw ${err instanceof Error ? err.message : String(err)}`;
  }
  check(
    "stages that answer: the client gets the answer",
    outcome === "200 the note for the shop team",
    outcome
  );
}

if (failed > 0) process.exitCode = 1;
