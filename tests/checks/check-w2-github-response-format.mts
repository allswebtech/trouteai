// The GitHub Copilot executor (open-sse/executors/github.ts injectResponseFormat). For a Claude
// model on /chat/completions it writes the response_format into the system message, because
// that endpoint does not take response_format for Claude. It built the new text as
// `${m.content}\n\n...`, so a system message whose content is a list of parts became
// "[object Object]\n\n..." and the client's system text was lost. Made-up model and messages.
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-github-response-format.mts
import { GithubExecutor } from "../../open-sse/executors/github.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

const executor = new GithubExecutor();
// A Claude id the registry does not know goes to /chat/completions, not to the native shim.
const model = "claude-shop-preview";
const send = (system: unknown) =>
  executor.transformRequest(
    model,
    {
      model,
      messages: [
        { role: "system", content: system },
        { role: "user", content: "Hi" },
      ],
      response_format: { type: "json_object" },
    },
    false,
    {}
  ) as { messages: Array<{ role: string; content: unknown }>; response_format?: unknown };

{
  const out = send([{ type: "text", text: "Be brief." }]);
  const text = JSON.stringify(out.messages[0].content);
  check("a system message of parts keeps its text", text.includes("Be brief."), text.slice(0, 120));
  check(
    "a system message of parts gets no [object Object]",
    !text.includes("[object Object]"),
    text.slice(0, 120)
  );
  check(
    "a system message of parts gets the JSON instruction",
    text.includes("Respond only with valid JSON")
  );
  check("response_format is taken off as before", out.response_format === undefined);
}
{
  const out = send("Be brief.");
  check(
    "a string system message gets the instruction appended as before",
    out.messages[0].content ===
      "Be brief.\n\nRespond only with valid JSON. Do not include any text before or after the JSON object.",
    JSON.stringify(out.messages[0].content)
  );
}

process.exit(failed > 0 ? 1 : 0);
