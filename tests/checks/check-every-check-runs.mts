// Every check in tests/checks runs in test:all: the checks suite runs the folder (run.sh --suite),
// less the names in not-here.txt. This check fails when a name there has no file or no reason, when
// a "run by <script>" reason names a script that does not run the check, when a check file is
// neither in run.sh --list nor in not-here.txt, or when all.sh stops using --suite.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const write = (line: string) => process.stdout.write(line + "\n");
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../..");
const files = fs.readdirSync(here).filter((f) => /^check-.*\.mts$/.test(f)).sort();

const denied = new Map<string, string>();
const badLines: string[] = [];
for (const line of fs.readFileSync(path.join(here, "not-here.txt"), "utf8").split("\n")) {
  if (!line.trim() || line.startsWith("#")) continue;
  const m = line.match(/^(check-[a-z0-9-]+\.mts)\s+(\S.*)$/);
  if (!m) badLines.push(line);
  else denied.set(m[1], m[2].trim());
}
check("every line of not-here.txt is a check name and a reason", badLines.length === 0, badLines.join(" | "));
const missing = [...denied.keys()].filter((f) => !files.includes(f));
check("every name in not-here.txt is a file", missing.length === 0, missing.join(" "));

const wrong: string[] = [];
for (const [f, reason] of denied) {
  const m = reason.match(/^run by (\S+)$/);
  if (!m) continue;
  const script = path.join(root, m[1]);
  if (!fs.existsSync(script) || !fs.readFileSync(script, "utf8").includes(f)) wrong.push(`${f} -> ${m[1]}`);
}
check('every "run by <script>" script names its check', wrong.length === 0, wrong.join(" "));

const listed = execFileSync("sh", [path.join(here, "run.sh"), "--list"], { encoding: "utf8" })
  .split("\n")
  .filter(Boolean);
const neither = files.filter((f) => !listed.includes(f) && !denied.has(f));
check("every check file is run by the suite or named in not-here.txt", neither.length === 0, neither.join(" "));
const both = listed.filter((f) => denied.has(f));
check("no check is both in the suite and in not-here.txt", both.length === 0, both.join(" "));
check("this check is in the suite", listed.includes("check-every-check-runs.mts"));

const all = fs.readFileSync(path.join(root, "tests/all.sh"), "utf8");
check("the checks suite of all.sh runs run.sh --suite", /checks\) suite checks .*run\.sh"? --suite/.test(all));

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
