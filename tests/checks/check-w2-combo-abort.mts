// A client that leaves while a combo waits before it asks an account again: the wait ends at once,
// nothing more goes upstream, and the combo answers 499. Round-robin and priority combos of two
// stand-in accounts, where the first answers 500 (a retry of the same account follows after the
// combo's retry delay of 2 s). In-process, no server.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-combo-abort.mts
import { handleComboChat } from "../../open-sse/services/combo.ts";
import * as semaphore from "../../open-sse/services/rateLimitSemaphore.ts";
import * as sticky from "../../open-sse/services/combo/sessionStickiness.ts";
import { clearAllModelLockouts } from "../../open-sse/services/accountFallback.ts";
import { resetPacing } from "../../open-sse/services/combo/roundRobinWaits.ts";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const logLines: string[] = [];
const note =
  (level: string) =>
  (tag: string, msg: unknown) =>
    logLines.push(`${level} ${tag} ${String(msg)}`);
const quiet = { info: note("info"), warn: note("warn"), debug: note("debug"), error: note("error") };
sticky.__setStickinessHeadroomFetcherForTests(async () => undefined);
sticky.__setStickinessConnectionFetcherForTests(async () => ({}));
sticky.__setStickinessQuotaCheckerForTests(() => false);

const MODEL = "kiro/claude-opus-5.5";
const calls: Array<{ account: string; at: number }> = [];
const answers = new Map<string, number>();

async function handleSingleModel(
  _body: Record<string, unknown>,
  modelStr: string,
  target: { connectionId?: string }
) {
  const account = String(target?.connectionId ?? "none");
  calls.push({ account, at: Date.now() });
  const status = answers.get(account) ?? 200;
  if (status !== 200) {
    return new Response(
      JSON.stringify({ error: { message: "Internal server error" } }),
      {
        status,
        headers: {
          "content-type": "application/json",
          "x-trouteai-selected-connection-id": account,
        },
      }
    );
  }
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
      headers: { "content-type": "application/json", "x-trouteai-selected-connection-id": account },
    }
  );
}

function send(name: string, strategy: string, signal: AbortSignal) {
  return handleComboChat({
    body: { model: name, messages: [{ role: "user", content: `${name}: hello` }], stream: false },
    combo: {
      name,
      strategy,
      models: ["alpha", "bravo"].map((id, i) => ({
        id: `${name}-${i}`,
        kind: "model",
        model: MODEL,
        providerId: "kiro",
        connectionId: id,
      })),
      // Provider cooldown and model lockout stay out of the way: only the retry wait is tested.
      config: { maxRetries: 1, retryDelayMs: 2000 },
    },
    handleSingleModel: handleSingleModel as never,
    isModelAvailable: (async () => true) as never,
    log: quiet,
    settings: {
      resilienceSettings: { providerCooldown: { enabled: false } },
      modelLockout: { enabled: false },
    },
    allCombos: [],
    signal,
  } as never) as Promise<Response>;
}

const reset = () => {
  logLines.length = 0;
  calls.length = 0;
  answers.clear();
  semaphore.resetAll();
  sticky.clearAllStickyBindings();
  clearAllModelLockouts();
  resetPacing();
};

