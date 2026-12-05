// A new conversation of a round-robin combo whose every slot is in use waits in the combo's queue
// for the first slot that frees, and the log says so: a line when the wait starts and a line when
// it ends with a slot. Before, that wait logged nothing unless it timed out, so a slow answer
// looked like a slow provider. In-process, stand-in accounts of one slot each; no network.
// Run from the repository root:
//   sh tests/checks/run.sh check-slot-wait-log.mts
import { handleComboChat } from "../../open-sse/services/combo.ts";
import * as semaphore from "../../open-sse/services/rateLimitSemaphore.ts";
import * as sticky from "../../open-sse/services/combo/sessionStickiness.ts";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const logLines: string[] = [];
const note = (level: string) => (tag: string, msg: unknown) =>
  logLines.push(`${level} ${tag} ${String(msg)}`);
const log = { info: note("info"), warn: note("warn"), debug() {}, error: note("error") };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
sticky.__setStickinessHeadroomFetcherForTests(async () => undefined);
sticky.__setStickinessConnectionFetcherForTests(async () => ({}));
sticky.__setStickinessQuotaCheckerForTests(() => false);

const MODEL = "kiro/claude-opus-5.5";
const ACCOUNTS = ["alpha", "bravo"];
const served: Record<string, string> = {};

async function handleSingleModel(
  body: Record<string, unknown>,
  _modelStr: string,
  target: { connectionId?: string }
) {
  const account = String(target?.connectionId);
  const messages = body.messages as Array<{ role: string; content: string }>;
  served[messages[messages.length - 1].content] = account;
  await sleep(600);
  return new Response(
    JSON.stringify({
      id: "msg_fake",
      type: "message",
      role: "assistant",
      model: MODEL,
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

function send(tag: string, config: Record<string, unknown> = {}) {
  return handleComboChat({
    body: { model: "slots", messages: [{ role: "user", content: tag }], stream: false },
    combo: {
      name: "slots",
      strategy: "round-robin",
      models: ACCOUNTS.map((id, i) => ({
        id: `slots-${i}`,
        kind: "model",
        model: MODEL,
        providerId: "kiro",
        connectionId: id,
        weight: 0,
      })),
      config: { concurrencyPerModel: 1, ...config },
    },
    handleSingleModel: handleSingleModel as never,
    isModelAvailable: (async () => true) as never,
    log,
    settings: {},
    allCombos: [],
    signal: null,
  } as never) as Promise<Response>;
}
const reset = () => {
  logLines.length = 0;
  semaphore.resetAll();
  sticky.clearAllStickyBindings();
};

// 1. Both slots are taken by two conversations; a third waits for the first that frees.
{
  reset();
  const first = send("conversation one");
  const second = send("conversation two");
  await sleep(100);
  const at = Date.now();
  const third = await send("conversation three");
  const ms = Date.now() - at;
  await Promise.all([first, second]);
  check(
    "1. a third conversation while both slots are in use waits and is answered",
    third.status === 200 && ms >= 300 && !!served["conversation three"],
    `${third.status} after ${ms} ms`
  );
  check(
    "1. the log says the conversation waits for a slot, and for how long at most",
    logLines.some((l) =>
      /^info COMBO-RR All 2 slots of slots are in use: waiting up to \d+s/.test(l)
    ),
    logLines.filter((l) => /slot/.test(l)).join(" | ") || "no slot line"
  );
  check(
    "1. the log says when it got one, and on which account",
    logLines.some((l) =>
      /^info COMBO-RR Waited \d+s for a slot of slots: got one on account (alpha|bravo)/.test(l)
    ),
    logLines.filter((l) => /slot/.test(l)).join(" | ") || "no slot line"
  );
}

// 2. No wait, no line: a request that finds a free slot logs no slot wait.
{
  reset();
  const r = await send("conversation four");
  check(
    "2. a request that finds a free slot logs no slot wait",
    r.status === 200 && !logLines.some((l) => /for a slot|slots of slots are in use/.test(l)),
    logLines.join(" | ")
  );
}

// 3. The wait ends with no slot: the busy line as before, after the start line.
{
  reset();
  const first = send("conversation five");
  const second = send("conversation six");
  await sleep(100);
  const r = await send("conversation seven", { queueTimeoutMs: 200 });
  await Promise.all([first, second]);
  const start = logLines.findIndex((l) => /slots of slots are in use: waiting/.test(l));
  const busy = logLines.findIndex((l) => /Gateway busy: no slot of combo slots freed/.test(l));
  check(
    "3. a wait past the budget: 429 busy, the start line, then the busy line as before",
    r.status === 429 && start >= 0 && busy > start,
    `${r.status} start ${start} busy ${busy}`
  );
}

reset();
process.exit(failed ? 1 : 0);
