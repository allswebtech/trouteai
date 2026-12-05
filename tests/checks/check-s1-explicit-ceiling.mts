// An explicit concurrencyPerModel is a maximum, as in 1.1.6: a round-robin combo that sets it and
// no concurrencyCeilingPerModel never sends an account more than that at once, also while requests
// wait. With an explicit ceiling it grows up to the ceiling; with neither it adapts from the
// default start (3) up to the default ceiling (10). An upstream that takes everything, twenty
// clients that ask again at once, short growth spells.
// In-process, round-robin combos with stand-in models.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-s1-explicit-ceiling.mts
import { handleComboChat } from "../../open-sse/services/combo.ts";
import * as slots from "../../open-sse/services/combo/adaptiveSlots.ts";
import * as semaphore from "../../open-sse/services/rateLimitSemaphore.ts";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const quiet = { info() {}, warn() {}, debug() {}, error() {} };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const okAnswer = (model: string) =>
  new Response(
    JSON.stringify({
      id: "chatcmpl-fake",
      object: "chat.completion",
      model,
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
const A = "openai/fake-model-a";

// The most requests the upstream saw at once, with twenty clients asking for 2.5 s.
async function mostAtOnce(name: string, config: Record<string, unknown>, settings: Record<string, unknown> = {}) {
  semaphore.resetAll();
  slots.resetAdaptiveSlots();
  slots.__setSlotSpellsForTests({ growAfterMs: 40, retryAfterMs: 60_000 });
  let inFlight = 0;
  let most = 0;
  const upstream = async (_body: Record<string, unknown>, modelStr: string) => {
    inFlight++;
    most = Math.max(most, inFlight);
    await sleep(60);
    inFlight--;
    return okAnswer(modelStr);
  };
  const statuses: Record<string, number> = {};
  let n = 0;
  const until = Date.now() + 2500;
  await Promise.all(
    Array.from({ length: 20 }, async () => {
      while (Date.now() < until) {
        const r = await handleComboChat({
          body: { model: name, messages: [{ role: "user", content: `m${n++}` }] },
          combo: { name, strategy: "round-robin", models: [A], config: { queueTimeoutMs: 20_000, maxRetries: 0, ...config } },
          handleSingleModel: upstream as never,
          isModelAvailable: async () => true,
          log: quiet,
          settings: { promptCacheAffinityEnabled: false, disableSessionStickiness: true, ...settings },
          allCombos: [],
          signal: null,
        } as never);
        statuses[r.status] = (statuses[r.status] || 0) + 1;
      }
    })
  );
  return { most, statuses: JSON.stringify(statuses) };
}

{
  const r = await mostAtOnce("s1-explicit6", { concurrencyPerModel: 6 });
  check("explicit 6, no ceiling: never more than 6 at once", r.most === 6, `most ${r.most}, ${r.statuses}`);
}
{
  const r = await mostAtOnce("s1-explicit6-ceiling8", { concurrencyPerModel: 6, concurrencyCeilingPerModel: 8 });
  check("explicit 6 with ceiling 8: grows to 8 and no further", r.most === 8, `most ${r.most}, ${r.statuses}`);
}
{
  const r = await mostAtOnce("s1-neither", {});
  check("neither set: adapts from 3 up to the default ceiling 10", r.most === 10, `most ${r.most}, ${r.statuses}`);
}
{
  const r = await mostAtOnce("s1-defaults4", {}, { comboDefaults: { concurrencyPerModel: 4 } });
  check("4 in the global combo defaults, no ceiling: stays at 4", r.most === 4, `most ${r.most}, ${r.statuses}`);
}
{
  const r = await mostAtOnce("s1-combo-ceiling5", { concurrencyCeilingPerModel: 5 });
  check("only a ceiling of 5: grows from 3 to 5", r.most === 5, `most ${r.most}, ${r.statuses}`);
}
slots.resetAdaptiveSlots();
if (failed > 0) process.exitCode = 1;
