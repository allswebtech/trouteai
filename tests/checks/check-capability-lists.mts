// Two lists the model capability lookup reads, kept as upstream has them (no network, temporary
// DATA_DIR): antigravity's Gemini 4, Claude Sonnet 4.x and gpt-oss models think, so the name
// heuristic must not deny their reasoning (only the tab completion surface and the non-chat
// surfaces stay denied); and models.dev's `opencode` entry is OpenCode Zen, so its synced
// capabilities and prices are written under `opencode-zen` only. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-capability-lists.mts
import { supportsReasoning } from "../../src/lib/modelCapabilities.ts";
import { MODELS_DEV_PROVIDER_MAP } from "../../src/lib/modelsDevSync/transform.ts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

for (const model of [
  "gemini-4-carbon-high",
  "gemini-4-neon-low",
  "gemini-3.8-flash",
  "claude-sonnet-4-6",
  "claude-sonnet-4-5",
  "gpt-oss-120b-medium",
]) {
  check(`antigravity/${model} keeps reasoning`, supportsReasoning(`antigravity/${model}`) === true);
  check(
    `antigravity/${model} keeps reasoning (provider and model)`,
    supportsReasoning({ provider: "antigravity", model }) === true
  );
}
check(
  "antigravity tab completion has no reasoning",
  supportsReasoning("antigravity/tab_flash") === false
);
check("a speech model has no reasoning", supportsReasoning("openai/whisper-1") === false);
check("an empty model name keeps the default", supportsReasoning("") === true);

const opencode = MODELS_DEV_PROVIDER_MAP.opencode;
check(
  "models.dev opencode maps to opencode-zen only",
  JSON.stringify(opencode) === JSON.stringify(["opencode-zen"]),
  JSON.stringify(opencode)
);
check(
  "models.dev opencode-go keeps both ids",
  JSON.stringify(MODELS_DEV_PROVIDER_MAP["opencode-go"]) ===
    JSON.stringify(["opencode-go", "opencode-zen"])
);

write(failed ? `FAILED ${failed}` : "ALL PASS");
process.exit(failed ? 1 : 0);
