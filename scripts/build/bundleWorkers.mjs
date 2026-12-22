// The server starts these files by path in a worker thread or a child process, so they are not
// in the Next build: each is bundled here, next to its source, as one ESM .js file (the package
// is "type": "module"). Their resolvers look for `<install root>/<path>.js` first (app.cjs runs
// from the install root); without it a worker loads the .ts source, whose `@/` imports Node
// cannot resolve, and fails (no call-log details, usage reports off the server's thread, health
// checks or log exports).
// The outputs are git-ignored and shipped in the npm package (package.json "files": src/, open-sse/).
import fs from "node:fs";
import path from "node:path";

export const WORKER_ENTRIES = [
  "src/lib/usage/callLogArtifactWorker",
  "src/lib/usage/analyticsRowsWorker",
  "src/lib/db/healthCheckWorker",
  "src/lib/logExport/exportChild",
  "open-sse/services/compression/compressionWorker",
];

/**
 * Bundle every worker entry of WORKER_ENTRIES under rootDir. Only the runtime "dependencies"
 * stay external (an installed package has them beside the server); the devDependencies, which
 * the Next build bundles for the server too, and the tsconfig path aliases go into the bundle.
 * @param {string} rootDir the repository (install) root
 * @returns {Promise<string[]>} the written .js paths, relative to rootDir
 */
export async function bundleWorkers(rootDir) {
  const { build } = await import("esbuild");
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8"));
  const runtime = Object.keys(pkg.dependencies || {});
  const external = [...runtime, ...runtime.map((name) => `${name}/*`)];
  const written = [];
  for (const entry of WORKER_ENTRIES) {
    await build({
      entryPoints: [path.join(rootDir, `${entry}.ts`)],
      outfile: path.join(rootDir, `${entry}.js`),
      bundle: true,
      platform: "node",
      format: "esm",
      external,
      // Bundled CommonJS packages call require(): an ESM file has none of its own.
      banner: {
        js: 'import { createRequire as __workerRequire } from "node:module";\nconst require = __workerRequire(import.meta.url);',
      },
      tsconfig: path.join(rootDir, "tsconfig.json"),
      logLevel: "warning",
    });
    written.push(`${entry}.js`);
  }
  return written;
}
