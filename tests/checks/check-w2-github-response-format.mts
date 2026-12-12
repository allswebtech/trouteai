// The GitHub Copilot executor (open-sse/executors/github.ts injectResponseFormat). For a Claude
// model on /chat/completions it writes the response_format into the system message, because
// that endpoint does not take response_format for Claude. It built the new text as
// `${m.content}\n\n...`, so a system message whose content is a list of parts became
// "[object Object]\n\n..." and the client's system text was lost. Made-up messages.
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-github-response-format.mts
import { GithubExecutor } from "../../open-sse/executors/github.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

const executor = new GithubExecutor();
// Every Claude id now goes to Copilot's native /v1/messages endpoint (the registry routes any
// claude-named model there), so the instruction is written by injectResponseFormat for the
// /chat/completions path; it is called directly here.
const send = (system: unknown) => ({
  messages: executor.injectResponseFormat(
    [
      { role: "system", content: system },
      { role: "user", content: "Hi" },
    ],
    { type: "json_object" }
  ) as Array<{ role: string; content: unknown }>,
});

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
{
  const out = executor.injectResponseFormat([{ role: "user", content: "Hi" }], {
    type: "json_object",
  }) as Array<{ role: string; content: unknown }>;
  check(
    "without a system message one is added first",
    out[0].role === "system" && out.length === 2 && String(out[0].content).includes("valid JSON")
  );
}
{
  const messages = [{ role: "user", content: "Hi" }];
  const same = executor.injectResponseFormat(messages, { type: "text" });
  check("a response_format with no instruction leaves the messages", same === messages);
}

process.exit(failed > 0 ? 1 : 0);
