// "Reorder by availability" on a provider page: the toolbar button moves the usable accounts to
// the top and saves the new order with one PUT /api/providers/<id> per account. Every priority it
// sends must be one the route accepts, and the stored order must then have the usable accounts
// first. The hook runs as the page runs it; its PUTs go to the real route in-process, one after
// the other in the order they were sent. No server.
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-reorder.mts
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { updateSettings } = await import("../../src/lib/db/settings.ts");
const { createProviderConnection, getProviderConnections } =
  await import("../../src/lib/db/providers.ts");
const connectionRoute = await import("../../src/app/api/providers/[id]/route.ts");
const { useReorderByAvailability } =
  await import("../../src/app/(dashboard)/dashboard/providers/[id]/hooks/useReorderByAvailability.ts");

await updateSettings({ requireLogin: false });

// Three accounts of one provider, stored in this order. "alpha" is cooling down (not usable).
const inAMinute = new Date(Date.now() + 60_000).toISOString();
const made: Record<string, string> = {};
for (const [name, extra] of [
  ["alpha", { testStatus: "unavailable", rateLimitedUntil: inAMinute }],
  ["beta", { testStatus: "active" }],
  ["gamma", { testStatus: "active" }],
] as const) {
  const conn = (await createProviderConnection({
    provider: "openai",
    authType: "apikey",
    name,
    apiKey: "sk-" + "made-up-" + name,
    isActive: true,
    ...extra,
  })) as { id: string };
  made[conn.id] = name;
  await new Promise((r) => setTimeout(r, 5));
}
const storedOrder = async () =>
  ((await getProviderConnections({ provider: "openai" })) as Array<{ id: string }>).map(
    (c) => made[c.id]
  );
const before = await storedOrder();
check(
  "three accounts stored as alpha, beta, gamma",
  before.join(",") === "alpha,beta,gamma",
  before.join(",")
);

// The page's fetch, answered by the real route, one request after the other.
const answers: Array<{ name: string; body: unknown; status: number }> = [];
let queue: Promise<unknown> = Promise.resolve();
globalThis.fetch = ((input: string, init: RequestInit = {}) => {
  const run = async () => {
    const id = String(input).replace(/^\/api\/providers\//, "");
    const res = await connectionRoute.PUT(new Request(`http://localhost${input}`, init), {
      params: Promise.resolve({ id }),
    });
    answers.push({ name: made[id], body: JSON.parse(String(init.body)), status: res.status });
    return res;
  };
  const next = queue.then(run, run);
  queue = next.catch(() => {});
  return next;
}) as typeof fetch;

// The hook as the page uses it, with the connections the page holds.
const pageConnections = await getProviderConnections({ provider: "openai" });
const errors: string[] = [];
let reorder: (() => Promise<void>) | null = null;
function Probe() {
  const hook = useReorderByAvailability({
    connections: pageConnections as never,
    setConnections: () => {},
    fetchConnections: async () => {},
    notify: { error: (m: string) => errors.push(m) },
    t: (key: string) => key,
  });
  reorder = hook.handleReorderByAvailability;
  return null;
}
renderToStaticMarkup(createElement(Probe));
await reorder!();

const refused = answers.filter((a) => a.status >= 400);
check(
  "every priority the reorder sends is accepted by the route",
  answers.length === 3 && refused.length === 0,
  answers.map((a) => `${a.name} ${JSON.stringify(a.body)} -> ${a.status}`).join("; ")
);
const after = await storedOrder();
check(
  "the usable accounts are stored first, the cooling one last",
  after.join(",") === "beta,gamma,alpha",
  after.join(",")
);
check("no error shown for a reorder that worked", errors.length === 0, errors.join("; "));

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
