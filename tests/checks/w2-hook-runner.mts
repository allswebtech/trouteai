// A small stand-in for React's renderer, for checks that press buttons on a dashboard component
// without a browser. The component is called as a function while a plain hook table answers its
// useState / useRef / useMemo / useCallback / useContext calls; effects are not run. useContext
// answers every context with one next-intl value whose messages are empty, so t("key") gives "key".
// Not a check itself (run.sh runs only check-*.mts).
import * as React from "react";
import { _createCache, _createIntlFormatters } from "use-intl";

type Slot = { v?: unknown; current?: unknown };
const internals = (React as unknown as Record<string, { H: unknown }>)
  .__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;

const cache = _createCache();
const intl = {
  cache,
  formatters: _createIntlFormatters(cache),
  formats: undefined,
  getMessageFallback: ({ key }: { key: string }) => key,
  locale: "en",
  messages: {},
  onError: () => {},
  timeZone: "UTC",
};
// One value for every context: next-intl reads the fields above, next/navigation's useRouter
// reads a router (AppRouterContext) and a layout node (LayoutRouterContext); other contexts
// (the page head) find nothing they use and do nothing.
const pushed: string[] = [];
const contextValue = {
  ...intl,
  push: (href: string) => pushed.push(href),
  replace: (href: string) => pushed.push(href),
  back: () => {},
  forward: () => {},
  refresh: () => {},
  prefetch: () => {},
  parentRenderTree: { data: { bfcacheId: 0 } },
};
/** Addresses the component asked the router to open. */
export const routerPushes = pushed;

export function hookRunner<P>(component: (props: P) => unknown, props: P) {
  const slots: Slot[] = [];
  let index = 0;
  const slot = (init: () => Slot) => {
    const k = index++;
    if (!(k in slots)) slots[k] = init();
    return slots[k];
  };
  const dispatcher = {
    useState(initial: unknown) {
      const s = slot(() => ({ v: typeof initial === "function" ? (initial as () => unknown)() : initial }));
      const set = (u: unknown) => {
        s.v = typeof u === "function" ? (u as (p: unknown) => unknown)(s.v) : u;
      };
      return [s.v, set];
    },
    useRef(initial: unknown) {
      return slot(() => ({ current: initial }));
    },
    useMemo(factory: () => unknown) {
      index++;
      return factory();
    },
    useCallback(fn: unknown) {
      index++;
      return fn;
    },
    useEffect() {
      index++;
    },
    useLayoutEffect() {
      index++;
    },
    useId() {
      index++;
      return "w2-id";
    },
    useContext() {
      return contextValue;
    },
  };
  const render = () => {
    const previous = internals.H;
    internals.H = dispatcher;
    index = 0;
    try {
      return component(props);
    } finally {
      internals.H = previous;
    }
  };
  return { render };
}

type El = { type: unknown; props: Record<string, any> };

/** Every element of a rendered tree (props.children walked, and the given extra props). */
export function elements(node: unknown, extraProps: string[] = []): El[] {
  const out: El[] = [];
  const walk = (n: unknown): void => {
    if (Array.isArray(n)) return n.forEach(walk);
    if (!n || typeof n !== "object" || !("props" in n)) return;
    const el = n as El;
    out.push(el);
    walk(el.props.children);
    for (const p of extraProps) walk(el.props[p]);
  };
  walk(node);
  return out;
}

/** The plain text inside an element. */
export function textOf(node: unknown): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (typeof node === "object" && "props" in node) return textOf((node as El).props.children);
  return "";
}

export const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

/** A fetch body that hands out the given text parts, one part per read(). */
export function streamOf(parts: string[]) {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of parts) controller.enqueue(encoder.encode(part));
      controller.close();
    },
  });
}
