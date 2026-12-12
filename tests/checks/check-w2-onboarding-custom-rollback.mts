// Add-provider wizard, "Custom compatible provider": pressing "Create, save and test" first adds the
// server (POST /api/provider-nodes) and then its account (POST /api/providers). When the account cannot
// be added, the page says "Could not connect the provider"; the server must not stay behind on
// its own, or the next try with the same Short ID is refused as "already used".
// In-process, no server: the wizard is driven by tests/checks/w2-hook-runner.mts and fetch is a
// small stand-in that keeps nodes and accounts and refuses a Short ID that is taken, as the route does.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-onboarding-custom-rollback.mts
import { elements, hookRunner, settle, textOf } from "./w2-hook-runner.mts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { default: Wizard } =
  await import("../../src/app/(dashboard)/dashboard/providers/components/onboarding/ProviderOnboardingWizard.tsx");

type Answer = { ok: boolean; status: number; json: () => Promise<unknown> };
const answer = (status: number, body: unknown): Answer => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

function fakeServer(accountAnswers: number[]) {
  const nodes = new Map<string, { id: string; prefix: string; name: string }>();
  const accounts: Array<{ id: string; provider: string }> = [];
  const deletes: string[] = [];
  let made = 0;
  globalThis.fetch = (async (url: string, init: { method?: string; body?: string } = {}) => {
    const method = init.method || "GET";
    const body = init.body ? JSON.parse(init.body) : {};
    if (url === "/api/provider-nodes" && method === "POST") {
      if ([...nodes.values()].some((n) => n.prefix === body.prefix)) {
        return answer(400, {
          error: {
            message: "Invalid request",
            details: [{ field: "prefix", message: "This prefix is already used by another provider" }],
          },
        });
      }
      const node = { id: `openai-compatible-chat-shop-${++made}`, prefix: body.prefix, name: body.name };
      nodes.set(node.id, node);
      return answer(201, { node });
    }
    if (url.startsWith("/api/provider-nodes/") && method === "DELETE") {
      const id = decodeURIComponent(url.slice("/api/provider-nodes/".length));
      deletes.push(id);
      nodes.delete(id);
      return answer(200, { success: true });
    }
    if (url === "/api/providers" && method === "POST") {
      const status = accountAnswers.shift() ?? 201;
      if (status !== 201) return answer(status, { error: "Failed to create provider" });
      const account = { id: `conn-shop-${accounts.length + 1}`, provider: body.provider };
      accounts.push(account);
      return answer(201, { connection: account });
    }
    if (url.endsWith("/test") && method === "POST") return answer(200, { valid: true });
    return answer(404, { error: "not in this stand-in" });
  }) as never;
  return { nodes, accounts, deletes };
}

async function connectCustomServer() {
  const page = hookRunner(Wizard, {});
  const tree = () => elements(page.render());
  tree()
    .find(
      (e) =>
        typeof e.props.onClick === "function" && textOf(e).includes("Custom compatible provider")
    )!
    .props.onClick();
  const fill = (label: string, value: string) =>
    tree()
      .find((e) => e.props.label === label && typeof e.props.onChange === "function")!
      .props.onChange({ target: { value } });
  fill("Display name", "Shop server");
  fill("Provider prefix", "shop");
  fill("Base URL", "https://shop.example/v1");
  // The kit Button (a forwardRef object, not drawn by the runner) carries the press.
  const connect = tree().find(
    (e) => typeof e.props.onClick === "function" && textOf(e) === "Create, save and test"
  );
  connect!.props.onClick();
  for (let i = 0; i < 10; i++) await settle();
  // The last step is the ResultSummary card; the runner does not draw nested components, so
  // its props say what it shows: no connection and an error ("Could not connect the provider")
  // or a tested connection.
  const card = tree().find((e) => "testResult" in e.props && "connection" in e.props);
  const p = card?.props ?? {};
  if (p.error && !p.connection) return `Could not connect the provider: ${p.error}`;
  if (p.connection && p.testResult?.valid) return "Provider connected";
  return `no result card (${textOf(page.render()).slice(0, 60)})`;
}

// The account cannot be added (the server answers 500 once), then the person tries again.
const shop = fakeServer([500]);
const first = await connectCustomServer();
check("the first try says it could not connect", first.includes("Could not connect the provider"), first.slice(0, 120));
check(
  "no custom server is left without its account",
  shop.nodes.size === 0,
  `${shop.nodes.size} server(s), ${shop.accounts.length} account(s)`
);
const second = await connectCustomServer();
check(
  "the next try with the same Short ID adds the server and its account",
  shop.nodes.size === 1 && shop.accounts.length === 1 && second.includes("Provider connected"),
  `${shop.nodes.size} server(s), ${shop.accounts.length} account(s); ${second.slice(0, 160)}`
);

// A try that works the first time keeps its server: nothing is taken out.
const fine = fakeServer([]);
const ok = await connectCustomServer();
check(
  "a try that works keeps the server and its account",
  fine.nodes.size === 1 && fine.accounts.length === 1 && fine.deletes.length === 0 && ok.includes("Provider connected"),
  `${fine.nodes.size} server(s), ${fine.accounts.length} account(s), ${fine.deletes.length} removed`
);

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
