// Every registry entry names the executor it needs. Executors are looked up by provider id
// (getExecutor), so an entry that names its own executor must have a specialized executor
// under its id; otherwise it falls back to the plain OpenAI-style DefaultExecutor without a
// word. Prints one FAIL line per entry that would fall back.
import { REGISTRY } from "../../open-sse/config/providers/index.ts";
import { hasSpecializedExecutor } from "../../open-sse/executors/index.ts";

// Executor names that mean "the plain OpenAI-style path is the intended one". cline names
// "openai" and is served by DefaultExecutor on purpose (its own case in executors/default.ts).
const PLAIN = new Set(["default", "openai-compatible", "openai"]);

let problems = 0;
let named = 0;
for (const [id, entry] of Object.entries(REGISTRY)) {
  if (PLAIN.has(entry.executor)) continue;
  named++;
  if (!hasSpecializedExecutor(id)) {
    problems++;
    console.log(
      `FAIL ${id}: registry names executor "${entry.executor}" but getExecutor("${id}") is the default one`
    );
  }
}

if (problems === 0) console.log(`PASS ${named} entries with a named executor all have one`);
