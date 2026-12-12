// Settings, Access: the bypass list for local-only routes. A list saved before a path was refused
// (it holds "/api/oauth/", which reaches spawn-capable routes) must not lock the page: the save
// leaves refused rows out, every row can be removed, a refused row says why it is ignored, and a
// refused prefix is never added to the draft. In-process, no server: the page runs on
// page-hooks.mts and fetch is a stand-in that refuses a spawn-capable prefix, as the schema does.
// Run from the repository root:
//   sh tests/checks/run.sh check-ui-pages-access-bypass.mts
import { find, findAll, loadMessages, mount, settle, stubFetch, textOf } from "./page-hooks.mts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const words = loadMessages().settings.authz;
const { isSpawnCapableBypassPrefix, SPAWN_CAPABLE_PREFIXES } = await import(
  "../../src/shared/constants/spawnCapablePrefixes.ts"
);
const { default: AuthzSection } = await import(
  "../../src/app/(dashboard)/dashboard/settings/components/AuthzSection.tsx"
);

const saved = ["/api/oauth/", "/api/my-route/"];
const sent = stubFetch((req) => {
  if (req.url === "/api/settings/authz-inventory") {
    return {
      body: {
        tiers: [],
        bypassEnabled: true,
        bypassPrefixes: saved,
        spawnCapablePrefixes: [...SPAWN_CAPABLE_PREFIXES],
      },
    };
  }
  if (req.method === "PATCH") {
    const list: string[] = req.body.localOnlyManageScopeBypassPrefixes ?? [];
    if (list.some((p) => isSpawnCapableBypassPrefix(p))) {
      return { status: 400, body: { error: { code: "BYPASS_PREFIX_NOT_ALLOWED" } } };
    }
    return { body: { ok: true } };
  }
  return { body: {} };
});

const page = mount(AuthzSection as never);
page.render();
await settle();
let tree = page.render();
// A row of the draft list (the read-only rows of spawn-capable paths have keys "locked:...").
const rowOf = (prefix: string) =>
  find(
    tree,
    (el) =>
      el.type === "li" &&
      (el as { key?: string }).key === prefix &&
      !!find(el, (c) => c.type === "code" && textOf(c) === prefix)
  );
const removeIn = (row: unknown) =>
  find(row, (el) => typeof el.props.onClick === "function" && textOf(el) === words.remove);

const refusedRow = rowOf("/api/oauth/");
check("the saved list is shown", !!refusedRow && !!rowOf("/api/my-route/"));
check(
  "the refused row says it is ignored and removed on save",
  !!refusedRow && textOf(refusedRow).includes(words.bypass.refused_saved_note)
);
check("Remove is not disabled on the refused row", removeIn(refusedRow)?.props.disabled === false);

// Adding a refused prefix: refused at once, the draft stays as it was.
const input = () =>
  find(tree, (el) => el.props.label === words.bypass.prefix.add && typeof el.props.onChange === "function");
input()?.props.onChange({ target: { value: "/api/oauth/kiro/" } });
tree = page.render();
find(
  tree,
  (el) => typeof el.props.onClick === "function" && textOf(el) === words.bypass.prefix.add
)?.props.onClick();
tree = page.render();
check("a refused prefix is not added", !rowOf("/api/oauth/kiro/"));
check(
  "the page says why",
  findAll(tree, (el) => el.props.role === "alert").some((el) =>
    textOf(el).includes(words.error.BYPASS_PREFIX_NOT_ALLOWED)
  )
);

// A good prefix is added; the save leaves the refused row out and is accepted.
input()?.props.onChange({ target: { value: "/api/other/" } });
tree = page.render();
find(
  tree,
  (el) => typeof el.props.onClick === "function" && textOf(el) === words.bypass.prefix.add
)?.props.onClick();
tree = page.render();
check("a good prefix is added", !!rowOf("/api/other/"));
find(tree, (el) => typeof el.props.onClick === "function" && textOf(el) === words.save)?.props.onClick();
tree = page.render();
const modal = () => find(tree, (el) => el.props.isOpen === true && "footer" in el.props);
find(modal(), (el) => el.props.type === "password")?.props.onChange({ target: { value: "pw" } });
tree = page.render();
await find(
  modal()?.props.footer,
  (el) => typeof el.props.onClick === "function" && textOf(el) === words.password.submit
)?.props.onClick();
await settle();
tree = page.render();
const patch = sent.filter((r) => r.method === "PATCH");
check(
  "the save sends the list without the refused row",
  patch.length === 1 &&
    JSON.stringify(patch[0].body.localOnlyManageScopeBypassPrefixes) ===
      JSON.stringify(["/api/my-route/", "/api/other/"]),
  JSON.stringify(patch.map((p) => p.body.localOnlyManageScopeBypassPrefixes))
);
check(
  "the save is accepted",
  findAll(tree, (el) => el.props.role === "status").some((el) => textOf(el).includes(words.saved))
);

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
