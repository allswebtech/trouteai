// A successful combo turn of a session writes one row of the model it used into the session's
// model history (universal handoff, on by default); before, it wrote the same row twice, so the
// table grew twice as fast. The model read back for the next turn stays the one used.
// In-process, a throwaway DATA_DIR, a stand-in upstream.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-session-history.mts
import { handleComboChat } from "../../open-sse/services/combo.ts";
import * as sticky from "../../open-sse/services/combo/sessionStickiness.ts";
import { getDbInstance } from "../../src/lib/db/core.ts";
import { getLastSessionModel } from "../../src/lib/db/contextHandoffs.ts";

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

const MODEL = "anthropic/claude-sonnet-4-5";
async function handleSingleModel(_b: unknown, modelStr: string) {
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

const name = "history-pair";
const SESSION = "made-up-session-0001";
async function turn(n: number) {
  return (await handleComboChat({
    body: { model: name, messages: [{ role: "user", content: `turn ${n}` }], stream: false },
    combo: {
      name,
      strategy: "priority",
      models: [{ id: `${name}-0`, kind: "model", model: MODEL, providerId: "anthropic" }],
      config: { maxRetries: 0 },
    },
    handleSingleModel: handleSingleModel as never,
    isModelAvailable: (async () => true) as never,
    log: quiet,
    settings: {
      disableSessionStickiness: true,
      resilienceSettings: { providerCooldown: { enabled: false } },
      modelLockout: { enabled: false },
    },
    allCombos: [],
    relayOptions: { sessionId: SESSION },
    signal: null,
  } as never)) as Response;
}

type Db = { prepare: (sql: string) => { get: (...a: unknown[]) => unknown } };
const rowsOfSession = () =>
  (
    (getDbInstance() as unknown as Db)
      .prepare("SELECT COUNT(*) AS n FROM session_model_history WHERE session_id = ? AND combo_name = ?")
      .get(SESSION, name) as { n: number }
  ).n;

const first = await turn(1);
check("the first turn is answered", first.status === 200, String(first.status));
check("one turn writes one row of the session's model history", rowsOfSession() === 1, `${rowsOfSession()} rows`);
const second = await turn(2);
check("two turns write two rows", second.status === 200 && rowsOfSession() === 2, `${second.status}; ${rowsOfSession()} rows`);
check(
  "the next turn reads back the model used",
  getLastSessionModel(SESSION, name) === MODEL,
  String(getLastSessionModel(SESSION, name))
);

write(failed === 0 ? "all passed" : `${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
