// A Chat Completions client may send its system prompt as a list of text parts. On the way to
// a Responses API upstream (Codex) that prompt became `instructions: ""` and its text reached
// the model nowhere. It now becomes the instructions, its parts joined by a line break. A system
// prompt sent as one string gives the same request as before. Fake data only; no network. Run
// from the repository root:
//   sh tests/checks/run.sh check-w2-responses-system.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { translateRequest, initTranslators } = await import("../../open-sse/translator/index.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");
await initTranslators();

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
type Json = Record<string, any>;
const toResponses = (messages: unknown[]) =>
  translateRequest(FORMATS.OPENAI, FORMATS.OPENAI_RESPONSES, "gpt-5", { messages }, true, null, "codex", null) as Json;
const user = { role: "user", content: "hi" };

const plain = toResponses([{ role: "system", content: "be brief" }, user]);
check("a system prompt as one string is the instructions", plain.instructions === "be brief", JSON.stringify(plain.instructions));
check("a system prompt as one string adds no input item", plain.input?.length === 1, String(plain.input?.length));

const parts = toResponses([{ role: "system", content: [{ type: "text", text: "be brief" }] }, user]);
check("a system prompt as one text part is the instructions", parts.instructions === "be brief", JSON.stringify(parts.instructions));
check("a system prompt as one text part adds no input item", parts.input?.length === 1, String(parts.input?.length));

const two = toResponses([{ role: "system", content: [{ type: "text", text: "be brief" }, { type: "text", text: "use English" }] }, user]);
check("two text parts are joined by a line break", two.instructions === "be brief\nuse English", JSON.stringify(two.instructions));

const dev = toResponses([{ role: "developer", content: [{ type: "text", text: "be brief" }] }, user]);
check("a developer prompt as text parts is the instructions", dev.instructions === "be brief", JSON.stringify(dev.instructions));

const none = toResponses([user]);
check("no system prompt still gives empty instructions", none.instructions === "", JSON.stringify(none.instructions));

const later = toResponses([{ role: "system", content: "be brief" }, user, { role: "system", content: [{ type: "text", text: "now stop" }] }]);
check("a later system prompt still goes in as a developer item",
  later.instructions === "be brief" && later.input?.[1]?.role === "developer" && later.input?.[1]?.content?.[0]?.text === "now stop",
  JSON.stringify(later.input?.[1]));

process.stdout.write(failed ? `${failed} failed\n` : "all passed\n");
process.exit(failed ? 1 : 0);
