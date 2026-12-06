// The auto-pipeline's stage prompts (src/domain/pipeline.ts, src/domain/prompts.ts): what each
// stage sends to the model. Run from the repository root, with a throwaway data folder:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-pipeline-prompts.mts
import { buildPipelineConfig, executePipeline, type TaskType } from "../../src/domain/pipeline.ts";

let n = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  n++;
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

const PLACEHOLDER = /\{[a-z_]+\}/;

async function run(taskType: TaskType, answers: Record<string, string>) {
  const sent: Array<{ system: string; user: string }> = [];
  const result = await executePipeline(
    buildPipelineConfig("Write a haiku about rain", taskType),
    async ({ messages }) => {
      const system = messages.find((m) => m.role === "system")?.content ?? "";
      const user = messages.find((m) => m.role === "user")?.content ?? "";
      sent.push({ system, user });
      const stage = system.startsWith("You are a planning")
        ? "plan"
        : system.startsWith("You are a quality")
          ? "reflect"
          : system.startsWith("You are a corrective")
            ? "fix"
            : "execute";
      return { text: answers[stage] ?? "" };
    }
  );
  return { sent, result };
}

const PASS_VERDICT = '{"status":"pass","confirmation":"ok"}';

for (const taskType of ["simple", "medium", "math", "reasoning", "creative"] as TaskType[]) {
  const { sent, result } = await run(taskType, { execute: "Rain on the roof", reflect: PASS_VERDICT });
  const first = sent[0]?.user ?? "";
  check(
    `${taskType}: the execute prompt has no unfilled placeholder`,
    !PLACEHOLDER.test(first),
    JSON.stringify(first.slice(0, 60))
  );
  check(`${taskType}: the execute prompt holds the request`, first.includes("Write a haiku about rain"));
  check(`${taskType}: the answer is the execute text`, result.text === "Rain on the roof", result.text);
}

// The code pipeline: the plan reaches the execute prompt (unchanged).
{
  const { sent } = await run("code", {
    plan: "1. Think 2. Write",
    execute: "done",
    reflect: PASS_VERDICT,
  });
  check("code: the plan reaches the execute prompt", (sent[1]?.user ?? "").startsWith("1. Think 2. Write\n"));
  check(
    "code: no stage prompt has an unfilled placeholder",
    sent.every((s) => !PLACEHOLDER.test(s.user)),
    sent.map((s) => s.user.slice(0, 30)).join(" | ")
  );
  check("code: fix is skipped after a pass", sent.length === 3, String(sent.length));
}

console.log(`${n - failed}/${n} passed`);
process.exit(failed > 0 ? 1 : 0);
