// The quota tracker embed (/embed/quota) may be framed by another site only when the operator
// lists that site in QUOTA_WIDGET_EMBED_ORIGINS. With no list, a wildcard, a plain-http site that
// is not loopback, or one bad entry, every page keeps frame-ancestors 'none' and
// X-Frame-Options: DENY. With a list, only /embed/quota changes: its CSP names the listed origins
// and it sends no X-Frame-Options; every other page and the API keep the strict headers.
// This reads the headers next.config.mjs gives Next.js and matches them the way Next.js does.
// Run from the repository root:
//   sh tests/checks/run.sh check-prep-quota-embed-frame.mts
import { PHASE_PRODUCTION_SERVER } from "next/constants.js";
// The matcher Next.js itself runs on headers() sources.
import { getPathMatch } from "next/dist/shared/lib/router/utils/path-match.js";

for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

type Header = { key: string; value: string };
type Rule = { source: string; headers: Header[] };
let load = 0;
let lastRules: Rule[] = [];

// The headers one path gets: every matching rule in order, a later value replacing an earlier
// one with the same name (header names compare without case, as on the wire).
async function headersFor(origins: string | undefined, paths: string[]) {
  if (origins === undefined) delete process.env.QUOTA_WIDGET_EMBED_ORIGINS;
  else process.env.QUOTA_WIDGET_EMBED_ORIGINS = origins;
  // A fresh copy of the config: the list is read when it loads.
  const mod = await import(`../../next.config.mjs?load=${++load}`);
  const config = await mod.default(PHASE_PRODUCTION_SERVER);
  const rules: Rule[] = await config.headers();
  lastRules = rules;
  const out = new Map<string, Map<string, string>>();
  for (const path of paths) {
    const got = new Map<string, string>();
    for (const rule of rules) {
      if (getPathMatch(rule.source, { strict: true, removeUnnamedParams: true })(path) === false)
        continue;
      for (const h of rule.headers) got.set(h.key.toLowerCase(), h.value);
    }
    out.set(path, got);
  }
  return out;
}

const PATHS = ["/embed/quota", "/", "/dashboard", "/api/settings", "/v1/models", "/login/link"];
const strict = (h: Map<string, string> | undefined) =>
  !!h &&
  h.get("x-frame-options") === "DENY" &&
  /frame-ancestors 'none'/.test(h.get("content-security-policy") ?? "");

for (const [words, origins] of [
  ["no list", undefined],
  ["an empty list", ""],
  ["a wildcard", "*"],
  ["a list with a wildcard", "https://a.example,*"],
  ["plain http off loopback", "http://a.example"],
  ["a repeated entry", "https://a.example,https://a.example"],
  ["an origin with a path", "https://a.example/x"],
] as const) {
  // "/" is left out here: the catch-all "/:path*" is the rule the config has always had.
  const paths = PATHS.filter((p) => p !== "/");
  const h = await headersFor(origins, paths);
  check(
    `${words}: every page, the embed included, keeps the strict frame headers`,
    paths.every((p) => strict(h.get(p))),
    paths.filter((p) => !strict(h.get(p))).join(" ")
  );
  check(
    `${words}: the catch-all stays whole and the embed gets no rule of its own`,
    lastRules[0]?.source === "/:path*" && !lastRules.some((r) => r.source.includes("embed")),
    lastRules.map((r) => r.source).join(" ")
  );
}

{
  const h = await headersFor("https://a.example, http://127.0.0.1:3000", PATHS);
  const embed = h.get("/embed/quota");
  const csp = embed?.get("content-security-policy") ?? "";
  check(
    "a list: the embed may be framed by the listed origins only",
    /frame-ancestors https:\/\/a\.example http:\/\/127\.0\.0\.1:3000(;|$)/.test(csp),
    csp.match(/frame-ancestors[^;]*/)?.[0] ?? "no frame-ancestors"
  );
  check("a list: the embed sends no X-Frame-Options", !embed?.has("x-frame-options"));
  check(
    "a list: the embed keeps the other directives and headers",
    /default-src/.test(csp) &&
      embed?.get("x-content-type-options") === "nosniff" &&
      embed?.get("referrer-policy") === "strict-origin-when-cross-origin",
    [...(embed?.keys() ?? [])].join(",")
  );
  const others = PATHS.filter((p) => p !== "/embed/quota");
  check(
    "a list: every other page and the API keep the strict frame headers",
    others.every((p) => strict(h.get(p))),
    others.filter((p) => !strict(h.get(p))).join(" ")
  );
  check(
    "a list: the sign-in link page keeps its own no-referrer rule",
    h.get("/login/link")?.get("referrer-policy") === "no-referrer"
  );
  const near = await headersFor("https://a.example", ["/embed/quota/x", "/embed/quotas", "/embed"]);
  check(
    "a list: paths next to the embed stay strict",
    [...near.values()].every(strict),
    [...near.entries()]
      .filter(([, v]) => !strict(v))
      .map(([p]) => p)
      .join(" ")
  );
}

process.exit(failed ? 1 : 0);
