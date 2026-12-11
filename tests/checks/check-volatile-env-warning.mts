// The start script warns when a .env inside an installed package (the working folder of the
// `trouteai` command after a global install) set a value that is in use: the next `npm i -g`
// deletes that folder. A checkout, a shadowed file, a copy of the template and the durable
// DATA_DIR/.env stay quiet. Temp folders only. From the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-volatile-env-warning.mts
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const write = (line: string) => process.stdout.write(line + "\n");
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const tmp = (label: string) =>
  fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `volatile-env-${label}-`)));

// ── the helper on its own ────────────────────────────────────────────────────
const { describeVolatileEnvWarning } = await import("../../bin/cli/utils/volatileEnvPath.mjs");
const installed = path.join(tmp("unit"), "lib", "node_modules", "trouteai");
fs.mkdirSync(installed, { recursive: true });
fs.writeFileSync(
  path.join(installed, ".env.example"),
  "# template\nPORT=20017\nREQUIRE_API_KEY=true\nJWT_SECRET=\n"
);
const envPath = path.join(installed, ".env");
const durableEnvPath = path.join(os.tmpdir(), "data", ".env");
const warn = (over: Record<string, unknown> = {}) =>
  describeVolatileEnvWarning({
    envPath,
    packageRoot: installed,
    durableEnvPath,
    suppliedKeys: true,
    suppliedValues: new Map([["PORT", "20999"]]),
    ...over,
  });

const text = warn();
check(
  "a changed value in an installed package's .env warns, naming both files",
  typeof text === "string" && text.includes(envPath) && text.includes(durableEnvPath),
  String(text)
);
check("a file that supplied nothing stays quiet", warn({ suppliedKeys: false }) === null);
check("the durable file itself stays quiet", warn({ envPath: durableEnvPath }) === null);
check(
  "a checkout (no node_modules in its path) stays quiet",
  warn({
    packageRoot: path.join(os.tmpdir(), "src", "trouteai"),
    envPath: path.join(os.tmpdir(), "src", "trouteai", ".env"),
  }) === null
);
check(
  "a .env outside the package folder stays quiet",
  warn({ envPath: path.join(path.dirname(installed), ".env") }) === null
);
check(
  "a folder that only starts with the package name is not inside it",
  warn({ envPath: path.join(`${installed}-old`, ".env") }) === null
);
check(
  "values equal to the template's stay quiet",
  warn({
    suppliedValues: new Map([
      ["PORT", "20017"],
      ["REQUIRE_API_KEY", "true"],
    ]),
  }) === null
);
check(
  "one value beside the template's defaults warns",
  warn({
    suppliedValues: new Map([
      ["PORT", "20017"],
      ["API_KEY_SECRET", "x"],
    ]),
  }) !== null
);
const noTemplate = path.join(tmp("bare"), "node_modules", "trouteai");
fs.mkdirSync(noTemplate, { recursive: true });
check(
  "a missing template never hides the warning",
  warn({
    packageRoot: noTemplate,
    envPath: path.join(noTemplate, ".env"),
    suppliedValues: new Map([["PORT", "20017"]]),
  }) !== null
);
check("no map of values: the supplied flag decides", warn({ suppliedValues: undefined }) !== null);

// ── through bootstrapEnv, from a copy laid out as a global install and as a checkout ──
const FILES = [
  "scripts/build/bootstrap-env.mjs",
  "scripts/build/sync-env.mjs",
  "bin/cli/data-dir.mjs",
  "bin/cli/utils/volatileEnvPath.mjs",
  ".env.example",
];
function layOut(root: string) {
  for (const rel of FILES) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.copyFileSync(path.join(repo, rel), path.join(root, rel));
  }
  return root;
}
const globalRoot = layOut(path.join(tmp("global"), "lib", "node_modules", "trouteai"));
const checkoutRoot = layOut(path.join(tmp("checkout"), "trouteai"));
type Bootstrap = (opts?: { quiet?: boolean }) => Record<string, string>;
const load = async (root: string): Promise<Bootstrap> =>
  (await import(pathToFileURL(path.join(root, "scripts/build/bootstrap-env.mjs")).href))
    .bootstrapEnv;
