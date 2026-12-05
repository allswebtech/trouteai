// The cost view (/api/usage/live) shows a round-robin combo account's live slots and the
// requests waiting for them: one account with one slot, one request holding it, three waiting.
// In-process, made-up data only.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-g7-busy-view.mts
import { randomUUID } from "node:crypto";

process.env.INITIAL_PASSWORD = "Check-Pass-123";
process.env.JWT_SECRET = randomUUID() + randomUUID();

const { GET } = await import("../../src/app/api/usage/live/route.ts");
const { createProviderConnection } = await import("../../src/lib/db/providers.ts");
const { signDashboardSession } = await import("../../src/server/auth/dashboardSession.ts");
const { handleComboChat } = await import("../../open-sse/services/combo.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const quiet = { info() {}, warn() {}, debug() {}, error() {} };

const account = (await createProviderConnection({
  provider: "openai",
  authType: "apikey",
  name: "shop-account",
  apiKey: "made-up-" + "value",
})) as { id: string };

const upstream = async (_body: Record<string, unknown>, modelStr: string) => {
  await sleep(1200);
  return new Response(
    JSON.stringify({
      id: "chatcmpl-fake",
      object: "chat.completion",
      model: modelStr,
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
};
const go = (tag: string) =>
  handleComboChat({
    body: { model: "shop-view", messages: [{ role: "user", content: tag }] },
    combo: {
      name: "shop-view",
      strategy: "round-robin",
      models: [{ model: "openai/fake-model-a", connectionId: account.id }],
      config: { concurrencyPerModel: 1, concurrencyCeilingPerModel: 1, queueTimeoutMs: 20_000 },
    },
    handleSingleModel: upstream as never,
    isModelAvailable: async () => true,
    log: quiet,
    settings: { promptCacheAffinityEnabled: false, disableSessionStickiness: true },
    allCombos: [],
    signal: null,
  } as never);

const all = [go("hold")];
await sleep(50);
for (const tag of ["w1", "w2", "w3"]) {
  all.push(go(tag));
  await sleep(20);
}
await sleep(100);

const cookie = `auth_token=${await signDashboardSession()}`;
const res = await GET(new Request("http://127.0.0.1/api/usage/live", { headers: { cookie } }));
const json = (await res.json()) as {
  accounts?: Array<{
    connectionId: string;
    inFlight: number;
    waiting: number;
    slots: number | null;
  }>;
};
const row = json.accounts?.find((a) => a.connectionId === account.id);
check(
  "a combo account shows its live slots: 1 in flight of 1",
  row?.inFlight === 1 && row?.slots === 1,
  JSON.stringify(row ?? null)
);
check(
  "a combo account shows the requests waiting for it: 3",
  row?.waiting === 3,
  JSON.stringify(row ?? null)
);

const answers = await Promise.all(all);
const after = (await (
  await GET(new Request("http://127.0.0.1/api/usage/live", { headers: { cookie } }))
).json()) as typeof json;
const idle = after.accounts?.find((a) => a.connectionId === account.id);
check(
  "every request answered, then nothing in flight and nobody waiting",
  answers.every((r) => r.status === 200) && idle?.inFlight === 0 && idle?.waiting === 0,
  JSON.stringify(idle ?? null)
);

if (failed > 0) process.exitCode = 1;