for (const strategy of ["round-robin", "priority"]) {
  reset();
  answers.set("alpha", 500);
  const name = `leave-${strategy}`;
  const ac = new AbortController();
  // The first account is asked first: round-robin starts at its counter (0), priority in order.
  const started = Date.now();
  const pending = send(name, strategy, ac.signal);
  let abortedAt = 0;
  const waitForFirst = async () => {
    for (let i = 0; i < 200 && calls.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
  };
  await waitForFirst();
  await new Promise((r) => setTimeout(r, 200));
  abortedAt = Date.now();
  ac.abort();
  const res = await pending;
  const endedAfter = Date.now() - abortedAt;
  const late = calls.filter((c) => c.at >= abortedAt);
  check(
    `${strategy}: the first account answered 500 before the client left`,
    calls.length >= 1 && calls[0].account === "alpha",
    calls.map((c) => c.account).join(",")
  );
  check(
    `${strategy}: nothing goes upstream after the client left`,
    late.length === 0,
    `${late.length} calls after the leave: ${late.map((c) => c.account).join(",")}`
  );
  check(
    `${strategy}: the retry wait ends right after the leave`,
    endedAfter < 500,
    `${endedAfter} ms after the leave, ${Date.now() - started} ms in all`
  );
  check(`${strategy}: the answer is 499`, res.status === 499, `status ${res.status}`);
}

// A client that stays: the retry wait and the next account are unchanged.
{
  reset();
  answers.set("alpha", 500);
  const ac = new AbortController();
  const t = Date.now();
  const res = await send("stay-round-robin", "round-robin", ac.signal);
  const took = Date.now() - t;
  check(
    "round-robin, client stays: the first account is asked twice, 2 s apart, then the next answers",
    res.status === 200 &&
      calls.map((c) => c.account).join(",") === "alpha,alpha,bravo" &&
      calls[1].at - calls[0].at >= 1900,
    `${res.status}; ${calls.map((c) => c.account).join(",")}; ${took} ms`
  );
}

// A combo that runs another combo as one of its steps (nested execute mode): its first unit
// answers 500, the client leaves during the retry delay before that unit is asked again.
function sendNested(signal: AbortSignal | null) {
  const child = {
    name: "nest-child",
    strategy: "priority",
    models: [{ id: "nest-child-0", kind: "model", model: MODEL, providerId: "kiro", connectionId: "bravo" }],
    config: {},
  };
  const parent = {
    name: "nest-parent",
    strategy: "priority",
    models: [
      { id: "nest-parent-0", kind: "model", model: MODEL, providerId: "kiro", connectionId: "alpha" },
      { id: "nest-parent-1", kind: "combo-ref", comboName: "nest-child" },
    ],
    config: { maxRetries: 1, retryDelayMs: 2000, nestedComboMode: "execute" },
  };
  return handleComboChat({
    body: { model: parent.name, messages: [{ role: "user", content: "nested: hello" }], stream: false },
    combo: parent,
    handleSingleModel: handleSingleModel as never,
    isModelAvailable: (async () => true) as never,
    log: quiet,
    settings: {
      resilienceSettings: { providerCooldown: { enabled: false } },
      modelLockout: { enabled: false },
    },
    allCombos: [parent, child],
    signal,
  } as never) as Promise<Response>;
}

{
  reset();
  answers.set("alpha", 500);
  const ac = new AbortController();
  const pending = sendNested(ac.signal);
  for (let i = 0; i < 200 && calls.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
  await new Promise((r) => setTimeout(r, 200));
  const abortedAt = Date.now();
  ac.abort();
  const res = await pending;
  const endedAfter = Date.now() - abortedAt;
  const late = calls.filter((c) => c.at >= abortedAt);
  check(
    "nested combo: the first unit answered 500 before the client left",
    calls.length >= 1 && calls[0].account === "alpha",
    calls.map((c) => c.account).join(",")
  );
  check(
    "nested combo: nothing goes upstream after the client left",
    late.length === 0,
    `${late.length} calls after the leave: ${late.map((c) => c.account).join(",")}`
  );
  check(
    "nested combo: the retry wait ends right after the leave",
    endedAfter < 500,
    `${endedAfter} ms after the leave`
  );
  check("nested combo: the answer is 499", res.status === 499, `status ${res.status}`);
}

// A client that stays: the nested combo retries its first unit after 2 s, then the child answers.
{
  reset();
  answers.set("alpha", 500);
  const res = await sendNested(new AbortController().signal);
  check(
    "nested combo, client stays: the first unit is asked twice, 2 s apart, then the child answers",
    res.status === 200 &&
      calls.map((c) => c.account).join(",") === "alpha,alpha,bravo" &&
      calls[1].at - calls[0].at >= 1900,
    `${res.status}; ${calls.map((c) => c.account).join(",")}`
  );
}

if (failed > 0 || process.env.CHECK_LOG === "1") for (const l of logLines) console.log(`LOG   ${l}`);
console.log(failed === 0 ? "all passed" : `${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
