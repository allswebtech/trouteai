// Settings, the address filter: "Block" puts the typed address on the block list and "Allow" on
// the allow list, also on the first press and right after the other button was used. Enter adds
// to the list of the button pressed last. In-process: the section runs on page-hooks.mts, its
// requests go to a stand-in that answers as the real route does.
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-ip-filter.mts
import { find, loadMessages, mount, settle, stubFetch, textOf } from "./page-hooks.mts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const words = loadMessages().settings;
const { default: IPFilterSection } =
  await import("../../src/app/(dashboard)/dashboard/settings/components/IPFilterSection.tsx");

const config = { enabled: true, mode: "whitelist", blacklist: [], whitelist: [], tempBans: [] };
const sent = stubFetch(() => ({ body: config }));
const lastPut = () => sent.filter((r) => r.method === "PUT").at(-1)?.body ?? null;

async function open() {
  const page = mount(IPFilterSection);
  page.render();
  await settle();
  return page;
}
async function typeAndPress(page: ReturnType<typeof mount>, address: string, label: string) {
  let tree = page.render();
  const input = find(tree, (el) => typeof el.props.onKeyDown === "function");
  input?.props.onChange({ target: { value: address } });
  tree = page.render();
  const button = find(tree, (el) => typeof el.props.onClick === "function" && textOf(el) === label);
  button?.props.onClick();
  await settle();
  return !!input && !!button;
}

{
  const page = await open();
  const found = await typeAndPress(page, "203.0.113.7", words.allow);
  const body = lastPut();
  check("the add field and the Allow button are on the page", found);
  check(
    "Allow on a page just opened puts the address on the allow list",
    body?.addWhitelist === "203.0.113.7" && !("addBlacklist" in body),
    JSON.stringify(body)
  );

  await typeAndPress(page, "198.51.100.9", words.block);
  const after = lastPut();
  check(
    "Block right after Allow puts the address on the block list",
    after?.addBlacklist === "198.51.100.9" && !("addWhitelist" in after),
    JSON.stringify(after)
  );

  // Enter adds to the list of the button pressed last (Block).
  let tree = page.render();
  const input = find(tree, (el) => typeof el.props.onKeyDown === "function");
  input?.props.onChange({ target: { value: "192.0.2.4" } });
  tree = page.render();
  find(tree, (el) => typeof el.props.onKeyDown === "function")?.props.onKeyDown({ key: "Enter" });
  await settle();
  const enter = lastPut();
  check(
    "Enter adds to the list of the button pressed last",
    enter?.addBlacklist === "192.0.2.4",
    JSON.stringify(enter)
  );
}
{
  const page = await open();
  await typeAndPress(page, "203.0.113.20", words.block);
  const body = lastPut();
  check(
    "Block on a page just opened puts the address on the block list",
    body?.addBlacklist === "203.0.113.20" && !("addWhitelist" in body),
    JSON.stringify(body)
  );
}

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
