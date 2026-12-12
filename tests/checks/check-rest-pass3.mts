// Pass-3 rules of the 1.2.0 port for the root files and scripts:
// - docs/openapi.yaml (the API reference the API endpoints page reads through /api/openapi/spec):
//   it parses, names only routes this tree has, every $ref resolves, no operation of a removed
//   feature is left, it ships in the npm package;
// - scripts/build/sync-env.mjs: a run without rootDir finds the package root, an explicit rootDir
//   wins, and the oauth scope only plans keys of the OAuth section.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-rest-pass3.mts
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as yaml from "js-yaml";

const say = (line: string) => process.stdout.write(line + "\n");
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  say(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

// ── The API reference ────────────────────────────────────────────────────
const specText = fs.readFileSync("docs/openapi.yaml", "utf8");
type Spec = {
  openapi?: string;
  paths?: Record<string, Record<string, unknown>>;
  tags?: Array<{ name: string }>;
  components?: Record<string, Record<string, unknown>>;
};
let spec: Spec = {};
try {
  spec = yaml.load(specText) as Spec;
  check("the reference parses as OpenAPI 3.1", spec.openapi === "3.1.0");
} catch (error) {
  check("the reference parses as OpenAPI 3.1", false, String(error));
}
const paths = Object.keys(spec.paths || {});
check("it has paths", paths.length > 100, String(paths.length));

const routeFiles = new Set<string>();
const routeFileOf = new Map<string, string>();
const walk = (dir: string) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (entry.name === "route.ts") {
      const route = full
        .slice("src/app".length, -"/route.ts".length)
        .split(path.sep)
        .join("/")
        .replace(/\[[^\]]+\]/g, "[x]");
      routeFiles.add(route);
      routeFileOf.set(route, full);
    }
  }
};
walk("src/app/api");
const asRoute = (p: string) => p.replace(/\{[^}]+\}/g, "[x]");
const orphans = paths.filter(
  (p) => !routeFiles.has(asRoute(p)) && !routeFiles.has(asRoute("/api" + p))
);
check(
  "every path in it is a route of this tree",
  orphans.length === 0,
  orphans.slice(0, 8).join(" ")
);

// Every documented method has a handler: the route file exports it (function, const or re-export).
const METHODS = ["get", "post", "put", "patch", "delete", "head", "options"];
const handlersOf = (route: string): Set<string> => {
  const file = routeFileOf.get(route);
  const src = file ? fs.readFileSync(file, "utf8") : "";
  const found = new Set<string>();
  for (const m of src.matchAll(/export\s+(?:async\s+)?(?:function|const|let)\s+([A-Z]+)\b/g))
    found.add(m[1].toLowerCase());
  for (const m of src.matchAll(/export\s*\{([^}]*)\}/g))
    for (const name of m[1].split(","))
      found.add((name.split(/\s+as\s+/).pop() || "").trim().toLowerCase());
  return found;
};
const noHandler: string[] = [];
for (const [p, ops] of Object.entries(spec.paths || {})) {
  const route = routeFiles.has(asRoute(p)) ? asRoute(p) : asRoute("/api" + p);
  if (!routeFiles.has(route)) continue;
  const have = handlersOf(route);
  for (const method of Object.keys(ops || {}).filter((k) => METHODS.includes(k)))
    if (!have.has(method)) noHandler.push(`${method.toUpperCase()} ${p}`);
}
check(
  "every documented operation has a handler in its route",
  noHandler.length === 0,
  noHandler.slice(0, 8).join(", ")
);

