// The JSON-schema fallback of the default executor for openai-compatible providers
// (open-sse/executors/default.ts applyJsonSchemaFallback). It turns json_schema into json_object
// and writes the schema into the system message. With a system message whose content is an
// array, it added the instruction into the client's own array, so the client body changed and
// a second send of the same body (a retry on the same account) carried the instruction twice.
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-schema-fallback.mts
import { DefaultExecutor } from "../../open-sse/executors/default.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

const compat = new DefaultExecutor("openai-compatible-shop");
const schema = { type: "object", properties: { answer: { type: "string" } } };
const clientBody = {
  model: "shop-model",
  messages: [
    { role: "system", content: [{ type: "text", text: "Be brief." }] },
    { role: "user", content: "Hi" },
  ],
  response_format: { type: "json_schema", json_schema: { name: "a", schema } },
};
const before = JSON.stringify(clientBody);
const credentials = { apiKey: "shop-key", providerSpecificData: {} };
const first = compat.transformRequest("shop-model", clientBody, false, credentials) as {
  messages: Array<{ role: string; content: Array<{ text: string }> }>;
  response_format: { type: string };
};
const instructionCount = (value: unknown) =>
  JSON.stringify(value).split("You must respond with valid JSON").length - 1;

check(
  "the first send carries the schema instruction once, as json_object",
  instructionCount(first) === 1 && first.response_format.type === "json_object",
  `instructions ${instructionCount(first)}, format ${first.response_format.type}`
);
check(
  "the first send keeps the system text and adds the instruction after it",
  first.messages[0].content.length === 2 &&
    first.messages[0].content[0].text === "Be brief." &&
    first.messages[0].content[1].text.startsWith("\n\nYou must respond with valid JSON"),
  JSON.stringify(first.messages[0].content.map((p) => p.text.slice(0, 20)))
);
check(
  "the client body is left as it was",
  JSON.stringify(clientBody) === before,
  `system parts now ${clientBody.messages[0].content.length}`
);
const second = compat.transformRequest("shop-model", clientBody, false, credentials);
check(
  "a second send of the same body carries the schema instruction once",
  instructionCount(second) === 1,
  `instructions ${instructionCount(second)}`
);
check("the second send is the same as the first", JSON.stringify(second) === JSON.stringify(first));
{
  const stringBody = {
    model: "shop-model",
    messages: [
      { role: "system", content: "Be brief." },
      { role: "user", content: "Hi" },
    ],
    response_format: { type: "json_schema", json_schema: { name: "a", schema } },
  };
  const out = compat.transformRequest("shop-model", stringBody, false, credentials) as {
    messages: Array<{ content: string }>;
  };
  check(
    "a string system message gets the instruction appended, the client body unchanged",
    out.messages[0].content.startsWith("Be brief.\n\nYou must respond") &&
      stringBody.messages[0].content === "Be brief."
  );
}
{
  const noSystem = {
    model: "shop-model",
    messages: [{ role: "user", content: "Hi" }],
    response_format: { type: "json_schema", json_schema: { name: "a", schema } },
  };
  const out = compat.transformRequest("shop-model", noSystem, false, credentials) as {
    messages: Array<{ role: string }>;
  };
  check(
    "without a system message one is put first, the client body unchanged",
    out.messages.length === 2 && out.messages[0].role === "system" && noSystem.messages.length === 1
  );
}

process.exit(failed > 0 ? 1 : 0);