const globalBootstrap = await load(globalRoot);
const checkoutBootstrap = await load(checkoutRoot);

const KEYS = [
  "PORT",
  "NEXT_PUBLIC_BASE_URL",
  "REQUIRE_API_KEY",
  "DATA_DIR",
  "TROUTEAI_VOLATILE_CHECK",
];
const saved = { cwd: process.cwd(), env: Object.fromEntries(KEYS.map((k) => [k, process.env[k]])) };
/** Runs bootstrap in `cwd` with a fresh DATA_DIR; returns the bootstrap lines it wrote. */
function run(
  bootstrap: Bootstrap,
  cwd: string,
  envFile: string | null,
  env: Record<string, string> = {},
  quiet = false
) {
  for (const k of KEYS) delete process.env[k];
  const dataDir = tmp("data");
  process.env.DATA_DIR = dataDir;
  Object.assign(process.env, env);
  if (envFile !== null) fs.writeFileSync(path.join(cwd, ".env"), envFile);
  else fs.rmSync(path.join(cwd, ".env"), { force: true });
  const lines: string[] = [];
  const original = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array) => {
    lines.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  let merged: Record<string, string> = {};
  try {
    process.chdir(cwd);
    merged = bootstrap({ quiet });
  } finally {
    process.stderr.write = original;
    process.chdir(saved.cwd);
    for (const k of KEYS) {
      if (saved.env[k] === undefined) delete process.env[k];
      else process.env[k] = saved.env[k];
    }
  }
  return { out: lines.join(""), merged, dataDir };
}
const warned = (out: string) => out.includes("lives inside the installed package");

let r = run(globalBootstrap, globalRoot, "TROUTEAI_VOLATILE_CHECK=kept\n");
check(
  "global install: a value from the package .env warns and names DATA_DIR/.env",
  warned(r.out) &&
    r.out.includes(path.join(globalRoot, ".env")) &&
    r.out.includes(path.join(r.dataDir, ".env")),
  r.out.trim()
);
check(
  "global install: the value is still used this time",
  r.merged.TROUTEAI_VOLATILE_CHECK === "kept"
);
check(
  "the warning comes once per start",
  r.out.split("lives inside the installed package").length === 2
);

r = run(globalBootstrap, globalRoot, "TROUTEAI_VOLATILE_CHECK=file\n", {
  TROUTEAI_VOLATILE_CHECK: "shell",
});
check(
  "global install: a value the environment already sets stays quiet",
  !warned(r.out),
  r.out.trim()
);

r = run(globalBootstrap, globalRoot, fs.readFileSync(path.join(repo, ".env.example"), "utf8"));
check("global install: a copy of .env.example stays quiet", !warned(r.out), r.out.trim());

r = run(globalBootstrap, globalRoot, "# only comments\nJWT_SECRET=\n");
check("global install: a .env with no values stays quiet", !warned(r.out), r.out.trim());

r = run(globalBootstrap, globalRoot, null);
check("global install without a package .env stays quiet", !warned(r.out), r.out.trim());

r = run(globalBootstrap, globalRoot, "TROUTEAI_VOLATILE_CHECK=kept\n", {}, true);
check("quiet mode prints nothing", r.out === "", r.out.trim());

r = run(checkoutBootstrap, checkoutRoot, "TROUTEAI_VOLATILE_CHECK=kept\n");
check(
  "checkout: its own .env stays quiet",
  !warned(r.out) && r.merged.TROUTEAI_VOLATILE_CHECK === "kept",
  r.out.trim()
);

const linkParent = tmp("link");
const link = path.join(linkParent, "trouteai");
fs.symlinkSync(globalRoot, link);
r = run(globalBootstrap, link, "TROUTEAI_VOLATILE_CHECK=kept\n");
check("global install reached through a symlinked folder still warns", warned(r.out), r.out.trim());

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
