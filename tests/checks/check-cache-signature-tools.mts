// Semantic cache key: two requests get the same key only when the answer they ask for is the same.
// - Tool conversations: assistant tool calls, the call a tool result answers, and the Responses
//   function_call / function_call_output items (which have no role or content) are part of the key,
//   so two different tool conversations never share a stored answer.
// - A plain message (Chat or a Responses `message` item) keeps exactly the key it had.
// - Answer-changing request fields (parallel_tool_calls, logprobs, top_logprobs, verbosity, effort,
//   output_config, generationConfig, prediction, modalities, audio, web search options) are part of
//   the key; a field sent as null counts as not sent, and service_tier does not change the key.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-cache-signature-tools.mts
import crypto from "node:crypto";

process.on("warning", () => {});

const { generateSignature } = await import("../../src/lib/semanticCache.ts");
const { semanticCacheParams, semanticCacheConversation } =
  await import("../../open-sse/handlers/chatCore/semanticCacheStore.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const sig = (conversation: unknown) => generateSignature("m", conversation, 0, 1);
const keyOf = (body: Record<string, unknown>) =>
  generateSignature("m", semanticCacheConversation(body as never), 0, 1);

// The key as it was built before: role and content only.
const legacy = (items: Array<{ role?: string; content?: unknown }>) =>
  crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        model: "m",
        messages: items.map((i) => ({
          role: i.role ?? "user",
          content: typeof i.content === "string" ? i.content : JSON.stringify(i.content),
        })),
        temperature: 0,
        top_p: 1,
      })
    )
    .digest("hex");

// ── Chat tool conversations ──
const call = (args: string, id = "call_1") => ({
  role: "assistant",
  content: null,
  tool_calls: [{ id, type: "function", function: { name: "weather", arguments: args } }],
});
const user = { role: "user", content: "Weather?" };
check(
  "assistant tool calls with other arguments give another key",
  sig([user, call('{"city":"Paris"}')]) !== sig([user, call('{"city":"Tokyo"}')])
);
check(
  "a tool result for another call id gives another key",
  sig([user, call("{}"), { role: "tool", tool_call_id: "call_1", content: "sunny" }]) !==
    sig([user, call("{}"), { role: "tool", tool_call_id: "call_2", content: "sunny" }])
);
check(
  "the same tool conversation keeps one key",
  sig([user, call('{"city":"Paris"}'), { role: "tool", tool_call_id: "call_1", content: "x" }]) ===
    sig([user, call('{"city":"Paris"}'), { role: "tool", tool_call_id: "call_1", content: "x" }])
);
check(
  "a legacy function_call message is part of the key",
  sig([
    user,
    { role: "assistant", content: null, function_call: { name: "a", arguments: "1" } },
  ]) !==
    sig([user, { role: "assistant", content: null, function_call: { name: "a", arguments: "2" } }])
);

// ── Responses items without role or content ──
const fc = (args: string, callId = "fc_1") => ({
  type: "function_call",
  call_id: callId,
  name: "weather",
  arguments: args,
});
const out = (output: string, callId = "fc_1") => ({
  type: "function_call_output",
  call_id: callId,
  output,
});
check(
  "Responses function_call items with other arguments give another key",
  sig([user, fc('{"city":"Paris"}')]) !== sig([user, fc('{"city":"Tokyo"}')])
);
check(
  "Responses function_call_output items with other output give another key",
  sig([user, fc("{}"), out("sunny")]) !== sig([user, fc("{}"), out("snow")])
);
check(
  "a function_call is not taken for its output",
  sig([user, fc("{}")]) !== sig([user, out("{}")])
);

// ── Plain messages keep their key ──
const plain = [
  { role: "system", content: "Be short." },
  { role: "user", content: "Hi" },
  { role: "assistant", content: [{ type: "text", text: "Hello" }] },
];
check("plain Chat messages keep the key they had", sig(plain) === legacy(plain));
check(
  "a Responses message item keeps the key of the same plain message",
  sig([{ type: "message", role: "user", content: "Hi" }]) ===
    legacy([{ role: "user", content: "Hi" }])
);
check("a string input keeps its key", sig("Hi") === legacy([{ role: "user", content: "Hi" }]));
check("an empty or odd conversation does not throw", sig([]) === sig(null) && !!sig([null, 3]));

// ── Answer-changing request fields ──
const base = { messages: [user], temperature: 0 };
const fields: Array<[string, unknown, unknown]> = [
  ["parallel_tool_calls", true, false],
  ["logprobs", true, false],
  ["top_logprobs", 1, 5],
  ["verbosity", "low", "high"],
  ["effort", "low", "high"],
  ["output_config", { effort: "low" }, { effort: "max" }],
  ["generationConfig", { candidateCount: 1 }, { candidateCount: 2 }],
  ["generation_config", { temperature: 0 }, { temperature: 1 }],
  ["prediction", { type: "content", content: "a" }, { type: "content", content: "b" }],
  ["modalities", ["text"], ["text", "audio"]],
  ["audio", { voice: "alloy" }, { voice: "echo" }],
  ["web_search_options", {}, { search_context_size: "high" }],
  ["search_parameters", { mode: "on" }, { mode: "off" }],
];
for (const [field, a, b] of fields) {
  check(
    `${field}: other values give other keys, and a request without it keeps its own`,
    keyOf({ ...base, [field]: a }) !== keyOf({ ...base, [field]: b }) &&
      keyOf({ ...base, [field]: a }) !== keyOf(base) &&
      keyOf({ ...base, [field]: a }) === keyOf({ ...base, [field]: a })
  );
}
check("a request with none of the fields has no params", semanticCacheParams(base) === null);
check(
  "a field sent as null counts as not sent",
  semanticCacheParams({ ...base, stop: null, parallel_tool_calls: null }) === null &&
    keyOf({ ...base, logprobs: null }) === keyOf(base)
);
check(
  "falsy values still count (false, 0, empty string)",
  semanticCacheParams({ ...base, parallel_tool_calls: false }) !== null &&
    semanticCacheParams({ ...base, top_logprobs: 0 }) !== null &&
    semanticCacheParams({ ...base, stop: "" }) !== null
);
check(
  "service_tier does not change the key",
  keyOf({ ...base, service_tier: "flex" }) === keyOf(base)
);

// Cost of the extra fields on the read path: one pass over a short constant list. Timed in this
// thread's CPU time (a slow or busy computer does not count), the fastest of five rounds.
const cpuMs = () => {
  const used = process.threadCpuUsage();
  return (used.user + used.system) / 1000;
};
let perCallUs = Infinity;
for (let round = 0; round < 5; round++) {
  const at = cpuMs();
  for (let i = 0; i < 20000; i++) semanticCacheParams(base);
  perCallUs = Math.min(perCallUs, ((cpuMs() - at) / 20000) * 1000);
}
check(
  "params read stays cheap (under 5 us of CPU per request)",
  perCallUs < 5,
  `${perCallUs.toFixed(2)} us`
);

console.log(failed ? `\n${failed} check(s) FAILED` : "\nAll checks passed");
process.exit(failed ? 1 : 0);
