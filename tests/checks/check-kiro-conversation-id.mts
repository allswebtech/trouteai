// The conversation id of a Kiro request is a uuid v5 of the first 4000 UTF-16 units of the first
// user message. A character outside the basic plane (an emoji, for one) that sits across unit
// 4000 is cut in half by that limit, and the half that is left cannot be hashed as text: the
// translation throws "URI malformed" and the request fails (HTTP 500), on every turn of that
// session, since the first message never changes. A valid Messages API request must translate.
// Fake data only; no network. Run from the repository root:
//   sh tests/checks/run.sh check-kiro-conversation-id.mts
const write = (line: string) => process.stdout.write(`${line}\n`);
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { initTranslators, translateRequest } = await import("../../open-sse/translator/index.ts");
await initTranslators();

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

type Json = Record<string, any>;
const CREDS = { providerSpecificData: { profileArn: "arn:aws:codewhisperer:us-east-1:000000000000:profile/TEST" } };
const SWITCH = "TROUTEAI_KIRO_CLAUDE_DIRECT";
/** The conversation id, or the error the translation threw. */
function conversationId(body: Json, direct: boolean, withOriginal: boolean): string {
  if (direct) delete process.env[SWITCH];
  else process.env[SWITCH] = "0";
  try {
    const payload = translateRequest(
      "claude", "kiro", body.model, structuredClone(body), true, CREDS, "kiro", null,
      // chatCore hands over the client's body from before compression: its first user message
      // seeds the id.
      withOriginal ? { preCompressionBody: structuredClone(body) } : undefined
    );
    return payload.conversationState.conversationId;
  } catch (e) {
    return `threw ${e instanceof Error ? e.message : String(e)}`;
  } finally {
    delete process.env[SWITCH];
  }
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const request = (firstText: unknown): Json => ({
  model: "claude-opus-5-5",
  max_tokens: 32000,
  system: "You are Claude Code.",
  messages: [
    { role: "user", content: firstText },
    { role: "assistant", content: "ok" },
    { role: "user", content: "next" },
  ],
});

const EMOJI = "\u{1F600}"; // two UTF-16 units
for (const direct of [true, false]) {
  for (const withOriginal of [true, false]) {
    const where = `${direct ? "direct path" : "switch off"}${withOriginal ? ", with the body from before compression" : ""}`;
    // The same text with the emoji one unit earlier (whole inside the limit) is the control.
    const inside = conversationId(request("a".repeat(3998) + EMOJI + " and the rest of the text"), direct, withOriginal);
    check(`${where}: an emoji that ends at unit 4000 translates`, UUID.test(inside), inside);
    const across = conversationId(request("a".repeat(3999) + EMOJI + " and the rest of the text"), direct, withOriginal);
    check(`${where}: an emoji across unit 4000 of the first user message translates`, UUID.test(across), across);
    const blocks = conversationId(
      request([{ type: "text", text: "a".repeat(3999) + EMOJI }, { type: "text", text: "the question" }]),
      direct,
      withOriginal
    );
    check(`${where}: the same in a text block translates`, UUID.test(blocks), blocks);
  }
}
// The ids that work today must stay what they are (a mend must not move a running session to a
// new id): a plain first message keeps this id.
{
  const id = conversationId(request("Fix the login bug"), true, true);
  check("a plain first message keeps its id", id === "29e50710-0db2-5a30-b8ba-eb509bb061e4", id);
  const accents = conversationId(request("Größe prüfen, s'il vous plaît: 日本語 " + EMOJI), true, true);
  check("a first message with accents and an emoji inside the limit has an id", UUID.test(accents), accents);
}

// A lone surrogate inside the limit (a client that cut a string itself) translates too.
{
  const lone = conversationId(request("half of a pair: \uD83D and on"), true, true);
  check("a lone surrogate in the first user message translates", UUID.test(lone), lone);
}
// OpenAI-format clients share the rule.
{
  let id = "";
  try {
    const payload = translateRequest(
      "openai", "kiro", "claude-opus-5-5",
      { model: "claude-opus-5-5", messages: [{ role: "user", content: "a".repeat(3999) + EMOJI + " rest" }] },
      true, CREDS, "kiro", null
    );
    id = payload.conversationState.conversationId;
  } catch (e) {
    id = `threw ${e instanceof Error ? e.message : String(e)}`;
  }
  check("an OpenAI-format client: an emoji across unit 4000 translates", UUID.test(id), id);
}

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
