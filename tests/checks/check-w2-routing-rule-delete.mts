// Settings, Routing, model routing rules: Delete asks first, then sends DELETE. The rule leaves
// the list only when the server removed it; a refused delete (signed out, a server error) keeps
// the rule in the list, as it is still stored and still routes requests. A quick double press on
// Save stores a new rule once.
// In-process, no server and no page: the component runs on a small stand-in for React's hooks,
// the confirmation is pressed through the section's own confirm dialog, and fetch is a stand-in.
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-routing-rule-delete.mts
import fs from "node:fs";
import * as ReactModule from "react";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
type Any = any;

const { IntlProvider } = await import("next-intl");
const { ConfirmModal } = await import("../../src/shared/components/Modal.tsx");
const { default: ModelRoutingSection } =
  await import("../../src/shared/components/ModelRoutingSection.tsx");
const messages = JSON.parse(fs.readFileSync("src/i18n/messages/en.json", "utf8"));

const React: Any = (ReactModule as Any).default ?? ReactModule;
const internals = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
const contextValues = new Map<unknown, unknown>();

// One component on stand-in hooks: state and refs kept by call order, effects run once after the
// first render, contexts from contextValues.
function mount(render: () => unknown) {
  const slots: Any[] = [];
  const effects: Array<() => unknown> = [];
  let index = 0;
  let first = true;
  const effect = (fn: () => unknown) => {
    index++;
    if (first) effects.push(fn);
  };
  const dispatcher = {
    useState(init: unknown) {
      const i = index++;
      if (!(i in slots)) slots[i] = { value: typeof init === "function" ? (init as Any)() : init };
      const slot = slots[i];
      return [
        slot.value,
        (next: unknown) => {
          slot.value = typeof next === "function" ? (next as Any)(slot.value) : next;
        },
      ];
    },
    useRef(init: unknown) {
      const i = index++;
      if (!(i in slots)) slots[i] = { current: init };
      return slots[i];
    },
    useMemo(fn: () => unknown) {
      index++;
      return fn();
    },
    useCallback(fn: unknown) {
      index++;
      return fn;
    },
    useEffect: effect,
    useLayoutEffect: effect,
    useInsertionEffect: effect,
    useContext(ctx: Any) {
      return contextValues.has(ctx) ? contextValues.get(ctx) : ctx?._currentValue;
    },
    useId() {
      return `:r${index++}:`;
    },
    useSyncExternalStore(_subscribe: unknown, get: () => unknown) {
      return get();
    },
    useDebugValue() {},
  };
  return {
    render() {
      const previous = internals.H;
      internals.H = dispatcher;
      index = 0;
      let tree: unknown;
      try {
        tree = render();
      } finally {
        internals.H = previous;
      }
      if (first) {
        first = false;
        for (const fn of effects) fn();
      }
      return tree;
    },
  };
}

function findAll(node: Any, pred: (el: Any) => boolean, out: Any[] = []): Any[] {
  if (node == null || typeof node === "boolean") return out;
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, pred, out);
    return out;
  }
  if (typeof node === "object" && "props" in node) {
    if (pred(node)) out.push(node);
    // children, and elements passed in other props (a card's action, a dialog's footer)
    for (const value of Object.values(node.props ?? {})) {
      if (value && typeof value === "object") findAll(value, pred, out);
    }
  }
  return out;
}

const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
};

// The translations, as the dashboard's provider gives them.
{
  const provider = mount(() =>
    IntlProvider({ locale: "en", messages, timeZone: "UTC", children: null } as Any)
  ) as Any;
  const el: Any = provider.render();
  contextValues.set(el.type, el.props.value);
  if (el.type?._context) contextValues.set(el.type._context, el.props.value);
}

