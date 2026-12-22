// The worker threads and child processes the server starts by file path are bundled by
// `npm run build` (scripts/build/bundleWorkers.mjs) next to their sources. Without the bundle a
// worker loads its .ts source, whose `@/` imports Node cannot resolve, and every call-log write,
// health check or log export fails. After a build:
// - each bundle is there and imports only Node's built-ins and the runtime "dependencies" (an
//   installed package has no devDependencies), never a path alias;
// - each bundle that waits for its job loads in a Worker without an error;
// - the compression pool's resolver picks the bundle, not the .ts source the package also ships.
// Needs `npm run build` first. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-build-workers.mts
import fs from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { Worker } from "node:worker_threads";

const { WORKER_ENTRIES } = await import("../../scripts/build/bundleWorkers.mjs");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const root = process.cwd();
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const runtime = new Set(Object.keys(pkg.dependencies || {}));
const builtins = new Set(builtinModules);
const packageName = (spec: string) =>
  spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0];
const allowed = (spec: string) =>
  spec.startsWith("node:") || builtins.has(spec) || runtime.has(packageName(spec));

// Loaded in a Worker: the call-log, usage-report and compression workers, and the health check
// child, which waits for its job (the log-export child starts its export at once, so it is only
// read).
const THREADS = new Set([
  "src/lib/usage/callLogArtifactWorker",
  "src/lib/usage/analyticsRowsWorker",
  "src/lib/db/healthCheckWorker",
  "open-sse/services/compression/compressionWorker",
]);

check(
  "five worker entries are bundled",
  WORKER_ENTRIES.length === 5,
  String(WORKER_ENTRIES.length)
);
for (const entry of WORKER_ENTRIES as string[]) {
  const file = path.join(root, `${entry}.js`);
  const there = fs.existsSync(file);
  check(`${entry}.js is there`, there, there ? "" : "run npm run build first");
  if (!there) continue;
  const text = fs.readFileSync(file, "utf8");
  const specs = [
    ...text.matchAll(/^import\s[^;]*?from\s+"([^"]+)"/gm),
    ...text.matchAll(/^import\s+"([^"]+)"/gm),
  ].map((m) => m[1]);
  const wrong = [...new Set(specs.filter((spec) => !allowed(spec)))];
  check(
    `${entry}.js imports only built-ins and runtime dependencies`,
    specs.length > 0 && wrong.length === 0,
    wrong.join(", ")
  );
  check(`${entry}.js holds no path alias`, !/from\s+"(?:@\/|@trouteai\/)/.test(text), "");
  if (!THREADS.has(entry)) continue;
  const started = await new Promise<string>((resolve) => {
    const worker = new Worker(file);
    const timer = setTimeout(() => {
      void worker.terminate();
      resolve("online");
    }, 1500);
    worker.once("error", (error) => {
      clearTimeout(timer);
      void worker.terminate();
      resolve(`error: ${String(error?.message ?? error).slice(0, 200)}`);
    });
    worker.once("exit", (code) => {
      clearTimeout(timer);
      resolve(code === 0 ? "online" : `exit ${code}`);
    });
  });
  check(`${entry}.js loads in a worker thread`, started === "online", started);
}

// The server starts the bundle, not the source beside it (the package ships both): the
// compression pool's resolver picks the .js once a build made it.
{
  const { resolveWorkerFile } =
    await import("../../open-sse/services/compression/compressionWorkerPool.ts");
  const picked = resolveWorkerFile();
  check(
    "the compression pool starts compressionWorker.js after a build",
    picked.endsWith(path.join("compression", "compressionWorker.js")),
    picked
  );
}

process.exit(failed === 0 ? 0 : 1);
