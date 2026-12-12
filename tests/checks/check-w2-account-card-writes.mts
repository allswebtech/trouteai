// Providers without sign-in, the accounts card: each Add and Remove sends the whole account list
// of the connection, and the server replaces its list with it. A second press while the first
// write is still on its way must not send a list built before that write, or the second write
// undoes the first (a removed account comes back, a new account is lost).
// In-process, no server and no page: the card runs on a small stand-in for React's hooks, and
// fetch is a stand-in that holds each PUT until the check lets it through.
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-account-card-writes.mts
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
const { default: NoAuthAccountCard } =
  await import("../../src/shared/components/NoAuthAccountCard.tsx");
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
  await new Promise((resolve) => setTimeout(resolve, 5));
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

// The card loads its list after a zero timeout on window.
(globalThis as Any).window = globalThis;

// fetch stand-in, set after the imports: one connection; a PUT waits until released, then the
// server keeps the lists it was sent (its merge replaces each list whole).
const stored: Record<string, unknown[]> = { fingerprints: [], accountProxies: [] };
const calls: string[] = [];
const held: Array<() => void> = [];
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
  const url = String(input);
  const method = init?.method || "GET";
  calls.push(`${method} ${url}`);
  if (method === "GET" && url === "/api/providers") {
    return json({
      connections: [
        {
          id: "conn-1",
          provider: "pv",
          providerSpecificData: {
            fingerprints: [...stored.fingerprints],
            accountProxies: [...stored.accountProxies],
          },
        },
      ],
    });
  }
  if (method === "GET" && url === "/api/settings/proxies") {
    return json({
      items: [{ id: "px-1", status: "active", type: "socks5", host: "proxy.example", port: 1080 }],
    });
  }
  if (method === "PUT" && url === "/api/providers/conn-1") {
    const body = JSON.parse(String(init?.body ?? "{}"));
    await new Promise<void>((resolve) => held.push(resolve));
    Object.assign(stored, body.providerSpecificData || {});
    return json({ connection: { id: "conn-1" } });
  }
  return json({ error: "not in this check" }, 404);
}) as typeof fetch;

const releaseAll = async () => {
  await settle();
  while (held.length) {
    held.shift()!();
    await settle();
  }
};

const removeLabel = messages.noAuthProvider.removeAccount;
const removeButtons = (tree: unknown) =>
  findAll(
    tree,
    (el) => el.props?.["aria-label"] === removeLabel && typeof el.props?.onClick === "function"
  );
const addButton = (tree: unknown) =>
  findAll(tree, (el) => el.props?.icon === "add" && typeof el.props?.onClick === "function")[0];
const shown = (tree: unknown) =>
  findAll(tree, (el) => typeof el.props?.["data-account-id"] === "string").map(
    (el) => el.props["data-account-id"]
  );
const distribute = (tree: unknown) =>
  findAll(tree, (el) => typeof el.props?.onDistribute === "function")[0];
const pressDistribute = (el: Any) => {
  if (el && !el.props.disabled) void el.props.onDistribute().catch(() => {});
};
const proxied = () => (stored.accountProxies as Any[]).map((p) => p.fingerprint).join(",");
// A press on a disabled button does nothing.
const press = (el: Any) => {
  if (el && !el.props.disabled) el.props.onClick();
};

async function card() {
  stored.fingerprints = ["acct-a", "acct-b", "acct-c"];
  stored.accountProxies = [];
  const c = mount(() =>
    NoAuthAccountCard({
      providerId: "pv",
      providerName: "Pv",
      generateAccountId: () => "acct-new",
    } as Any)
  );
  c.render();
  await settle();
  return c;
}

{
  const c = await card();
  check("the card shows the three stored accounts", shown(c.render()).length === 3);
  press(removeButtons(c.render())[0]);
  await releaseAll();
  check(
    "one Remove takes the account out of the stored list",
    stored.fingerprints.join(",") === "acct-b,acct-c",
    stored.fingerprints.join(",")
  );
  check("and out of the card", !shown(c.render()).includes("acct-a"), shown(c.render()).join(","));
}
{
  const c = await card();
  press(removeButtons(c.render())[0]);
  await settle();
  press(removeButtons(c.render())[1]);
  await releaseAll();
  check(
    "a second Remove while the first runs does not bring the first account back",
    !stored.fingerprints.includes("acct-a"),
    stored.fingerprints.join(",")
  );
}
{
  const c = await card();
  press(addButton(c.render()));
  await settle();
  press(removeButtons(c.render())[2]);
  await releaseAll();
  check(
    "a Remove while Add runs does not lose the new account",
    stored.fingerprints.includes("acct-new"),
    stored.fingerprints.join(",")
  );
}
{
  const c = await card();
  press(removeButtons(c.render())[0]);
  await settle();
  press(addButton(c.render()));
  await releaseAll();
  check(
    "an Add while Remove runs does not bring the removed account back",
    !stored.fingerprints.includes("acct-a"),
    stored.fingerprints.join(",")
  );
}

{
  const c = await card();
  press(removeButtons(c.render())[0]);
  await settle();
  pressDistribute(distribute(c.render()));
  await releaseAll();
  check(
    "a Distribute while Remove runs gives no proxy to the removed account",
    !proxied().split(",").includes("acct-a"),
    proxied()
  );
}
{
  const c = await card();
  pressDistribute(distribute(c.render()));
  await settle();
  press(removeButtons(c.render())[2]);
  await releaseAll();
  check(
    "a Remove while Distribute runs does not undo the distributed proxies",
    proxied().includes("acct-a") && proxied().includes("acct-b"),
    proxied()
  );
}

{
  const c = await card();
  pressDistribute(distribute(c.render()));
  await settle();
  const add = addButton(c.render());
  check("Add is disabled while Distribute runs", Boolean(add?.props.disabled));
  if (add) void Promise.resolve(add.props.onClick()).catch(() => {});
  await releaseAll();
  check(
    "an Add pressed anyway while Distribute runs adds no account (its handler refuses)",
    !stored.fingerprints.includes("acct-new"),
    stored.fingerprints.join(",")
  );
  check(
    "and the distributed proxies stay",
    proxied().includes("acct-a") && proxied().includes("acct-b"),
    proxied()
  );
}

check(
  "every request went to the routes of this card",
  calls.every((c) => / \/api\/(providers|settings\/proxies)/.test(c)),
  calls.join(", ")
);

process.exit(failed ? 1 : 0);
