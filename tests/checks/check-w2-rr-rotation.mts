// A round-robin combo whose one step names no account stands for every active account of its
// provider. Without a conversation pin (session stickiness switched off) its requests must still
// go round the accounts, and a sticky batch size must still hand each account its batch. A combo
// whose steps name their accounts keeps its order. In-process, made-up accounts in a throwaway
// DATA_DIR, a stand-in upstream.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-rr-rotation.mts
import { handleComboChat } from "../../open-sse/services/combo.ts";
import * as semaphore from "../../open-sse/services/rateLimitSemaphore.ts";
import * as sticky from "../../open-sse/services/combo/sessionStickiness.ts";
import { clearAllModelLockouts } from "../../open-sse/services/accountFallback.ts";
import { resetPacing } from "../../open-sse/services/combo/roundRobinWaits.ts";
import { createProviderConnection } from "../../src/lib/db/providers.ts";
import { getCachedProviderConnections } from "../../src/lib/db/readCache";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const quiet = { info() {}, warn() {}, debug() {}, error() {} };
sticky.__setStickinessHeadroomFetcherForTests(async () => undefined);
sticky.__setStickinessConnectionFetcherForTests(async () => ({}));
sticky.__setStickinessQuotaCheckerForTests(() => false);

const PROVIDER = "anthropic";
const MODEL = `${PROVIDER}/claude-sonnet-4-5`;
for (const name of ["alpha", "bravo", "charlie"]) {
  await createProviderConnection({
    provider: PROVIDER,
    authType: "apikey",
    name,
    apiKey: "made-up-" + name + "-0001",
    isActive: true,
  });
}
const rows = (await getCachedProviderConnections({ provider: PROVIDER, isActive: true })) as Array<{
  id: string;
  name: string;
}>;
const nameOf = new Map(rows.map((row) => [row.id, row.name]));
check("three made-up accounts are active", rows.length === 3, rows.map((r) => r.name).join(","));

const calls: string[] = [];
async function handleSingleModel(
  _body: Record<string, unknown>,
  modelStr: string,
  target: { connectionId?: string }
) {
  const id = String(target?.connectionId ?? "");
  calls.push(nameOf.get(id) ?? (id || "none"));
  return new Response(
    JSON.stringify({
      id: "m",
      type: "message",
      role: "assistant",
      model: modelStr,
      content: [{ type: "text", text: "ok" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 1, output_tokens: 1 },
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}

function send(name: string, steps: Array<Record<string, unknown>>, config: Record<string, unknown>, n: number) {
  return handleComboChat({
    body: { model: name, messages: [{ role: "user", content: `${name}: request ${n}` }], stream: false },
    combo: { name, strategy: "round-robin", models: steps, config },
    handleSingleModel: handleSingleModel as never,
    isModelAvailable: (async () => true) as never,
    log: quiet,
    settings: {
      disableSessionStickiness: true,
      resilienceSettings: { providerCooldown: { enabled: false } },
    },
    allCombos: [],
    signal: null,
  } as never) as Promise<Response>;
}

const reset = () => {
  calls.length = 0;
  semaphore.resetAll();
  sticky.clearAllStickyBindings();
  clearAllModelLockouts();
  resetPacing();
};

const anyAccount = (name: string) => [{ id: `${name}-0`, kind: "model", model: MODEL, providerId: PROVIDER }];

// 1. One step without an account, no pin: six requests go round the three accounts.
{
  reset();
  const statuses: number[] = [];
  for (let n = 1; n <= 6; n++) statuses.push((await send("rr-any", anyAccount("rr-any"), {}, n)).status);
  const order = calls.join(",");
  check("a step without an account: every request is answered", statuses.every((s) => s === 200), statuses.join(","));
  check(
    "a step without an account: six requests go round the three accounts twice",
    new Set(calls.slice(0, 3)).size === 3 && order === [...calls.slice(0, 3), ...calls.slice(0, 3)].join(","),
    order
  );
}

// 2. The same step with a sticky batch of two: each account gets two requests in turn.
{
  reset();
  for (let n = 1; n <= 6; n++) await send("rr-batch", anyAccount("rr-batch"), { stickyRoundRobinLimit: 2 }, n);
  const order = calls.join(",");
  check(
    "a step without an account, batch of two: each account gets two in turn",
    calls.length === 6 &&
      calls[0] === calls[1] &&
      calls[2] === calls[3] &&
      calls[4] === calls[5] &&
      new Set([calls[0], calls[2], calls[4]]).size === 3,
    order
  );
}

// 3. Steps that name their accounts: the order is the step order, as before.
{
  reset();
  const pinned = rows
    .slice()
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((row, i) => ({ id: `rr-pinned-${i}`, kind: "model", model: MODEL, providerId: PROVIDER, connectionId: row.id }));
  for (let n = 1; n <= 6; n++) await send("rr-pinned", pinned, {}, n);
  const order = calls.join(",");
  check(
    "steps that name their accounts: alpha, bravo, charlie, twice",
    order === "alpha,bravo,charlie,alpha,bravo,charlie",
    order
  );
}

write(failed === 0 ? "all passed" : `${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
