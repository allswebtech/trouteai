// A thinking block without a signature (or with an empty one) never reaches a Claude upstream:
// the Messages API refuses the whole request (400 "Invalid `signature` in `thinking` block") and
// every later turn of that conversation with it. Such a block is taken out of its assistant turn;
// the other blocks stay in their order; redacted_thinking and signed thinking pass byte for byte.
// The stand-in upstream answers that exact 400 for an empty or missing signature (and for a
// signature it did not issue), 200 otherwise. Both Claude providers; in-process, fetch replaced.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-claude-signatures.mts
import { POST as messagesPost } from "../../src/app/api/v1/messages/route.ts";
import { createProviderConnection } from "../../src/lib/db/providers.ts";
import { createApiKey } from "../../src/lib/db/apiKeys.ts";

// The /v1 routes check the client's key themselves (an in-process call has no authz proxy
// in front), so the requests carry a real key of the throwaway database.
process.env.API_KEY_SECRET ||= "fake-check-secret-0000000000000000";
const CLIENT_KEY = ((await createApiKey("check client", "check-machine")) as { key: string }).key;

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const FOREIGN = "Zm9yZWlnbi1zaWduYXR1cmU="; // a signature this service did not issue
let sent: any[] = [];
globalThis.fetch = (async (input: unknown, init: { body?: string } = {}) => {
  const url = String(input instanceof Request ? input.url : input);
  // only the Messages calls count (the subscription way also asks for its account's state)
  if (!url.startsWith("https://api.anthropic.com/") || !/\/v1\/messages/.test(url)) {
    return new Response("{}", { status: 404 });
  }
  const body = JSON.parse(String(init.body || "{}"));
  sent.push(body);
  for (const [i, m] of (body.messages || []).entries()) {
    if (!Array.isArray(m.content)) continue;
    for (const [j, b] of m.content.entries()) {
      if (b?.type === "thinking" && (typeof b.signature !== "string" || b.signature === "" || b.signature === FOREIGN)) {
        return new Response(
          JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: `messages.${i}.content.${j}: Invalid \`signature\` in \`thinking\` block` }, request_id: "req_sig_1" }),
          { status: 400, headers: { "content-type": "application/json", "request-id": "req_sig_1" } }
        );
      }
    }
  }
  return new Response(
    JSON.stringify({ id: "msg_fake_s", type: "message", role: "assistant", model: body.model, content: [{ type: "text", text: "OK" }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 3, output_tokens: 1 } }),
    { headers: { "content-type": "application/json" } }
  );
}) as never;

await createProviderConnection({ provider: "anthropic", authType: "apikey", name: "k", apiKey: "sk-ant-api03-fake-sig", isActive: true });
await createProviderConnection({
  provider: "claude",
  authType: "oauth",
  name: "s",
  email: "subscriber@example.invalid",
  accessToken: "sk-ant-oat01-fake-sig",
  refreshToken: "sk-ant-ort01-fake-sig",
  expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  providerSpecificData: { cliUserID: "f".repeat(64), accountUUID: "00000000-0000-4000-8000-0000000000cc" },
  isActive: true,
});

const headers = {
  authorization: `Bearer ${CLIENT_KEY}`,
  "content-type": "application/json",
  "anthropic-version": "2023-06-01",
  "user-agent": "claude-cli/2.1.333 (external, cli)",
  "x-app": "cli",
};
async function send(model: string, messages: unknown[]) {
  sent = [];
  const res = await messagesPost(
    new Request("http://localhost/v1/messages", {
      method: "POST",
      headers,
      body: JSON.stringify({ model, max_tokens: 64, thinking: { type: "adaptive" }, messages }),
    }),
    {}
  );
  const text = await res.text();
  return { status: res.status, text, sent: [...sent] };
}
const user = (t: string) => ({ role: "user", content: [{ type: "text", text: t }] });
const SIGNED = { type: "thinking", thinking: "Signed plan.", signature: "c2lnbmVkLWJ5LXRoZS1zZXJ2aWNl" };
const REDACTED = { type: "redacted_thinking", data: "cmVkYWN0ZWQ=" };

