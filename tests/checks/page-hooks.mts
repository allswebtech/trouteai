// Runs a dashboard component function the way React does, with a small hook store of its own,
// so a check can press the buttons of a page and read the requests it sends. State set in one
// pass is seen in the next pass only, as in React; an effect runs after a pass in which its
// dependencies changed, the previous cleanup first.
// No DOM, no browser, no server. Used by checks; not a check itself (run.sh runs check-*.mts).
import fs from "node:fs";
import React from "react";
import { IntlProvider } from "use-intl";

type Json = any;
type Element = { type: unknown; props: Record<string, any> };

const internals = (React as Json).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
const CONTEXT = Symbol.for("react.context");

export function loadMessages(): Json {
  return JSON.parse(fs.readFileSync("src/i18n/messages/en.json", "utf8"));
}

type Hook = { deps?: unknown[]; cleanup?: unknown };
const same = (a?: unknown[], b?: unknown[]) =>
  !!a && !!b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));

export function mount(component: (props: Json) => unknown, props: Json = {}) {
  const slots: unknown[] = [];
  let pending: Array<() => unknown> = [];
  let index = 0;
  const contexts = new Map<unknown, unknown>();
  const next = () => index++;
  const dispatcher: Json = {
    useState(init: unknown) {
      const i = next();
      if (!(i in slots)) slots[i] = typeof init === "function" ? (init as () => unknown)() : init;
      const set = (value: unknown) => {
        slots[i] =
          typeof value === "function" ? (value as (p: unknown) => unknown)(slots[i]) : value;
      };
      return [slots[i], set];
    },
    useReducer(reducer: (s: unknown, a: unknown) => unknown, init: unknown) {
      const i = next();
      if (!(i in slots)) slots[i] = init;
      return [slots[i], (action: unknown) => (slots[i] = reducer(slots[i], action))];
    },
    useRef(value: unknown) {
      const i = next();
      if (!(i in slots)) slots[i] = { current: value };
      return slots[i];
    },
    // Kept while the dependencies stay the same (Object.is), as in React.
    useMemo(fn: () => unknown, deps?: unknown[]) {
      const i = next();
      const prev = slots[i] as { deps?: unknown[]; value: unknown } | undefined;
      if (prev && same(prev.deps, deps)) return prev.value;
      const value = fn();
      slots[i] = { deps, value };
      return value;
    },
    useCallback(fn: unknown, deps?: unknown[]) {
      return dispatcher.useMemo(() => fn, deps);
    },
    // Runs after the pass when the dependencies changed; the previous cleanup runs first.
    useEffect(fn: () => unknown, deps?: unknown[]) {
      const i = next();
      const prev = slots[i] as Hook | undefined;
      if (prev && same(prev.deps, deps)) return;
      const hook: Hook = { deps, cleanup: prev?.cleanup };
      slots[i] = hook;
      pending.push(() => {
        if (typeof hook.cleanup === "function") hook.cleanup();
        hook.cleanup = fn();
      });
    },
    useContext(ctx: Json) {
      return contexts.has(ctx) ? contexts.get(ctx) : ctx?._currentValue;
    },
    use(value: Json) {
      if (value?.$$typeof === CONTEXT) return dispatcher.useContext(value);
      throw new Error("page-hooks: use() of a promise is not supported");
    },
    useId() {
      return `:p${next()}:`;
    },
    useSyncExternalStore(_subscribe: unknown, getSnapshot: () => unknown) {
      next();
      return getSnapshot();
    },
    useDebugValue() {},
    useDeferredValue(value: unknown) {
      return value;
    },
    useTransition() {
      next();
      return [false, (fn: () => void) => fn()];
    },
  };
  dispatcher.useLayoutEffect = dispatcher.useEffect;
  dispatcher.useInsertionEffect = dispatcher.useEffect;

  const call = <T,>(fn: () => T): T => {
    const previous = internals.H;
    internals.H = dispatcher;
    try {
      return fn();
    } finally {
      internals.H = previous;
    }
  };

  // The words of the app, as the dashboard's provider gives them.
  index = 0;
  const intl = call(() =>
    IntlProvider({ locale: "en", timeZone: "UTC", messages: loadMessages(), children: null })
  ) as Element;
  contexts.set(intl.type, intl.props.value);
  slots.length = 0;

  return {
    render(): unknown {
      index = 0;
      const tree = call(() => component(props));
      const run = pending;
      pending = [];
      for (const effect of run) effect();
      return tree;
    },
  };
}

function* walk(node: unknown): Generator<Element> {
  if (Array.isArray(node)) {
    for (const child of node) yield* walk(child);
    return;
  }
  if (!node || typeof node !== "object" || !("props" in node)) return;
  const el = node as Element;
  yield el;
  yield* walk(el.props.children);
  for (const key of ["title", "sub", "subtitle", "trailing", "label"]) {
    if (el.props[key] && typeof el.props[key] === "object") yield* walk(el.props[key]);
  }
}

export function textOf(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (node && typeof node === "object" && "props" in node) {
    return textOf((node as Element).props.children);
  }
  return "";
}

export function findAll(tree: unknown, test: (el: Element) => boolean): Element[] {
  return [...walk(tree)].filter(test);
}

export function find(tree: unknown, test: (el: Element) => boolean): Element | undefined {
  return findAll(tree, test)[0];
}

export type Sent = { url: string; method: string; body: Json };

/** Replaces fetch: every request is kept, the answer comes from `answer`. */
type Answer = { status?: number; body: unknown };

export function stubFetch(answer: (req: Sent) => Answer | Promise<Answer>): Sent[] {
  const sent: Sent[] = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const raw = typeof init?.body === "string" ? init.body : "";
    const req: Sent = {
      url: String(input),
      method: (init?.method || "GET").toUpperCase(),
      body: raw ? JSON.parse(raw) : undefined,
    };
    sent.push(req);
    const { status = 200, body } = await answer(req);
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return sent;
}

/** Lets the awaited requests and the state they set finish. */
export async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
}
