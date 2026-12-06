// tryBackedChat caps a web chat at 45 s with its own timer when the caller gives no abort signal.
// The timer was never cleared, so every answer left a 45 s timer (and its abort controller)
// behind after it returned. It is now cleared when the call ends. In-process: the fast path is
// the module's own test override, nothing leaves the machine.
//
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-backed-chat-timer.mts
process.on("warning", () => {});

const chat = await import("../../open-sse/services/browserBackedChat.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const timers = () => process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;

let seenSignal: AbortSignal | null | undefined;
chat.__setHttpBackedChatOverrideForTesting(async (req) => {
  seenSignal = req.signal;
  return {
    status: 200,
    contentType: "text/event-stream",
    body: Buffer.from("data: [DONE]\n\n"),
    isStealth: true,
    timing: { acquireContextMs: 0, navigateMs: 0, submitMs: 0, captureResponseMs: 0, totalMs: 0 },
  };
});

const request = {
  poolKey: "duckduckgo-web",
  chatUrl: "https://duckduckgo.com/duckchat/v1/chat",
  chatPageUrl: "https://duckduckgo.com/",
  chatUrlMatchDomain: "duckduckgo.com",
  userMessage: "hello",
  inputSelector: "textarea",
};

const before = timers();
const result = await chat.tryBackedChat(request);
const after = timers();
check("the answer comes back", result.status === 200, `status ${result.status}`);
check("the fast path got the time-limit signal", seenSignal instanceof AbortSignal);
check("no timer is left after the call", after === before, `${before} before, ${after} after`);
check("the signal was not aborted on the way", seenSignal?.aborted === false);

chat.__resetHttpBackedChatOverrideForTesting();
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
