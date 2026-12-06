// The Grok Build executor (open-sse/executors/grok-cli.ts) repairs tool results that Grok's
// strict JSON parser refuses: a lone surrogate (half of an emoji, left when a tool output was
// cut) becomes U+FFFD. The pattern /[\uD800-\uDFFF]/g also matched both halves of a whole emoji,
// so a plain-text tool result such as "build ok 🎉" reached Grok as "build ok ��". Only a lone
// half must be replaced. Made-up tool results only. Run from the repository root:
//   sh tests/checks/run.sh check-w2-grok-cli-tool-output.mts
import { GrokCliExecutor } from "../../open-sse/executors/grok-cli.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

const executor = new GrokCliExecutor();
const outputOf = (output: unknown) => {
  const body = executor.transformRequest(
    "grok-4.5",
    {
      model: "grok-4.5",
      input: [
        { type: "function_call", call_id: "c1", name: "shop", arguments: "{}" },
        { type: "function_call_output", call_id: "c1", output },
      ],
    },
    true,
    {} as never
  ) as { input: Array<{ type: string; output?: unknown }> };
  return body.input.find((item) => item.type === "function_call_output")?.output;
};

{
  const got = outputOf("build ok \u{1F389}");
  check(
    "a whole emoji in a plain-text result stays",
    got === "build ok \u{1F389}",
    JSON.stringify(got)
  );
}
{
  const got = outputOf("cut \uD83D");
  check("a lone first half is replaced as before", got === "cut �", JSON.stringify(got));
}
{
  const got = outputOf("\uDE00 tail");
  check("a lone second half is replaced as before", got === "� tail", JSON.stringify(got));
}
{
  const got = outputOf("\uDE00😀\uD83D");
  check(
    "lone halves around a whole emoji are replaced, the emoji stays",
    got === "�😀�",
    JSON.stringify(got)
  );
}
{
  const got = outputOf('{"ok": true}');
  check("a JSON result is normalized as before", got === '{"ok":true}', JSON.stringify(got));
}
{
  const got = outputOf("plain words");
  check(
    "a plain-text result without emoji is unchanged",
    got === "plain words",
    JSON.stringify(got)
  );
}

process.exit(failed > 0 ? 1 : 0);
