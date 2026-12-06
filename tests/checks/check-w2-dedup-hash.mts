// Concurrent identical requests share one upstream call (requestDedup). "Identical" must cover
// everything that shapes the answer: two requests that differ in their prompt (Responses
// `input` / `instructions`, a Claude `system`, Gemini `contents`) must never share an answer,
// or one client is handed the answer to another client's question.
import { computeRequestHash, deduplicate, shouldDeduplicate } from "../../open-sse/services/requestDedup.ts";

let failed = false;
function check(name: string, ok: boolean, detail = "") {
  if (ok) console.log(`PASS ${name}`);
  else {
    failed = true;
    console.log(`FAIL ${name}${detail ? `: ${detail}` : ""}`);
  }
}

const base = { model: "example/model-a", temperature: 0, stream: false };
const pairs: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
  ["Responses input", { ...base, input: "What is the shop password?" }, { ...base, input: "Say hello" }],
  ["Responses instructions", { ...base, input: "hi", instructions: "Answer in French" }, { ...base, input: "hi", instructions: "Answer in German" }],
  ["Claude system", { ...base, system: "You are alpha", messages: [{ role: "user", content: "hi" }] }, { ...base, system: "You are beta", messages: [{ role: "user", content: "hi" }] }],
  ["Gemini contents", { ...base, contents: [{ role: "user", parts: [{ text: "one" }] }] }, { ...base, contents: [{ role: "user", parts: [{ text: "two" }] }] }],
  ["stop sequences", { ...base, messages: [{ role: "user", content: "count" }], stop: ["3"] }, { ...base, messages: [{ role: "user", content: "count" }], stop: ["9"] }],
];
for (const [label, a, b] of pairs) {
  check(`both ${label} requests are dedup candidates`, shouldDeduplicate(a) && shouldDeduplicate(b));
  check(`${label}: different prompts get different hashes`, computeRequestHash(a) !== computeRequestHash(b));
}

// The same request still shares one call, whatever the stream flag, user or metadata say.
const one = { ...base, messages: [{ role: "user", content: "hi" }], metadata: { user_id: "alpha" }, user: "alpha" };
const two = { ...base, messages: [{ role: "user", content: "hi" }], metadata: { user_id: "beta" }, user: "beta" };
check("identical prompts share a hash (user and metadata left out)", computeRequestHash(one) === computeRequestHash(two));
const reordered = { messages: [{ role: "user", content: "hi" }], stream: false, temperature: 0, model: "example/model-a" };
check("field order does not matter", computeRequestHash({ ...base, messages: [{ role: "user", content: "hi" }] }) === computeRequestHash(reordered));
check("hash is 16 hex characters", /^[0-9a-f]{16}$/.test(computeRequestHash(one)));

// End to end through deduplicate(): two concurrent calls with different input each get their own answer.
const [h1, h2] = [computeRequestHash(pairs[0][1]), computeRequestHash(pairs[0][2])];
let calls = 0;
const answer = (text: string) => async () => {
  calls++;
  await new Promise((r) => setTimeout(r, 50));
  return text;
};
const [r1, r2] = await Promise.all([deduplicate(h1, answer("answer for the first")), deduplicate(h2, answer("answer for the second"))]);
check("second client gets its own answer", r2.result === "answer for the second", `got "${r2.result}" (deduplicated: ${r2.wasDeduplicated})`);
check("each request reached the upstream", calls === 2, String(calls));
check("first client gets its own answer", r1.result === "answer for the first");

process.exit(failed ? 1 : 0);
