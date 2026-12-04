// The PII masker with redaction off does no work: no copy of the request or the answer and no
// pattern pass (it used to copy every body and run its patterns over it); the request goes on as
// the same object. With redaction on, the result is what it always was.
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-pii-off.mts
import { PIIMaskerGuardrail } from "../../src/lib/guardrails/piiMasker.ts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

// what the masker gave before the off switch returned early (read on the earlier code)
const ON_EXPECTED =
  '{"model":"m","messages":[{"role":"user","content":"Mail me at [EMAIL_REDACTED] or call 555-123-4567."},' +
  '{"role":"user","content":[{"type":"text","text":"card [CARD_REDACTED]"}]}]}';
const guard = new PIIMaskerGuardrail({ enabled: true });
const body = () => ({
  model: "m",
  messages: [
    { role: "user", content: "Mail me at someone@example.com or call 555-123-4567." },
    { role: "user", content: [{ type: "text", text: "card 4111 1111 1111 1111" }] },
  ],
});
const answer = () => ({
  choices: [{ index: 0, message: { role: "assistant", content: "Write to someone@example.com" } }],
});

// count the copies and serialisations the guard makes
const realParse = JSON.parse;
const realStringify = JSON.stringify;
let work = 0;
const counting = () => {
  JSON.parse = ((...a: Parameters<typeof JSON.parse>) => (work++, realParse(...a))) as typeof JSON.parse;
  JSON.stringify = ((...a: Parameters<typeof JSON.stringify>) => (work++, realStringify(...a))) as typeof JSON.stringify;
};
const restore = () => {
  JSON.parse = realParse;
  JSON.stringify = realStringify;
};

process.env.PII_REDACTION_ENABLED = "false";
process.env.PII_RESPONSE_SANITIZATION = "false";
{
  const request = body();
  const text = realStringify(request);
  // warm-up: the first flag read opens the database (its own JSON work is not the guard's)
  await guard.preCall(body(), {} as never);
  await guard.postCall(answer(), {} as never);
  work = 0;
  counting();
  const pre = await guard.preCall(request, {} as never);
  const post = await guard.postCall(answer(), {} as never);
  restore();
  check(
    "off: the request goes on as the same object, unchanged",
    !("modifiedPayload" in pre && pre.modifiedPayload) && realStringify(request) === text && pre.block === false
  );
  check("off: no copy and no serialising of the request or the answer", work === 0, `${work} calls`);
  check("off: the answer is not changed", !("modifiedResponse" in post && post.modifiedResponse) && post.block === false);
}

process.env.PII_REDACTION_ENABLED = "true";
process.env.PII_RESPONSE_SANITIZATION = "true";
{
  const request = body();
  const pre = await guard.preCall(request, {} as never);
  const masked = realStringify((pre as { modifiedPayload?: unknown }).modifiedPayload ?? null);
  write(`INFO  on: ${masked}`);
  check(
    "on: the request is masked as before (the e-mail address does not pass, the original object is untouched)",
    !!(pre as { modifiedPayload?: unknown }).modifiedPayload &&
      !masked.includes("someone@example.com") &&
      realStringify(request).includes("someone@example.com"),
    masked.slice(0, 200)
  );
  check("on: the result is the one the masker always gave", masked === ON_EXPECTED, masked);
  const post = await guard.postCall(answer(), {} as never);
  const out = realStringify((post as { modifiedResponse?: unknown }).modifiedResponse ?? null);
  check("on: the answer is masked", !out.includes("someone@example.com") && out !== "null", out.slice(0, 200));
}

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
