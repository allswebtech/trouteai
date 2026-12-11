// API manager, a key's access page, Behaviour tab: the key's default priority in a busy combo's
// queue (interactive, normal, background). The page reads it from the stored key, offers the three
// choices, and sends the choice in the save (PATCH /api/keys/<id>). A stored value it does not know
// counts as normal. In-process, no server: the tab is run on page-hooks.mts.
// Run from the repository root:
//   sh tests/checks/run.sh check-ui-pages-key-priority.mts
import fs from "node:fs";
import { find, findAll, mount, textOf } from "./page-hooks.mts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const DIR = "src/app/(dashboard)/dashboard/api-manager/[id]/access";
const { createInitialFormState, buildApiKeyAccessPayload } = await import(
  `../../${DIR}/useApiKeyAccessForm.ts`
);
const { default: BehaviourTab } = await import(`../../${DIR}/tabs/BehaviourTab.tsx`);

const key = (defaultPriority?: unknown) => ({ id: "k1", name: "shop", defaultPriority }) as never;

for (const level of ["interactive", "normal", "background"]) {
  const state = createInitialFormState(key(level));
  check(`a key stored as ${level} opens as ${level}`, state.defaultPriority === level);
  const payload = buildApiKeyAccessPayload(state, key(level), null);
  check(`the save sends ${level}`, payload.defaultPriority === level, String(payload.defaultPriority));
}
for (const odd of [undefined, null, "", "urgent", 3]) {
  const state = createInitialFormState(key(odd));
  check(`a stored ${JSON.stringify(odd)} counts as normal`, state.defaultPriority === "normal");
}
check("a page without a key opens as normal", createInitialFormState(null).defaultPriority === "normal");

// The tab: three choices; the one stored is pressed; a press sets the choice.
const picked: string[] = [];
const noop = () => {};
const props = {
  formState: { ...createInitialFormState(key("background")) },
  setNoLog: noop,
  setAutoResolve: noop,
  setStreamDefaultMode: noop,
  setDefaultPriority: (level: string) => picked.push(level),
  setCompressionEnabled: noop,
  setCompressionEngines: noop,
  setChaosModeEnabled: noop,
  setAllowUsageCommand: noop,
  setBypassProviderQuotaPolicyEnabled: noop,
};
const page = mount(BehaviourTab as never, props);
page.render();
const tree = page.render();
const section = findAll(tree, (el) => typeof el.type === "function").find(
  (el) => (el.type as { name?: string }).name === "DefaultPrioritySelector"
);
check("the Behaviour tab shows the default priority choice", !!section);
const choice = section ? mount(section.type as never, section.props).render() : null;
const buttons = findAll(choice, (el) => typeof el.props.onClick === "function");
const labels = buttons.map((b) => textOf(b));
check(
  "it offers Interactive, Normal and Background",
  JSON.stringify(labels) === JSON.stringify(["Interactive", "Normal", "Background"]),
  labels.join(", ")
);
const pressed = buttons.filter((b) => b.props["aria-pressed"] === true).map((b) => textOf(b));
check("the stored choice is the pressed one", pressed.length === 1 && pressed[0] === "Background", pressed.join(","));
find(choice, (el) => typeof el.props.onClick === "function" && textOf(el) === "Interactive")?.props.onClick();
check("a press sets the choice", picked.length === 1 && picked[0] === "interactive", picked.join(","));

const editor = fs.readFileSync(`${DIR}/ApiKeyAccessEditorClient.tsx`, "utf8");
check(
  "the access page hands the setter to the tab",
  /setDefaultPriority=\{form\.setDefaultPriority\}/.test(editor)
);

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
