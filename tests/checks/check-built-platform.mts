// Check that the production build still asks at run time which system it runs on. The build
// replaces some comparisons of `process.platform` with the answer of the computer that built it:
// 1.1.1, built on Linux, judged the command token by its mode bits on Windows too (every file is
// mode 666 there) and refused it, and its server looked for the data folder in the Linux place.
//
// The check lists every place in src/, open-sse/, scripts/ and bin/ that compares a value with
// "win32", "darwin" or "linux", finds each place's built copy through the build's source maps, and
// fails when the built copy no longer holds that comparison. A place in a file the build does not
// contain (run by Node as it is, never bundled) must be on NOT_BUNDLED below, with the reason.
// Mend for a lost place: compare runtimePlatform() (src/shared/utils/runtimePlatform.ts), or a
// parameter as scripts/dev/private-file.mjs does; `os.platform()` is answered at build time too.
// Places left folded on purpose, as in 1.1.1, are on LEFT_FOLDED with the reason: the check fails
// when one of them is no longer folded (or no longer there), and when the build's marker of a dropped
// branch ("TURBOPACK unreachable") shows up in the built copy of any other file (MARKER_ALLOWED
// names the few files whose marker comes from something else, with the reason). The marker catches
// the helper form (`const isWindows = () => process.platform === "win32"` and its calls), where the
// comparison itself survives and the branches at its calls are dropped.
// Only comparisons with a system name are looked at: `process.arch` is not.
// Needs `npm run build` first. Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-built-platform.mts
// BUILD_DIR=<folder> checks another build (default .build/next).
import fs from "node:fs";
import path from "node:path";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

// Files that compare the platform but are run by Node as they are, never bundled into the server,
// so their comparisons are made where they run. Each reason says who runs the file.
const NOT_BUNDLED: Record<string, string> = {
  "bin/trouteai.mjs": "the `trouteai` command itself, started by Node",
  "bin/cli/data-dir.mjs":
    "the command's and the start script's data folder rule (bin/, scripts/build/bootstrap-env.mjs)",
  "scripts/build/bootstrap-env.mjs": "run by the start script (scripts/dev/run-next.mjs) in Node",
  "scripts/build/buildExternals.mjs": "a build step, run by Node on the computer that builds",
  "scripts/release/publish.mjs": "the release script, run by Node by hand",
};

// Places the build answers for Linux and that stay so in this release, as they were in 1.1.1.
const LEFT_FOLDED: Record<string, string> = {
  "open-sse/executors/auggie.ts:260": "left as in 1.1.1 until tried on Windows",
  "open-sse/executors/devin-cli.ts:44": "left as in 1.1.1 until tried on Windows",
};
const MARKER = "TURBOPACK unreachable";
// Files whose built copy may hold the marker for a reason other than a platform comparison.
const MARKER_ALLOWED: Record<string, string> = {
  "open-sse/executors/tinycmsSigner.ts":
    "the browser branch of the wasm-bindgen `typeof window` accessor, dropped on the server; not a platform comparison",
};

const ROOT = process.cwd();
const SOURCE_DIRS = ["src", "open-sse", "scripts", "bin"];
const SOURCE_EXT = /\.(ts|tsx|mts|mjs|cjs|js)$/;
const LITERAL = `["'](win32|darwin|linux)["']`;
const COMPARISON = new RegExp(
  `(?:[!=]==?\\s*${LITERAL})|(?:${LITERAL}\\s*[!=]==?)|(?:\\bcase\\s+${LITERAL})`
);

type Place = { file: string; line: number; literal: string; text: string };

// The worker bundles (`<entry>.js` next to each WORKER_ENTRIES source) are made by `npm run build`
// from sources this walk already reads, and esbuild leaves their platform comparisons to run time:
// they are build output, not sources the Next build should contain.
const { WORKER_ENTRIES } = await import("../../scripts/build/bundleWorkers.mjs");
const WORKER_BUNDLES = new Set(
  (WORKER_ENTRIES as string[]).map((entry) => path.join(ROOT, `${entry}.js`))
);

function walk(dir: string, out: string[]) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    if (WORKER_BUNDLES.has(full)) continue;
    if (entry.isDirectory()) walk(full, out);
    else if (SOURCE_EXT.test(entry.name) && !/\.(test|spec)\./.test(entry.name)) out.push(full);
  }
}

const places: Place[] = [];
for (const dir of SOURCE_DIRS) {
  const files: string[] = [];
  walk(path.join(ROOT, dir), files);
  for (const full of files) {
    const rel = path.relative(ROOT, full).split(path.sep).join("/");
    fs.readFileSync(full, "utf8")
      .split("\n")
      .forEach((text, i) => {
        const code = text.replace(/\/\/.*$/, "");
        if (/^\s*\*/.test(code)) return;
        const m = COMPARISON.exec(code);
        if (m) places.push({ file: rel, line: i + 1, literal: m[1] || m[2] || m[3], text });
      });
  }
}

