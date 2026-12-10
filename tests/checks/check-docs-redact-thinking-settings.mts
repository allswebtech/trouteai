// The settings that decide whether Claude thinking is redacted are documented where operators look:
// the README and .env.example. A new switch in the redact-thinking helper fails here until it is
// described in both. No network. Run from the repository root:
//   sh tests/checks/run.sh check-docs-redact-thinking-settings.mts
import { readFileSync } from "node:fs";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

const source = readFileSync("open-sse/executors/base/redactThinkingBeta.ts", "utf8");
const names = [...new Set(source.match(/TROUTEAI_[A-Z0-9_]+/g) || [])];
check("the helper reads at least two settings", names.length >= 2, names.join(" "));
const readme = readFileSync("README.md", "utf8");
const example = readFileSync(".env.example", "utf8");
for (const name of names) {
  check(`${name} is in README.md`, readme.includes(name));
  check(`${name} is in .env.example`, new RegExp(`^#?\\s*${name}=`, "m").test(example));
}

process.exit(failed ? 1 : 0);
