// The menu places on the dashboard layout: every page of version 1.0.11 still answers at its old
// address; every menu item leads to a page that exists, once; every item and group has its word;
// a menu choice a person made is kept, and the minimal list older versions stored on their own is
// no choice (every item shows). In-process, no server.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-menu-places.mts
import fs from "node:fs";
import path from "node:path";

const visibility = await import("../../src/shared/constants/sidebarVisibility.ts");
const {
  SIDEBAR_SECTIONS,
  SIDEBAR_CHOICE_MADE_KEY,
  getSectionItems,
  isUntouchedMinimalMenu,
  normalizeHiddenSidebarItems,
} = visibility;

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const read = (file: string) => fs.readFileSync(file, "utf8");
const appDir = path.resolve("src/app/(dashboard)");
const hasPage = (href: string) =>
  fs.existsSync(path.join(appDir, href.split("?")[0].replace(/^\//, ""), "page.tsx"));

// ── Old addresses ────────────────────────────────────────────────────────────────────────────
// The 36 pages of version 1.0.11 (its menu items), the two that came with its new menu, and the
// addresses older menus and phone bars linked to.
const PAGES = [
  "/home",
  "/dashboard/providers",
  "/dashboard/combos",
  "/dashboard/api-manager",
  "/dashboard/endpoint",
  "/dashboard/combos/live",
  "/dashboard/quota",
  "/dashboard/costs/quota-share",
  "/dashboard/system/proxy",
  "/dashboard/analytics",
  "/dashboard/analytics/combo-health",
  "/dashboard/analytics/utilization",
  "/dashboard/cache",
  "/dashboard/provider-stats",
  "/dashboard/costs",
  "/dashboard/costs/pricing",
  "/dashboard/costs/budget",
  "/dashboard/activity",
  "/dashboard/logs",
  "/dashboard/logs/proxy",
  "/dashboard/logs/console",
  "/dashboard/logs/timeline",
  "/dashboard/audit",
  "/dashboard/health",
  "/dashboard/runtime",
  "/dashboard/playground",
  "/dashboard/settings/general",
  "/dashboard/settings/appearance",
  "/dashboard/settings/security",
  "/dashboard/settings/ai",
  "/dashboard/settings/routing",
  "/dashboard/settings/resilience",
  "/dashboard/settings/advanced",
  "/dashboard/settings/feature-flags",
  "/dashboard/settings/cache",
  "/dashboard/settings/sidebar",
];
check("the list holds the 36 pages", new Set(PAGES).size === 36);
const OLD_ADDRESSES = [
  ...PAGES,
  "/dashboard/combos/playground",
  "/dashboard/settings",
  "/dashboard/system",
  "/dashboard/limits",
  "/dashboard/usage",
  "/dashboard/more",
];
const gone = OLD_ADDRESSES.filter((address) => !hasPage(address));
check("every old address has its page", gone.length === 0, gone.join(" "));
const more = read(path.join(appDir, "dashboard/more/page.tsx"));
check("the old phone More page sends to Home", /redirect\("\/home"\)/.test(more));

const analyticsPage = read(path.join(appDir, "dashboard/analytics/page.tsx"));
check(
  "the old Usage addresses with ?tab= land on their tab",
  ["utilization", "combo-health", "cache-health"].every((tab) =>
    new RegExp(`tab === "${tab}"`).test(analyticsPage)
  )
);

// ── The menu ─────────────────────────────────────────────────────────────────────────────────
type Item = ReturnType<typeof getSectionItems>[number];
const items = SIDEBAR_SECTIONS.flatMap((section) => getSectionItems(section)) as Item[];
check("the menu has items", items.length > 0, String(items.length));
check("no menu item is listed twice", new Set(items.map((item) => item.id)).size === items.length);
const noPage = items.filter((item) => !hasPage(item.href)).map((item) => item.href);
check("every menu item leads to a page that exists", noPage.length === 0, noPage.join(" "));

const en = JSON.parse(read("src/i18n/messages/en.json"));
const noLabel = items.filter((item) => typeof en.sidebar?.[item.i18nKey] !== "string").map((i) => i.id);
check("every menu item has its word", noLabel.length === 0, noLabel.join(" "));
const noTitle = SIDEBAR_SECTIONS.filter(
  (section) => section.titleKey && typeof en.sidebar?.[section.titleKey] !== "string"
).map((section) => section.id);
check("every group has its heading word", noTitle.length === 0, noTitle.join(" "));

// ── A choice is kept; the stored minimal list of older versions is no choice ─────────────────
const LEGACY_MINIMAL = [
  "endpoints", "combos-live", "quota", "costs-quota-share", "analytics-combo-health",
  "analytics-utilization", "cache", "provider-stats", "activity", "logs", "logs-proxy",
  "logs-console", "logs-timeline", "health", "runtime", "costs", "costs-pricing", "costs-budget",
  "audit", "playground", "settings-general", "settings-appearance", "settings-ai",
  "settings-routing", "settings-resilience", "settings-advanced", "settings-security",
  "settings-feature-flags", "settings-cache", "settings-sidebar",
];
check(
  "the minimal list of 1.0.12 and 1.0.13 without a choice mark is no choice",
  isUntouchedMinimalMenu(LEGACY_MINIMAL, undefined)
);
check("the same list with a choice mark is a choice", !isUntouchedMinimalMenu(LEGACY_MINIMAL, true));
check("a list with one item hidden is a choice", !isUntouchedMinimalMenu(["audit"], undefined));
check(
  "ids that are no menu item are dropped from a saved hidden list",
  normalizeHiddenSidebarItems(["no-such-page", "logs", 7, null]).join() === "logs"
);

const sidebarTab = read(path.join(appDir, "dashboard/settings/components/SidebarTab.tsx"));
check(
  "a save on the Menu page carries the choice mark",
  /SIDEBAR_CHOICE_MADE_KEY/.test(sidebarTab) &&
    /JSON\.stringify\(\{\s*\.\.\.updates,\s*\[SIDEBAR_CHOICE_MADE_KEY\]: true\s*\}\)/.test(sidebarTab)
);

const { getSettings, updateSettings } = await import("../../src/lib/db/settings.ts");
type Stored = Record<string, unknown>;
const fresh = (await getSettings()) as Stored;
check("a fresh install shows every item", (fresh.hiddenSidebarItems as string[]).length === 0);
await updateSettings({ hiddenSidebarItems: LEGACY_MINIMAL });
const old = (await getSettings()) as Stored;
check("a stored minimal list of 1.0.13 shows every item", (old.hiddenSidebarItems as string[]).length === 0);
await updateSettings({ hiddenSidebarItems: LEGACY_MINIMAL, [SIDEBAR_CHOICE_MADE_KEY]: true });
const marked = (await getSettings()) as Stored;
check(
  "the same list saved on the Menu page is kept",
  (marked.hiddenSidebarItems as string[]).join() === LEGACY_MINIMAL.join(),
  (marked.hiddenSidebarItems as string[]).join()
);
await updateSettings({ hiddenSidebarItems: ["logs", "health"] });
const chosen = (await getSettings()) as Stored;
check("hidden items he chose are kept", (chosen.hiddenSidebarItems as string[]).join() === "logs,health");

process.exit(failed ? 1 : 0);
