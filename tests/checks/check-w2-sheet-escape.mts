// A sheet opened from another sheet (the model picker over the combo form) closes alone on
// Escape: the sheet under it, with its unsaved edits, stays open. A single sheet still closes on
// Escape, and once the top sheet is gone Escape closes the one under it.
// Since the dashboard moved to the kit Dialog (Radix), the layer stack does this: Radix gives
// Escape to the top layer only and closes it through onOpenChange(false). This check holds the
// sheet to that path: it renders through the kit Dialog, closes only when the dialog asks to
// close, keeps no Escape listener of its own (one on the document would close every open sheet
// at once) and does not take Escape away from the layer stack.
// In-process, no server and no page: the sheet runs on a small stand-in for React's hooks and
// a small stand-in for the page's document.
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-sheet-escape.mts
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

// The page's document: the body the sheets mark, and the keydown listeners in their order.
const listeners: Array<{ type: string; fn: (e: Any) => void }> = [];
(globalThis as Any).document = {
  body: { dataset: {}, classList: { add() {}, remove() {} }, style: {} },
  activeElement: null,
  addEventListener(type: string, fn: (e: Any) => void) {
    listeners.push({ type, fn });
  },
  removeEventListener(type: string, fn: (e: Any) => void) {
    const at = listeners.findIndex((l) => l.type === type && l.fn === fn);
    if (at !== -1) listeners.splice(at, 1);
  },
};
// Modal reads the focused element while it renders the open transition.
(globalThis as Any).HTMLElement ??= class HTMLElement {};

const { IntlProvider } = await import("next-intl");
const { default: Modal } = await import("../../src/shared/components/Modal.tsx");
const { Dialog, DialogContent } = await import("@trouteai/ui-kit/dialog");
const messages = JSON.parse(fs.readFileSync("src/i18n/messages/en.json", "utf8"));

const React: Any = (ReactModule as Any).default ?? ReactModule;
const internals = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
const contextValues = new Map<unknown, unknown>();

// One component on stand-in hooks: state and refs by call order, effects run once after the first
// render, their clean-ups when it is taken away.
function mount(render: () => unknown) {
  const slots: Any[] = [];
  const effects: Array<() => unknown> = [];
  const cleanups: Array<() => void> = [];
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
        for (const fn of effects) {
          const cleanup = fn();
          if (typeof cleanup === "function") cleanups.push(cleanup as () => void);
        }
      }
      return tree;
    },
    unmount() {
      for (const cleanup of cleanups.reverse()) cleanup();
    },
  };
}

// The translations, as the dashboard's provider gives them.
{
  const provider = mount(() =>
    IntlProvider({ locale: "en", messages, timeZone: "UTC", children: null } as Any)
  ) as Any;
  const el: Any = provider.render();
  contextValues.set(el.type, el.props.value);
  if (el.type?._context) contextValues.set(el.type._context, el.props.value);
}

function findAll(node: Any, pred: (el: Any) => boolean, out: Any[] = []): Any[] {
  if (node == null || typeof node === "boolean") return out;
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, pred, out);
    return out;
  }
  if (typeof node === "object" && "props" in node) {
    if (pred(node)) out.push(node);
    findAll(node.props?.children, pred, out);
  }
  return out;
}

const closed: string[] = [];
const sheet = (name: string, isOpen = true) => {
  const m = mount(() =>
    Modal({ isOpen, onClose: () => closed.push(name), title: name, children: null } as Any)
  );
  const tree: Any = m.render();
  return { m, tree };
};

{
  closed.length = 0;
  const { m, tree } = sheet("settings");
  check(
    "the sheet renders through the kit Dialog",
    tree?.type === Dialog,
    String(tree?.type?.name)
  );
  check("an open sheet tells the Dialog it is open", tree?.props?.open === true);
  tree?.props?.onOpenChange?.(false);
  check(
    "the Dialog asking to close (Escape) closes the sheet once",
    closed.join(",") === "settings",
    closed.join(",")
  );
  closed.length = 0;
  tree?.props?.onOpenChange?.(true);
  check("the Dialog opening does not close the sheet", closed.length === 0, closed.join(","));
  const content = findAll(tree, (el) => el.type === DialogContent)[0];
  check("the sheet content is the kit DialogContent", !!content);
  let escapeKept = true;
  content?.props?.onEscapeKeyDown?.({
    key: "Escape",
    preventDefault() {
      escapeKept = false;
    },
    stopPropagation() {
      escapeKept = false;
    },
  });
  check("the sheet does not take Escape away from the layer stack", escapeKept);
  check(
    "the sheet adds no Escape listener of its own",
    listeners.filter((l) => l.type === "keydown").length === 0,
    `${listeners.length}`
  );
  m.unmount();
}
{
  closed.length = 0;
  const form = sheet("combo form");
  const picker = sheet("model picker");
  check(
    "two open sheets add no document Escape listener",
    listeners.filter((l) => l.type === "keydown").length === 0,
    `${listeners.length}`
  );
  // The layer stack closes the top sheet: its Dialog asks to close, the one under it does not.
  picker.tree?.props?.onOpenChange?.(false);
  check(
    "Escape in the picker closes the picker",
    closed.includes("model picker"),
    closed.join(",")
  );
  check(
    "Escape in the picker leaves the combo form open",
    !closed.includes("combo form"),
    closed.join(",")
  );
  picker.m.unmount();
  closed.length = 0;
  form.tree?.props?.onOpenChange?.(false);
  check(
    "with the picker gone, Escape closes the combo form",
    closed.join(",") === "combo form",
    closed.join(",")
  );
  form.m.unmount();
}
{
  const { tree } = sheet("closed sheet", false);
  check("a closed sheet tells the Dialog it is closed", tree?.props?.open === false);
}
check(
  "no listener is left after the sheets are gone",
  listeners.length === 0,
  `${listeners.length}`
);

process.exit(failed ? 1 : 0);