// ── Source maps ─────────────────────────────────────────────────────────────
const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_VALUE = new Map([...B64].map((c, i) => [c, i]));
function decodeVlq(segment: string): number[] {
  const out: number[] = [];
  let value = 0;
  let shift = 0;
  for (const c of segment) {
    const digit = B64_VALUE.get(c) ?? 0;
    value += (digit & 31) << shift;
    if (digit & 32) shift += 5;
    else {
      out.push(value & 1 ? -(value >>> 1) : value >>> 1);
      value = 0;
      shift = 0;
    }
  }
  return out;
}

// For every repository file in the build: the generated text of each of its source lines.
const builtLines = new Map<string, Map<number, string[]>>();
type PlainMap = { sources?: string[]; mappings?: string; sourceRoot?: string };
type Pos = { line: number; column: number };
const before = (a: Pos, b: Pos) => a.line < b.line || (a.line === b.line && a.column < b.column);
function readMap(mapFile: string) {
  const jsFile = mapFile.slice(0, -4);
  if (!fs.existsSync(jsFile)) return;
  let map: PlainMap & { sections?: Array<{ offset?: Partial<Pos>; map?: PlainMap }> };
  try {
    map = JSON.parse(fs.readFileSync(mapFile, "utf8"));
  } catch {
    return;
  }
  // next 16.5 writes index maps: one section per module, placed at its own offset in the chunk.
  // A section covers the generated text from its offset to the next section's offset.
  const parts: Array<{ map?: PlainMap; from: Pos }> = Array.isArray(map.sections)
    ? map.sections.map((s) => ({
        map: s.map,
        from: { line: s.offset?.line ?? 0, column: s.offset?.column ?? 0 },
      }))
    : [{ map, from: { line: 0, column: 0 } }];
  let generated: string[] | null = null;
  parts.forEach((part, k) => {
    const sm = part.map;
    if (!sm?.sources || typeof sm.mappings !== "string") return;
    const to = k + 1 < parts.length ? parts[k + 1].from : { line: Infinity, column: 0 };
    generated ??= fs.readFileSync(jsFile, "utf8").split("\n");
    readSection(mapFile, jsFile, generated, sm.sources, sm.mappings, sm.sourceRoot, part.from, to);
  });
}
function readSection(
  mapFile: string,
  jsFile: string,
  generated: string[],
  sources: string[],
  mappings: string,
  sourceRoot: string | undefined,
  from: Pos,
  to: Pos
) {
  const rels = sources.map((s) => {
    const abs = path.resolve(path.dirname(mapFile), sourceRoot || "", s);
    return path.relative(ROOT, abs).split(path.sep).join("/");
  });
  const wanted = rels.map((rel) => (places.some((p) => p.file === rel) ? rel : null));
  markersIn(jsFile, generated, mappings, rels, from, to);
  if (!wanted.some(Boolean)) return;
  let source = 0;
  let srcLine = 0;
  mappings.split(";").forEach((lineText, k) => {
    const genLine = from.line + k;
    let genCol = k === 0 ? from.column : 0;
    const segments: Array<{ col: number; source: number; line: number }> = [];
    for (const raw of lineText.split(",")) {
      if (!raw) continue;
      const v = decodeVlq(raw);
      genCol += v[0];
      if (v.length >= 4) {
        source += v[1];
        srcLine += v[2];
        segments.push({ col: genCol, source, line: srcLine });
      } else segments.push({ col: genCol, source: -1, line: -1 });
    }
    segments.forEach((seg, i) => {
      const file = seg.source >= 0 ? wanted[seg.source] : null;
      if (!file) return;
      // The segment's own text and a little on each side: a minifier's segment can start inside
      // the literal a comparison is made with.
      const end = i + 1 < segments.length ? segments[i + 1].col : seg.col + 200;
      const text = (generated[genLine] || "").slice(Math.max(0, seg.col - 16), end + 16);
      let lines = builtLines.get(file);
      if (!lines) builtLines.set(file, (lines = new Map()));
      const list = lines.get(seg.line + 1) || [];
      list.push(text);
      lines.set(seg.line + 1, list);
    });
  });
}
// Every marker of a dropped branch, by the repository file it was built from.
const markerFiles = new Map<string, number>();
function markersIn(
  jsFile: string,
  generated: string[],
  mappings: string,
  rels: string[],
  from: Pos,
  to: Pos
) {
  let source = 0;
  mappings.split(";").forEach((lineText, k) => {
    const genLine = from.line + k;
    const text = generated[genLine] || "";
    const at: number[] = [];
    for (let i = text.indexOf(MARKER); i >= 0; i = text.indexOf(MARKER, i + 1)) {
      const pos = { line: genLine, column: i };
      if (!before(pos, from) && before(pos, to)) at.push(i);
    }
    let genCol = k === 0 ? from.column : 0;
    const segments: Array<{ col: number; source: number }> = [];
    for (const raw of lineText.split(",")) {
      if (!raw) continue;
      const v = decodeVlq(raw);
      genCol += v[0];
      if (v.length >= 4) source += v[1];
      segments.push({ col: genCol, source: v.length >= 4 ? source : -1 });
    }
    for (const i of at) {
      let seg = -1;
      for (const s of segments) if (s.col <= i && s.source >= 0) seg = s.source;
      const file = seg >= 0 ? rels[seg] : `${path.relative(ROOT, jsFile)} (no source)`;
      markerFiles.set(file, (markerFiles.get(file) || 0) + 1);
    }
  });
}
function walkMaps(dir: string) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkMaps(full);
    else if (entry.name.endsWith(".js.map")) readMap(full);
    else if (
      entry.name.endsWith(".js") &&
      !fs.existsSync(`${full}.map`) &&
      fs.readFileSync(full, "utf8").includes(MARKER)
    )
      markerFiles.set(`${path.relative(ROOT, full)} (no source map)`, 1);
  }
}