for (const prefix of ["anthropic/", "claude/"]) {
  const kind = prefix === "claude/" ? "subscription" : "api-key";
  const model = `${prefix}claude-opus-5-5`;

  // the shape the Kiro way leaves after a re-ask: refused attempts unsigned, the last signed
  const mixed = [
    user("Question one."),
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Refused attempt.", signature: "" },
        { type: "thinking", thinking: "Second attempt." },
        SIGNED,
        { type: "text", text: "Answer one." },
      ],
    },
    user("Question two."),
  ];
  const r = await send(model, mixed);
  const up = r.sent[0];
  const turn = up?.messages?.[1]?.content ?? [];
  check(`${kind}: a turn with unsigned thinking answers 200 at the first try`, r.status === 200 && r.sent.length === 1, `${r.status} ${r.sent.length} tries ${r.text.slice(0, 160)}`);
  check(
    `${kind}: the unsigned blocks are taken out, the signed one and the text stay in their order`,
    JSON.stringify(turn) === JSON.stringify([SIGNED, { type: "text", text: "Answer one." }]),
    JSON.stringify(turn).slice(0, 200)
  );

  // the real case: the unsigned block in the open tool loop (the recovery protects that turn)
  const toolLoop = [
    user("Look the word up, then answer."),
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Singularize, then look it up.", signature: "" },
        { type: "text", text: "Looking it up." },
        { type: "tool_use", id: "toolu_sig_1", name: "lab_lookup", input: { word: "zebra" } },
      ],
    },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_sig_1", content: "zebra: a striped horse" }] },
  ];
  const t = await send(model, toolLoop);
  check(
    `${kind}: an unsigned block in the open tool loop no longer fails the turn (200, the tool chain kept)`,
    t.status === 200 &&
      // (the subscription way renames tools on the wire: compare kinds and ids)
      JSON.stringify((t.sent[0]?.messages?.[1]?.content ?? []).map((b: any) => [b.type, b.text ?? b.id])) ===
        JSON.stringify([["text", "Looking it up."], ["tool_use", "toolu_sig_1"]]) &&
      t.sent[0]?.messages?.length === 3,
    `${t.status} ${t.sent.length} tries ${JSON.stringify(t.sent[0]?.messages?.[1]?.content ?? t.text).slice(0, 160)}`
  );

  // a turn that held nothing but an unsigned thinking block
  const onlyUnsigned = [
    user("Question one."),
    { role: "assistant", content: [{ type: "thinking", thinking: "Lost.", signature: "" }] },
    user("Question two."),
  ];
  const e = await send(model, onlyUnsigned);
  write(`INFO  ${kind}: emptied turn sent as ${JSON.stringify(e.sent[0]?.messages ?? null).slice(0, 300)}`);
  check(`${kind}: a turn left empty still gives a valid request (200)`, e.status === 200, `${e.status} ${e.text.slice(0, 160)}`);
  check(
    `${kind}: no thinking block without a signature reaches the service`,
    !JSON.stringify(e.sent).includes('"signature":""'),
    ""
  );

  // nothing to take out: the bytes of the messages stay as the client sent them
  const clean = [
    user("Question one."),
    { role: "assistant", content: [SIGNED, REDACTED, { type: "text", text: "Answer one." }] },
    user("Question two."),
  ];
  const c = await send(model, clean);
  check(
    `${kind}: signed thinking and redacted_thinking pass byte for byte (messages unchanged)`,
    c.status === 200 && JSON.stringify(c.sent[0]?.messages) === JSON.stringify(clean),
    JSON.stringify(c.sent[0]?.messages ?? c.text).slice(0, 200)
  );

  // a signature of another kind of upstream: the service still says no
  const foreign = [
    user("Question one."),
    { role: "assistant", content: [{ type: "thinking", thinking: "From elsewhere.", signature: FOREIGN }, { type: "text", text: "Answer one." }] },
    user("Question two."),
  ];
  const f = await send(model, foreign);
  check(
    `${kind}: a signature the service refuses is recovered once without the historical thinking (200)`,
    f.status === 200 && f.sent.length === 2 && !JSON.stringify(f.sent[1]?.messages).includes(FOREIGN),
    `${f.status} ${f.sent.length} tries ${f.text.slice(0, 160)}`
  );
}

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
