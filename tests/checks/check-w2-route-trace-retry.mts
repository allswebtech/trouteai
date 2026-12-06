// Route trace (Analytics, Route trace tab): when the trace of the chosen request fails to load,
// the page shows an error card with Retry. Retry must ask for that trace again. Reloading only
// the request list keeps the same chosen request (so the trace is not asked for again) and clears
// the error, which leaves the page with neither the error nor the trace. In-process, no server:
// the check reads the page source.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-route-trace-retry.mts
import fs from "node:fs";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const page = fs.readFileSync(
  "src/app/(dashboard)/dashboard/analytics/RouteExplainabilityTab.tsx",
  "utf8"
);
const body = (start: string, end: string) => {
  const from = page.indexOf(start);
  const to = page.indexOf(end, from + start.length);
  return from >= 0 && to > from ? page.slice(from, to) : "";
};

const fetchLogs = body("const fetchLogs = useCallback(", "const fetchExplanation = useCallback(");
const fetchExplanation = body("const fetchExplanation = useCallback(", "useEffect(");
const errorCard = body('t("routeUnableToLoad")', 't("retry")');
const retry = errorCard.match(/onClick=\{([\s\S]*?)\}\s*className=/)?.[1] ?? "";

check("the page has the error card with its Retry button", errorCard !== "" && retry !== "");
check(
  "reloading the list keeps the chosen request when it is still listed",
  /if \(preferredId && data\.some\(\(log\) => log\.id === preferredId\)\)/.test(fetchLogs) &&
    /return preferredId;/.test(fetchLogs)
);
check("reloading the list clears the error", /setError\(null\);/.test(fetchLogs));
check(
  "a failed trace keeps the list, drops the trace and sets the error",
  /setError\(fetchError instanceof Error \? fetchError\.message : t\("routeExplainFailed"\)\)/.test(
    fetchExplanation
  ) && /setExplanation\(null\)/.test(fetchExplanation)
);
check(
  "the trace is asked for only when the chosen request changes",
  /fetchExplanation\(selectedId, controller\.signal\);[\s\S]*?\}, \[fetchExplanation, selectedId\]\);/.test(
    page
  )
);
check(
  "Retry asks for the trace again when the list is there",
  /logs\.length > 0 && selectedId \? fetchExplanation\(selectedId\)/.test(retry),
  `Retry runs: ${retry.trim()}`
);
check("Retry still reloads the list when the list failed", /: fetchLogs\(\)/.test(retry));

process.exit(failed ? 1 : 0);
