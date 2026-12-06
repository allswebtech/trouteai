// Image downloads: Freepik and Kie fetch the finished file with a 50 MB / 60 s limit, while
// Haiper, Ideogram and Leonardo got the 20 MB / 15 s default, so a large or slow image failed
// there only. The three now pass the same options. The check reads the provider sources.
// Run from the repository root:
//   sh tests/checks/run.sh check-should-image-download-limits.mts
import fs from "node:fs";
import path from "node:path";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
const dir = path.join(import.meta.dirname, "../../open-sse/handlers/imageGeneration/providers");
const limits = /fetchRemoteImage\(\w+, \{\s*maxBytes: 50 \* 1024 \* 1024,\s*timeoutMs: 60_000,\s*\}\)/;
check("Freepik downloads with 50 MB / 60 s (the reference)", limits.test(fs.readFileSync(path.join(dir, "freepik.ts"), "utf8")));
for (const name of ["haiper", "ideogram", "leonardo"]) {
  const src = fs.readFileSync(path.join(dir, `${name}.ts`), "utf8");
  const calls = src.match(/fetchRemoteImage\(/g)?.length ?? 0;
  check(`${name}: every download passes 50 MB / 60 s`, calls > 0 && (src.match(new RegExp(limits, "g"))?.length ?? 0) === calls, `${calls} calls`);
}
process.exit(failed ? 1 : 0);
