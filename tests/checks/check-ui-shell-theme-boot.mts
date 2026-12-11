// The theme script that runs before the first paint (THEME_BOOT_SCRIPT in
// src/shared/utils/themeBootScript.ts): a stored choice is applied, and a stored value it cannot
// read (not the store's JSON) counts as nothing stored, so the system preference still applies
// instead of the page staying light until the bundle loads. Runs the real script against a
// stand-in page. In-process, no server. Run from the repository root:
//   sh tests/checks/run.sh check-ui-shell-theme-boot.mts
import vm from "node:vm";

const write = (line: string) => process.stdout.write(line + "\n");
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { THEME_BOOT_SCRIPT } = await import("../../src/shared/utils/themeBootScript.ts");

function run(stored: string | null, systemDark: boolean) {
  const classes = new Set<string>();
  const metas: Array<Record<string, string>> = [];
  const root = {
    classList: {
      toggle: (c: string, on: boolean) => (on ? classes.add(c) : classes.delete(c)),
    },
    dataset: {} as Record<string, string>,
    style: {} as Record<string, string>,
  };
  const makeMeta = () => {
    const attrs: Record<string, string> = {};
    const el = {
      name: "",
      setAttribute: (k: string, v: string) => void (attrs[k] = v),
      getAttribute: (k: string) => attrs[k] ?? null,
      hasAttribute: (k: string) => k in attrs,
      attrs,
    };
    metas.push(attrs);
    return el;
  };
  const document = {
    documentElement: root,
    querySelectorAll: () => [],
    createElement: makeMeta,
    head: { appendChild() {} },
  };
  const localStorage = { getItem: () => stored };
  const window = { matchMedia: () => ({ matches: systemDark }) };
  vm.runInNewContext(THEME_BOOT_SCRIPT, { document, localStorage, window });
  return { dark: classes.has("dark"), theme: root.dataset.theme, color: metas[0]?.content };
}

const store = (theme: string) => JSON.stringify({ state: { theme }, version: 0 });
let r = run(store("dark"), false);
check("a stored dark choice paints dark on a light system", r.dark && r.theme === "dark", JSON.stringify(r));
r = run(store("light"), true);
check("a stored light choice paints light on a dark system", !r.dark && r.theme === "light", JSON.stringify(r));
r = run(null, true);
check("nothing stored on a dark system paints dark", r.dark && r.theme === "dark", JSON.stringify(r));
r = run("dark", true);
check("an unreadable stored value on a dark system still paints dark", r.dark && r.theme === "dark", JSON.stringify(r));
r = run("{not json", false);
check("an unreadable stored value on a light system paints light", !r.dark && r.theme === "light", JSON.stringify(r));
check("the browser bar gets our dark page background", run(store("dark"), false).color === "#0d0f17");

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
