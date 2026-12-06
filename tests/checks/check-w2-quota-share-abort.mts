// A quota-share combo waits for a slot of an account that sets its own maximum of requests at a
// time. A client that leaves during that wait gets its answer at once (499), nothing goes
// upstream for it, and the slot it was waiting for is not kept: when the account frees, the gate
// is empty again. A client that stays still waits its turn. In-process, a made-up account in a
// throwaway DATA_DIR, a stand-in upstream.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-quota-share-abort.mts
import { handleComboChat } from "../../open-sse/services/combo.ts";
import * as semaphore from "../../open-sse/services/rateLimitSemaphore.ts";
import * as sticky from "../../open-sse/services/combo/sessionStickiness.ts";
import { quotaShareConcurrencyKey } from "../../open-sse/services/combo/quotaShareConcurrency.ts";
import { createProviderConnection } from "../../src/lib/db/providers.ts";
import { getCachedProviderConnections } from "../../src/lib/db/readCache";

const write = (line: string) => process.stdout.write(line + "\n");
const lines: string[] = [];
for (const k of ["log", "info", "warn", "debug", "error"] as const) {
  console[k] = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
}

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const log = {
  info: (tag: string, msg: string) => void lines.push(`${tag} ${msg}`),
  warn: (tag: string, msg: string) => void lines.push(`${tag} ${msg}`),
  debug: (tag: string, msg: string) => void lines.push(`${tag} ${msg}`),
  error: (tag: string, msg: string) => void lines.push(`${tag} ${msg}`),
};
sticky.__setStickinessHeadroomFetcherForTests(async () => undefined);
sticky.__setStickinessConnectionFetcherForTests(async () => ({}));
sticky.__setStickinessQuotaCheckerForTests(() => false);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(ok: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!ok() && Date.now() < end) await sleep(10);
  return ok();
}

const PROVIDER = "anthropic";
const MODEL = `${PROVIDER}/claude-sonnet-4-5`;
await createProviderConnection({
  provider: PROVIDER,
  authType: "apikey",
  name: "solo",
  apiKey: "made-up-" + "solo-0001",
  isActive: true,
  maxConcurrent: 1,
});
const rows = (await getCachedProviderConnections({ provider: PROVIDER, isActive: true })) as Array<{
  id: string;
  maxConcurrent?: number | null;
}>;
const accountId = rows[0]?.id ?? "";
check(
  "one made-up account with one request at a time",
  rows.length === 1 && rows[0].maxConcurrent === 1,
  JSON.stringify(rows.map((r) => r.maxConcurrent))
);
const gateKey = quotaShareConcurrencyKey(accountId);
const gate = () => semaphore.getStats()[gateKey] ?? { running: 0, queued: 0 };

const calls: string[] = [];
let releaseFirst: () => void = () => {};
async function handleSingleModel(
  body: { messages?: Array<{ content?: string }> },
  modelStr: string,
  target: { connectionId?: string }
) {
  const said = String(body?.messages?.[0]?.content ?? "");
  calls.push(said);
  if (said === "first") await new Promise<void>((r) => (releaseFirst = r));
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
    {
      status: 200,
      headers: {
        "content-type": "application/json",
        "x-trouteai-selected-connection-id": String(target?.connectionId ?? ""),
      },
    }
  );
}

function send(said: string, signal: AbortSignal | null) {
  const name = "shared-solo";
  return handleComboChat({
    body: { model: name, messages: [{ role: "user", content: said }], stream: false },
    combo: {
      name,
      strategy: "quota-share",
      models: [
        {
          id: `${name}-0`,
          kind: "model",
          model: MODEL,
          providerId: PROVIDER,
          connectionId: accountId,
        },
      ],
      config: { maxRetries: 0 },
    },
    handleSingleModel: handleSingleModel as never,
    isModelAvailable: (async () => true) as never,
    log,
    settings: {
      disableSessionStickiness: true,
      resilienceSettings: { providerCooldown: { enabled: false } },
      modelLockout: { enabled: false },
    },
    allCombos: [],
    signal,
  } as never) as Promise<Response>;
}

// 1. The client leaves while it waits for the account's slot.
{
  calls.length = 0;
  const firstP = send("first", null);
  const firstAsked = await until(() => calls.length === 1);
  const ctrl = new AbortController();
  const secondP = send("second", ctrl.signal);
  await sleep(200);
  const queued = gate().queued;
  check(
    "the second request waits for the account's slot",
    firstAsked && queued === 1,
    `first asked ${firstAsked}; queued ${queued}`
  );
  ctrl.abort();
  const leftAt = Date.now();
  const raced = await Promise.race([
    secondP.then((r) => ({ r, at: Date.now() })),
    sleep(1500).then(() => null),
  ]);
  check(
    "a client that leaves during the slot wait gets its answer at once",
    raced !== null && raced.at - leftAt < 500,
    raced ? `${raced.at - leftAt} ms` : "no answer 1500 ms after the leave"
  );
  check(
    "a client that leaves during the slot wait gets 499",
    raced?.r.status === 499,
    String(raced?.r.status ?? "no answer yet")
  );
  releaseFirst();
  const first = await firstP;
  await secondP;
  await sleep(50);
  check("the request that holds the slot is answered", first.status === 200, String(first.status));
  check(
    "nothing went upstream for the client that left",
    calls.join(",") === "first",
    calls.join(",")
  );
  const after = gate();
  check(
    "the account's slot is free again afterwards",
    after.running === 0 && after.queued === 0,
    JSON.stringify(after)
  );
}

// 2. A client that stays waits its turn and is answered once the slot frees.
{
  calls.length = 0;
  const firstP = send("first", null);
  await until(() => calls.length === 1);
  const secondP = send("second", new AbortController().signal);
  await sleep(200);
  const waiting = calls.length === 1 && gate().queued === 1;
  releaseFirst();
  const [first, second] = await Promise.all([firstP, secondP]);
  await sleep(50);
  const after = gate();
  check(
    "a client that stays waits for the slot and is answered after the first",
    waiting && first.status === 200 && second.status === 200 && calls.join(",") === "first,second",
    `waiting ${waiting}; ${first.status}, ${second.status}; ${calls.join(",")}`
  );
  check(
    "the account's slot is free again after both",
    after.running === 0 && after.queued === 0,
    JSON.stringify(after)
  );
}

if (failed > 0 || process.env.CHECK_LOG === "1") for (const line of lines) write(`  log: ${line}`);
console.log(failed === 0 ? "all passed" : `${failed} failed`);
write(failed === 0 ? "all passed" : `${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