const refs = new Set<string>();
const collect = (node: unknown) => {
  if (Array.isArray(node)) node.forEach(collect);
  else if (node && typeof node === "object")
    for (const [k, v] of Object.entries(node)) {
      if (k === "$ref" && typeof v === "string") refs.add(v);
      else collect(v);
    }
};
collect(spec);
const unresolved = [...refs].filter((ref) => {
  const m = ref.match(/^#\/components\/([^/]+)\/(.+)$/);
  return !m || !spec.components?.[m[1]]?.[m[2]];
});
check("every $ref resolves", unresolved.length === 0, unresolved.slice(0, 5).join(" "));

const usedTags = new Set<string>();
for (const ops of Object.values(spec.paths || {}))
  for (const op of Object.values(ops || {}))
    for (const t of ((op as { tags?: string[] })?.tags || []) as string[]) usedTags.add(t);
const idleTags = (spec.tags || []).map((t) => t.name).filter((t) => !usedTags.has(t));
check("every listed tag has an operation", idleTags.length === 0, idleTags.join(", "));

const removed = paths.filter((p) =>
  /\/(mcp|a2a|acp|skills|agent-skills|memory|tunnels|services|plugins|webhooks|evals|vnc-session|gamification|radar|cloud)(\/|$)/.test(
    p
  )
);
check("no operation of a removed feature is left", removed.length === 0, removed.join(" "));
const lending = specText.split("\n").filter((line) => /lending|borrowMode/i.test(line));
check(
  "no field of the removed quota lending is described",
  lending.length === 0,
  lending.slice(0, 3).join(" | ").trim()
);
// Built from pieces so that this file itself carries none of the names it looks for.
const forbidden = new RegExp(
  [
    ["om", "ni[-_ ]?route"],
    ["9[-_ ]?rou", "ter"],
    ["cheaper[-_ ]?infer", "ence"],
    ["ke", "ak"],
    ["github\\.", "com/"],
    ["\\(#\\d{2,6}", "\\)"],
    ["/ho", "me/"],
    ["/Us", "ers/"],
  ]
    .map((parts) => parts.join(""))
    .join("|"),
  "i"
);
check("no upstream name, issue number or private path in it", !forbidden.test(specText));
check(
  "the Try It description names the same prefixes as the route",
  specText.includes('pattern: "^/(?:api/|v1/|v1beta/)"')
);
const pkg = JSON.parse(fs.readFileSync("package.json", "utf8")) as { files?: string[] };
check("it ships in the npm package", (pkg.files || []).includes("docs/openapi.yaml"));

// ── sync-env ─────────────────────────────────────────────────────────────
const { getEnvSyncPlan, syncEnv } = await import("../../scripts/build/sync-env.mjs");
const own = getEnvSyncPlan({ scope: "full" });
check(
  "without rootDir the plan reads the package root's .env.example",
  own.available === fs.existsSync(".env.example") && own.available === true
);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "check-sync-env-"));
const none = getEnvSyncPlan({ rootDir: dir });
check(
  "a folder without .env.example: nothing to plan",
  none.available === false && none.added === 0
);
fs.writeFileSync(
  path.join(dir, ".env.example"),
  [
    "PORT=20128",
    "JWT_SECRET=",
    "# ── OAUTH PROVIDER CREDENTIALS ──",
    "SOME_CLIENT_ID=abc # a comment",
    'QUOTED="x # kept"',
    "# Provider User-Agent Overrides",
    "AFTER_SECTION=1",
    "",
  ].join("\n")
);
const full = getEnvSyncPlan({ rootDir: dir });
check("an explicit rootDir wins", full.available === true && full.created === true);
const keys = full.missingEntries.map((e: { key: string }) => e.key).join(",");
check(
  "the full plan has every key, a blank secret generated",
  keys === "PORT,JWT_SECRET,SOME_CLIENT_ID,QUOTED,AFTER_SECTION" &&
    full.missingEntries.some(
      (e: { key: string; generated: boolean; value: string }) =>
        e.key === "JWT_SECRET" && e.generated && e.value.length === 128
    ),
  keys
);
const oauth = getEnvSyncPlan({ rootDir: dir, scope: "oauth" });
const oauthKeys = oauth.missingEntries.map(
  (e: { key: string; value: string }) => `${e.key}=${e.value}`
);
check(
  "the oauth plan has only the OAuth section, comments cut, quotes kept",
  oauthKeys.join(",") === "SOME_CLIENT_ID=abc,QUOTED=x # kept",
  oauthKeys.join(",")
);
const written = syncEnv({ rootDir: dir, quiet: true });
check(
  "a full sync makes .env from the example with the secret filled",
  written.created === true &&
    /^JWT_SECRET=[0-9a-f]{128}$/m.test(fs.readFileSync(path.join(dir, ".env"), "utf8"))
);
check("a second plan has nothing left to add", getEnvSyncPlan({ rootDir: dir }).added === 0);
fs.rmSync(dir, { recursive: true, force: true });

say(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
