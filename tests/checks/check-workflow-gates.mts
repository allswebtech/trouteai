// The workflows still run what the package promises. Fails when the Install workflow's path filter
// misses a path the package holds (a change there would reach npm without an install from the
// tarball), when its Node matrix leaves out the oldest version package.json's engines allows, or
// when CI stops checking that llms.txt and llms-full.txt are made from the current docs.
import fs from "node:fs";
import path from "node:path";
import { load as yamlLoad } from "js-yaml";

const write = (line: string) => process.stdout.write(line + "\n");
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8");
const pkg = JSON.parse(read("package.json"));
const install = yamlLoad(read(".github/workflows/install.yml")) as any;
const ci = yamlLoad(read(".github/workflows/ci.yml")) as any;

// Every packed entry of "files" (not the exclusions, not the build output, which is made from
// the sources) must be matched by a path of the filter: the entry itself, or a "<folder>/**" over it.
const packed = (pkg.files as string[])
  .filter((entry) => !entry.startsWith("!") && !entry.startsWith(".build/"))
  .map((entry) => entry.replace(/\/$/, ""));
const covered = (paths: string[], entry: string) =>
  paths.some(
    (p) =>
      p === entry ||
      p === `${entry}/**` ||
      (p.endsWith("/**") && entry.startsWith(p.slice(0, -2)))
  );
for (const event of ["push", "pull_request"]) {
  const paths: string[] = install?.on?.[event]?.paths ?? [];
  const missing = packed.filter((entry) => !covered(paths, entry));
  check(`Install runs on a ${event} that changes any packed path`, missing.length === 0, missing.join(" "));
  const own = ["package.json", "package-lock.json"].filter((f) => !paths.includes(f));
  check(`Install runs on a ${event} that changes package.json or the lock`, own.length === 0, own.join(" "));
}

const floor = /^>=(\d+\.\d+\.\d+)/.exec(String(pkg.engines?.node ?? ""))?.[1];
const nodes: string[] = (install?.jobs?.install?.strategy?.matrix?.node ?? []).map(String);
check("engines starts with an exact lowest version", Boolean(floor), String(pkg.engines?.node));
check(
  "the Install matrix runs the lowest version engines allows",
  Boolean(floor) && nodes.includes(floor as string),
  `matrix ${nodes.join(", ")}, floor ${floor}`
);
const recommended = read(".nvmrc").trim();
check("the Install matrix runs the recommended version (.nvmrc)", nodes.includes(recommended), recommended);

const ciSteps: any[] = ci?.jobs?.test?.steps ?? [];
check(
  "CI checks that llms.txt and llms-full.txt are current",
  ciSteps.some((s) => /node scripts\/release\/llms-txt\.mjs --check\b/.test(String(s?.run ?? "")))
);

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
