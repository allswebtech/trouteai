// Path decisions for src/proxy.ts. Kept free of imports so it can be unit-checked alone.
//
// The proxy runs on every page (for the CSP nonce), but the authz pipeline must run for
// exactly the paths of the authz entries of the proxy matcher. These regexes mirror what
// Next.js compiles for those entries ("/", the dashboard and home pages with their sub-paths,
// "/api/:path*", and the client aliases v1, v1beta, chat, responses, codex, models, plus
// connect, quota and embed): non-empty segments, optional trailing slash, an optional
// "/_next/data/<id>" prefix and an optional transport suffix (.json / .rsc / segment
// prefetch), checked against the raw and the URL-decoded path, as Next.js does. The aliases
// match in any letter case: the rewrites in next.config.mjs route "/V1/..." to the handler
// too, so the pipeline must run for every spelling the rewrites accept.

const SEGMENTS = "(?:\\/[^\\/#\\?]+?(?:\\/[^\\/#\\?]+?)*)?";

const LEGACY_AUTHZ_PATTERNS: ReadonlyArray<RegExp> = [
  /^(?:\/\/?index)?\/?$/, // "/"
  ...["dashboard", "home", "api"].map(
    (name) => new RegExp(`^\\/${name}${SEGMENTS}\\/?$`) // "/name" and "/name/:path*"
  ),
  // Client aliases and the other pipeline pages: any letter case (see above).
  ...["v1", "v1beta", "chat", "responses", "codex", "connect", "quota", "embed"].map(
    (name) => new RegExp(`^\\/${name}${SEGMENTS}\\/?$`, "i")
  ),
  /^\/models\/?$/i, // "/models"
];

// Pages inside the authz set: they render HTML and get the nonce CSP. The quota embed is not
// one of them: it sends its own frame-ancestors policy.
const DASHBOARD_PAGE_PATTERNS: ReadonlyArray<RegExp> = [
  new RegExp(`^\\/dashboard${SEGMENTS}\\/?$`),
  new RegExp(`^\\/home${SEGMENTS}\\/?$`),
  new RegExp(`^\\/connect${SEGMENTS}\\/?$`),
  new RegExp(`^\\/quota${SEGMENTS}\\/?$`),
];

const NEXT_DATA_PREFIX = /^\/_next\/data\/[^/]+/;
const TRANSPORT_SUFFIX = /(?:\.json|\.rsc|\.segments\/.+\.segment\.rsc)\/?$/;

function pathCandidates(pathname: string): string[] {
  const candidates = [pathname];
  try {
    const decoded = decodeURIComponent(pathname);
    if (decoded !== pathname) candidates.push(decoded);
  } catch {
    // Undecodable path: Next.js only matches the raw form too.
  }
  for (const candidate of [...candidates]) {
    const unprefixed = candidate.replace(NEXT_DATA_PREFIX, "");
    for (const form of unprefixed === candidate ? [candidate] : [candidate, unprefixed]) {
      if (!candidates.includes(form)) candidates.push(form);
      const stripped = form.replace(TRANSPORT_SUFFIX, "");
      if (!candidates.includes(stripped)) candidates.push(stripped);
    }
  }
  return candidates;
}

function matchesAny(pathname: string, patterns: ReadonlyArray<RegExp>): boolean {
  return pathCandidates(pathname).some((path) => patterns.some((re) => re.test(path)));
}

/** True for the paths the authz pipeline runs on (the authz entries of the proxy matcher). */
export function isAuthzPipelinePath(pathname: string): boolean {
  return matchesAny(pathname, LEGACY_AUTHZ_PATTERNS);
}

/** True for page paths inside the authz set that render HTML (dashboard, connect, quota). */
export function isDashboardPagePath(pathname: string): boolean {
  return matchesAny(pathname, DASHBOARD_PAGE_PATTERNS);
}