const server = path.join(process.env.BUILD_DIR || path.join(".build", "next"), "server");
if (!fs.existsSync(server)) {
  check("the build is there", false, `${server} is missing: run npm run build first`);
} else {
  walkMaps(server);
  check("the source compares the platform somewhere", places.length > 0, `${places.length}`);

  const lost: string[] = [];
  const unknown: string[] = [];
  const leftFolded: string[] = [];
  const unfolded: string[] = [];
  let kept = 0;
  let notBundled = 0;
  let unused = 0;
  for (const p of places) {
    const where = `${p.file}:${p.line}`;
    const lines = builtLines.get(p.file);
    if (!lines) {
      if (NOT_BUNDLED[p.file]) notBundled++;
      else unknown.push(where);
      continue;
    }
    const built = (lines.get(p.line) || []).join(" ");
    const near = (from: number, to: number) => {
      for (let l = from; l <= to; l++) if (lines.has(l)) return true;
      return false;
    };
    let verdict: string;
    if (lines.has(p.line)) {
      verdict = new RegExp(`["']${p.literal}["']`).test(built) ? "kept" : "lost";
    } else {
      // The file is in the build, this line is not: either its code is unused (dropped whole)
      // or the comparison was answered at build time and the line folded away, with code of the
      // same function kept before and after it.
      verdict = near(p.line - 10, p.line - 1) && near(p.line + 1, p.line + 15) ? "lost" : "unused";
    }
    if (LEFT_FOLDED[where]) {
      // Folded: the comparison is gone from its line, or kept as a helper whose calls are answered.
      if (verdict === "kept" && !markerFiles.has(p.file)) unfolded.push(where);
      else leftFolded.push(where);
    } else if (verdict === "kept") kept++;
    else if (verdict === "unused") unused++;
    else lost.push(`${where} (${p.text.trim()})`);
  }
  console.log(
    `INFO  ${places.length} places: ${kept} kept in the build, ${leftFolded.length} left folded on purpose, ${notBundled} in files never bundled, ${unused} in code the build leaves out`
  );
  for (const where of leftFolded) console.log(`INFO  left folded: ${where}  (${LEFT_FOLDED[where]})`);
  for (const [file, n] of markerFiles) console.log(`INFO  "${MARKER}" ${n}x in the build of ${file}`);
  for (const p of places) console.log(`INFO  ${p.file}:${p.line}  ${p.text.trim()}`);
  check(
    "every place in a file the build does not contain is on NOT_BUNDLED with its reason",
    unknown.length === 0,
    unknown.join(", ")
  );
  check(
    "every built place still compares the platform at run time",
    lost.length === 0,
    lost.join("; ")
  );
  const missing = Object.keys(LEFT_FOLDED).filter(
    (where) => !places.some((p) => `${p.file}:${p.line}` === where)
  );
  check(
    "every place on LEFT_FOLDED is still a comparison with a system name",
    missing.length === 0,
    missing.join(", ")
  );
  check(
    "every place on LEFT_FOLDED is still folded in the build (else take it off the list)",
    unfolded.length === 0,
    unfolded.join(", ")
  );
  const leftFiles = new Set(Object.keys(LEFT_FOLDED).map((where) => where.replace(/:\d+$/, "")));
  for (const [file, why] of Object.entries(MARKER_ALLOWED))
    if (markerFiles.has(file)) console.log(`INFO  "${MARKER}" allowed in ${file}  (${why})`);
  const strayMarkers = [...markerFiles.keys()].filter(
    (file) => !leftFiles.has(file) && !MARKER_ALLOWED[file]
  );
  check(
    `"${MARKER}" is only in the built copies of files on LEFT_FOLDED or MARKER_ALLOWED`,
    strayMarkers.length === 0,
    strayMarkers.join(", ")
  );
  const staleAllow = Object.keys(NOT_BUNDLED).filter(
    (file) => builtLines.has(file) || !places.some((p) => p.file === file)
  );
  check(
    "NOT_BUNDLED names only files that compare the platform and are not in the build",
    staleAllow.length === 0,
    staleAllow.join(", ")
  );
}

console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
