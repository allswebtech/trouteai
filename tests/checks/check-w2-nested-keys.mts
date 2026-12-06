// A combo that runs another combo as a step (a combo-ref in execute mode) hands the request's
// API key and conversation on to it, so the inner round-robin combo's fair queue still takes
// turns by key and conversation. Without them every waiting request of the inner combo counts
// as one client.
// In-process: the prelude is called directly and the inner run is a stand-in that notes what it
// was handed.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-nested-keys.mts
import { tryRuntimeUnitDispatch } from "../../open-sse/services/combo/dispatchPrelude.ts";
import { getDefaultComboConfig } from "../../open-sse/services/comboConfig.ts";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const quiet = { info() {}, warn() {}, debug() {}, error() {} };
const child = { name: "shop-child", strategy: "round-robin", models: ["openai/fake-model-a"] };
const parent = {
  name: "shop-parent",
  strategy: "priority",
  models: [{ kind: "combo-ref", comboName: "shop-child" }],
  config: { nestedComboMode: "execute", maxRetries: 0 },
};
const ok = () =>
  new Response(
    JSON.stringify({
      id: "chatcmpl-fake",
      object: "chat.completion",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );

async function innerOptions(keys: Record<string, unknown>) {
  const handed: Array<Record<string, unknown>> = [];
  const res = await tryRuntimeUnitDispatch({
    body: { model: parent.name, messages: [{ role: "user", content: "hello" }] },
    combo: parent as never,
    config: { ...getDefaultComboConfig(), ...parent.config } as never,
    strategy: "priority",
    allCombos: [parent, child] as never,
    nesting: null,
    handleSingleModel: (async () => ok()) as never,
    handleSingleModelWithTimeout: (async () => ok()) as never,
    log: quiet,
    settings: {},
    signal: null,
    priority: "normal",
    runCombo: async (options) => {
      handed.push(options as unknown as Record<string, unknown>);
      return ok();
    },
    ...keys,
  } as never);
  return { status: res?.status ?? null, handed };
}

// 1. The key and the conversation reach the inner combo.
{
  const r = await innerOptions({ clientKey: "key-shop", conversationKey: "conversation-one" });
  const inner = r.handed[0];
  check(
    "the inner combo gets the API key and the conversation of the request",
    r.status === 200 &&
      r.handed.length === 1 &&
      inner?.combo &&
      (inner.combo as { name?: string }).name === "shop-child" &&
      inner.clientKey === "key-shop" &&
      inner.conversationKey === "conversation-one",
    `status ${r.status}, calls ${r.handed.length}, clientKey ${String(inner?.clientKey)}, conversationKey ${String(inner?.conversationKey)}`
  );
  check(
    "the priority still reaches the inner combo",
    inner?.priority === "normal",
    String(inner?.priority)
  );
}

// 2. A request without them: the inner combo gets none (as before).
{
  const r = await innerOptions({});
  const inner = r.handed[0];
  check(
    "no key and no conversation: none is made up for the inner combo",
    r.status === 200 && inner?.clientKey == null && inner?.conversationKey == null,
    `clientKey ${String(inner?.clientKey)}, conversationKey ${String(inner?.conversationKey)}`
  );
}

if (failed > 0) process.exitCode = 1;