// fetch stand-in, set after the imports: one stored rule, and DELETE answers as each case says.
const calls: string[] = [];
const posted: string[] = [];
let deleteAnswer: number | "network" = 200;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
  const url = String(input);
  const method = init?.method || "GET";
  calls.push(`${method} ${url}`);
  if (method === "GET" && url === "/api/model-combo-mappings") {
    return json({
      mappings: [
        {
          id: "rule-1",
          pattern: "shop-*",
          comboId: "combo-1",
          comboName: "alpha",
          priority: 0,
          enabled: true,
          description: "",
        },
      ],
    });
  }
  if (method === "GET" && url === "/api/settings") return json({ hidePaidModels: false });
  if (method === "POST" && url === "/api/model-combo-mappings") {
    posted.push(String(init?.body ?? ""));
    return json({ mapping: { id: `rule-${posted.length + 1}` } }, 201);
  }
  if (method === "DELETE" && url === "/api/model-combo-mappings/rule-1") {
    if (deleteAnswer === "network") throw new TypeError("fetch failed");
    return deleteAnswer === 200
      ? json({ success: true })
      : json({ error: "refused" }, deleteAnswer);
  }
  return json({ error: "not in this check" }, 404);
}) as typeof fetch;

const deleteLabel = messages.common.delete;
const deleteButtons = (tree: unknown) =>
  findAll(
    tree,
    (el) => el.props?.["aria-label"] === deleteLabel && typeof el.props?.onClick === "function"
  );

async function deleteOnce(answer: number | "network") {
  deleteAnswer = answer;
  calls.length = 0;
  const section = mount(() => ModelRoutingSection({ combos: [{ id: "combo-1", name: "alpha" }] }));
  section.render();
  await settle();
  const before = deleteButtons(section.render()).length;
  deleteButtons(section.render())[0]?.props.onClick();
  // The confirmation the section shows: read its question, press its confirm.
  const modal = findAll(
    section.render(),
    (el) => el.type === ConfirmModal && el.props?.isOpen === true
  )[0];
  const asked = String(modal?.props?.message?.props?.children ?? "");
  modal?.props?.onConfirm?.();
  await settle();
  const after = deleteButtons(section.render()).length;
  const sent = calls.filter((c) => c.startsWith("DELETE ")).length;
  return { before, after, sent, asked };
}

{
  const r = await deleteOnce(200);
  check("the list shows the stored rule", r.before === 1, `${r.before}`);
  check(
    "Delete asks first",
    r.asked === messages.settings.deleteRoutingRule,
    JSON.stringify(r.asked)
  );
  check("the confirmed delete sends one DELETE", r.sent === 1, `${r.sent}`);
  check("a removed rule leaves the list", r.after === 0, `${r.after}`);
}
{
  const r = await deleteOnce(404);
  check("a rule the server no longer has (404) leaves the list", r.after === 0, `${r.after}`);
}
for (const [answer, words] of [
  [500, "a server error"],
  [401, "a signed-out session (401)"],
  ["network", "no connection"],
] as const) {
  const r = await deleteOnce(answer);
  check(`${words}: one DELETE was sent`, r.sent === 1, `${r.sent}`);
  check(`${words}: the rule stays in the list`, r.after === 1, `${r.after} rows`);
}
// A new rule saved with a quick double press: React draws the form again between the two
// presses, as it does between two clicks; a press on a disabled button does nothing.
{
  calls.length = 0;
  posted.length = 0;
  const section = mount(() => ModelRoutingSection({ combos: [{ id: "combo-1", name: "alpha" }] }));
  section.render();
  await settle();
  const byText = (tree: unknown, text: string) =>
    findAll(
      tree,
      (el) => el.props?.children === text && typeof el.props?.onClick === "function"
    )[0];
  byText(section.render(), messages.settings.addRule)?.props.onClick();
  findAll(section.render(), (el) => el.props?.placeholder === "claude-sonnet*")[0]?.props.onChange({
    target: { value: "shop-new-*" },
  });
  // The combo field: the kit select labelled "Route to combo".
  findAll(
    section.render(),
    (el) =>
      el.props?.label === messages.settings.routeToCombo && typeof el.props?.onChange === "function"
  )[0]?.props.onChange({ target: { value: "combo-1" } });
  let presses = 0;
  for (let i = 0; i < 2; i++) {
    const save = byText(section.render(), messages.settings.save);
    if (save && !save.props.disabled) {
      save.props.onClick();
      presses++;
    }
  }
  await settle();
  check("the first press on Save is taken", presses >= 1, `${presses}`);
  check(
    "a double press on Save stores the rule once",
    posted.length === 1,
    `${posted.length} POST`
  );
}

check(
  "every request went to the dashboard routes of this page",
  calls.every((c) => / \/api\/(model-combo-mappings|settings)/.test(c)),
  calls.join(", ")
);

process.exit(failed ? 1 : 0);
