// The dark and light button: the dashboard header holds it (as in 1.0.11), it is at
// least 44 px on touch, one press changes the theme (also from the system choice) and the choice is
// kept for the next load. The Settings, Appearance choice uses the same store, so both show one
// state. In-process, no server: the store runs on a small stand-in for the page.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-theme-button.mts
import fs from "node:fs";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const head = fs.readFileSync("src/shared/components/Header.tsx", "utf8");
const toggle = fs.readFileSync("src/shared/components/ThemeToggle.tsx", "utf8");
const appearance = fs.readFileSync(
  "src/app/(dashboard)/dashboard/settings/components/AppearanceTab.tsx",
  "utf8"
);
const toggleTag = head.match(/<ThemeToggle[^>]*\/>/)?.[0] ?? "";
check("the header renders the theme button", toggleTag !== "" && !head.includes("!isE2EMode && <ThemeToggle"));
check(
  "it sits in the right actions before the badges",
  head.indexOf("<ThemeToggle") !== -1 &&
    head.indexOf("<DegradationBadge") !== -1 &&
    head.indexOf("<ThemeToggle") < head.indexOf("<DegradationBadge")
);
const css = fs.readFileSync("src/app/globals.css", "utf8");
const coarseAt = css.indexOf("@media (pointer: coarse)");
// The touch block alone, up to its own closing brace.
let coarse = "";
if (coarseAt !== -1) {
  let depth = 0;
  for (let i = css.indexOf("{", coarseAt); i !== -1 && i < css.length; i++) {
    if (css[i] === "{") depth++;
    else if (css[i] === "}" && --depth === 0) {
      coarse = css.slice(css.indexOf("{", coarseAt) + 1, i);
      break;
    }
  }
}
// A rule of the touch block whose selectors cover every button (switches, boxes and radios keep
// their drawn size) and whose body sets min-height 44px. ThemeToggle draws the shared Button.
const coversButtons = [...coarse.matchAll(/([^{}]+)\{([^{}]*)\}/g)].some(
  ([, sel, body]) =>
    sel.split(",").some((x) => /^button(:not\(\[role="(switch|checkbox|radio)"\]\))*$/.test(x.trim())) &&
    /min-height:\s*44px/.test(body)
);
check(
  "it is 44 px on touch (the press rule covers every button)",
  /<Button\b/.test(toggle) && coversButtons
);
check("it has a label and a title for both states", /switchToLightMode/.test(toggle) && /switchToDarkMode/.test(toggle));
check("Settings, Appearance uses the same theme hook", /useTheme/.test(appearance));

// A small stand-in for the page: storage, the root element and the system preference.
const store = new Map<string, string>();
const classes = new Set<string>();
let systemDark = false;
const g = globalThis as Record<string, unknown>;
g.localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
};
g.window = {
  localStorage: g.localStorage,
  matchMedia: () => ({
    matches: systemDark,
    addEventListener() {},
    removeEventListener() {},
  }),
};
g.document = {
  documentElement: {
    classList: {
      add: (c: string) => classes.add(c),
      remove: (c: string) => classes.delete(c),
      contains: (c: string) => classes.has(c),
      toggle: (c: string, on?: boolean) => {
        const next = on ?? !classes.has(c);
        if (next) classes.add(c);
        else classes.delete(c);
        return next;
      },
    },
    dataset: {} as Record<string, string>,
    style: { setProperty() {}, removeProperty() {} },
    setAttribute() {},
    removeAttribute() {},
  },
  head: { appendChild() {} },
  querySelectorAll: () => [],
  createElement: () => ({ setAttribute() {}, getAttribute: () => null }),
};

const { THEME_CONFIG } = await import("../../src/shared/constants/appConfig.ts");
const { default: useThemeStore } = await import("../../src/store/themeStore.ts");
// What the button does: ThemeToggle calls setTheme(isDark ? "light" : "dark").
const press = () => {
  const { theme, setTheme } = useThemeStore.getState();
  const isDark = theme === "dark" || (theme === "system" && systemDark);
  setTheme(isDark ? "light" : "dark");
};
check("the button calls setTheme with the opposite of what shows", /setTheme\(isDark \? "light" : "dark"\)/.test(toggle));

useThemeStore.getState().setTheme("light");
press();
check("one press from light turns dark", useThemeStore.getState().theme === "dark" && classes.has("dark"));
const saved = JSON.parse(store.get(THEME_CONFIG.storageKey) ?? "{}");
check("the choice is kept in storage", saved?.state?.theme === "dark", String(saved?.state?.theme));
await useThemeStore.persist.rehydrate();
check("a reload brings it back", useThemeStore.getState().theme === "dark");
press();
check("a second press turns light", useThemeStore.getState().theme === "light" && !classes.has("dark"));
useThemeStore.getState().setTheme("system");
systemDark = true;
press();
check("from the system choice on a dark system one press turns light", useThemeStore.getState().theme === "light");

process.exit(failed ? 1 : 0);
