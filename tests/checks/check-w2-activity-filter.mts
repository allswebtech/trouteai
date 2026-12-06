// Activity page: the feed asks for level=high, so it holds only the actions in
// HIGH_LEVEL_ACTIONS. Each filter button keeps the rows whose action starts with its prefixes.
// The Settings button must keep the settings rows the server writes ("settings.update",
// "settings.update_failed"). In-process, no server.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-activity-filter.mts
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { HIGH_LEVEL_ACTIONS } = await import("../../src/lib/audit/highLevelActions.ts");
const { matchesCategory } = await import(
  "../../src/app/(dashboard)/dashboard/activity/components/EventTypeFilter.tsx"
);

const feed = [...HIGH_LEVEL_ACTIONS];
const kept = (category: string) => feed.filter((action) => matchesCategory(action, category));

check("All keeps every action of the feed", kept("all").length === feed.length);
check(
  "Settings keeps the settings rows of the feed",
  kept("settings").join(",") === "settings.update,settings.update_failed",
  `kept: ${kept("settings").join(",") || "none"}`
);
check("Settings does not keep a provider row", !matchesCategory("provider.credentials.created", "settings"));
check(
  "Providers, Auth and Quota still keep their rows",
  kept("providers").length > 0 &&
    kept("providers").every((a) => a.startsWith("provider.")) &&
    kept("auth").length > 0 &&
    kept("auth").every((a) => a.startsWith("auth.")) &&
    kept("quota").length > 0 &&
    kept("quota").every((a) => a.startsWith("quota."))
);
check("an empty action matches no filter but All", !matchesCategory("", "settings") && matchesCategory("", "all"));

process.exit(failed ? 1 : 0);
