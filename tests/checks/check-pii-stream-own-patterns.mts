// Streamed answers with "PII response sanitization" on and the owner's own patterns saved.
// Every scan of the held-back text is one bounded run of those patterns (piiPatternBudget.ts),
// so the stream scans its buffer once it holds a step of characters more than the window, not
// at every delta. This check holds:
// 1. The masking is the same as on the whole answer: an employee id or a mail split over two
//    or three deltas, at every split point, and one at the very end, is masked in Chat
//    Completions, Claude and Responses streams.
// 2. A stream of 1000 deltas makes one bounded call per scan for all patterns together: about
//    one per 64 characters, never one per delta or per pattern.
// 3. With no own pattern every delta is scanned and sent as before, and no bounded call is made.
// 4. In warn mode the bytes go out unchanged and the detect-only scan takes the same steps.
// 5. The common patterns the save gate passes stay on in a request and in a stream.
// In-process, no network. Run from the repository root:
//   sh tests/checks/run.sh check-pii-stream-own-patterns.mts
import vm from "node:vm";

process.env.PII_RESPONSE_SANITIZATION = "true";
process.env.PII_RESPONSE_SANITIZATION_MODE = "redact";
process.env.PII_REDACTION_ENABLED = "true"; // the request masker of section 5
const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};

let boundedCalls = 0;
const realRunInContext = vm.Script.prototype.runInContext;
vm.Script.prototype.runInContext = function (...args: Parameters<typeof realRunInContext>) {
  boundedCalls++;
  return realRunInContext.apply(this, args);
};

const { createPiiSseTransform } = await import("../../src/lib/streamingPiiTransform.ts");
const { sanitizePII } = await import("../../src/lib/piiSanitizer.ts");
const { setPiiSettings } = await import("../../src/lib/db/piiSettings.ts");
const { getPiiRuleConfig, resetPiiRuleConfig } = await import("../../src/lib/pii/piiRuleConfig.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const CUSTOM = "[CUSTOM_REDACTED]";
const ID = "EMP-123456";
const pattern = (id: string, source: string, flags?: string) => ({
  id,
  name: id,
  type: "regex" as const,
  pattern: source,
  flags,
  enabled: true,
});
const ONE = [pattern("emp", "\\bEMP-\\d{6}\\b")];
const THREE = [
  ...ONE,
  pattern("passport", "[A-Z]{2}\\d{7}"),
  pattern("secret", "(?:password|passwd|pwd)\\s*[:=]\\s*\\S+", "i"),
];
const savePatterns = (patterns: ReturnType<typeof pattern>[]) => {
  setPiiSettings({ customPatterns: patterns });
  resetPiiRuleConfig();
  getPiiRuleConfig(); // compiled before counting: the compile has bounded calls of its own
};

type Format = "chat" | "claude" | "responses";
const frame = (event: string | null, data: unknown) =>
  `${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`;

function framesOf(format: Format, parts: string[]): string[] {
  if (format === "chat") {
    const chunk = (delta: object, finish: string | null) => ({
      id: "c1",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta, finish_reason: finish }],
    });
    return [
      ...parts.map((content) => frame(null, chunk({ content }, null))),
      frame(null, chunk({}, "stop")),
      "data: [DONE]\n\n",
    ];
  }
  if (format === "claude") {
    return [
      frame("message_start", {
        type: "message_start",
        message: { id: "msg_1", role: "assistant", content: [], model: "m" },
      }),
      frame("content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      }),
      ...parts.map((text) =>
        frame("content_block_delta", {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text },
        })
      ),
      frame("content_block_stop", { type: "content_block_stop", index: 0 }),
      frame("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" } }),
      frame("message_stop", { type: "message_stop" }),
    ];
  }
  let seq = 0;
  const event = (type: string, rest: object) =>
    frame(type, { type, sequence_number: seq++, ...rest });
  return [
    event("response.created", { response: { id: "resp_1", status: "in_progress" } }),
    event("response.output_item.added", {
      output_index: 0,
      item: { id: "msg_1", type: "message", role: "assistant", content: [] },
    }),
    ...parts.map((delta) =>
      event("response.output_text.delta", {
        item_id: "msg_1",
        output_index: 0,
        content_index: 0,
        delta,
      })
    ),
    event("response.output_item.done", {
      output_index: 0,
      item: { id: "msg_1", type: "message", role: "assistant", content: [] },
    }),
    event("response.completed", { response: { id: "resp_1", status: "completed" } }),
  ];
}

/** The answer text the client gets, and how many deltas carried some of it. */
async function stream(format: Format, parts: string[]) {
  const encoder = new TextEncoder();
  const frames = framesOf(format, parts);
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const f of frames) controller.enqueue(encoder.encode(f));
      controller.close();
    },
  });
  const reader = source.pipeThrough(createPiiSseTransform()).getReader();
  const decoder = new TextDecoder();
  let raw = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    raw += decoder.decode(value, { stream: true });
  }
  raw += decoder.decode();
  const pieces: string[] = [];
  for (const line of raw.split("\n")) {
    if (!line.startsWith("data:")) continue;
    let data: any;
    try {
      data = JSON.parse(line.slice(5).trim());
    } catch {
      continue; // [DONE]
    }
    if (format === "chat") {
      for (const choice of data.choices ?? []) {
        if (typeof choice.delta?.content === "string") pieces.push(choice.delta.content);
      }
    } else if (format === "claude") {
      if (data.type === "content_block_delta" && data.delta?.type === "text_delta") {
        pieces.push(data.delta.text);
      }
    } else if (data.type === "response.output_text.delta") {
      pieces.push(data.delta);
    }
  }
  return { text: pieces.join(""), sent: pieces.filter(Boolean).length };
}

// 1000 deltas of about five characters: an id split over two deltas every 50, a mail split over
// three every 125, and the rest plain words.
const WORDS = ["The ", "quick ", "brown ", "fox ", "jumps ", "over ", "the ", "lazy ", "dog. "];
const LONG: string[] = [];
for (let i = 0; LONG.length < 1000; i++) {
  if (i % 50 === 25) LONG.push("id EMP-12", "3456 ");
  else if (i % 125 === 60) LONG.push("write to jo", "e@exam", "ple.com now ");
  else LONG.push(WORDS[i % WORDS.length]);
}
LONG.length = 1000;
const LONG_TEXT = LONG.join("");
const IDS = LONG_TEXT.split(ID).length - 1;

sanitizePII("warm up"); // the first call opens the database for the feature flags

// ── 3. No own pattern: every delta scanned and sent, no bounded call ─────────
{
  savePatterns([]);
  boundedCalls = 0;
  const got = await stream("chat", LONG);
  const whole = sanitizePII(LONG_TEXT).text;
  check(
    "no own pattern: the answer is masked as the whole text is, ids stay (no pattern)",
    got.text === whole && got.text.split(ID).length - 1 === IDS && !got.text.includes("joe@"),
    `${got.text.length} characters`
  );
  check(
    "no own pattern: every delta after the window is sent at once, no bounded call",
    got.sent > 900 && boundedCalls === 0,
    `${got.sent} deltas with text, ${boundedCalls} bounded calls`
  );
}

// ── 2. Own patterns: one bounded call per scan, a scan per step ──────────────
for (const [label, patterns] of [
  ["one own pattern", ONE],
  ["three own patterns", THREE],
] as const) {
  savePatterns([...patterns]);
  const rules = { enabledTypes: null, customRules: getPiiRuleConfig().customRules };
  const whole = sanitizePII(LONG_TEXT, false, { rules }).text;
  boundedCalls = 0;
  const got = await stream("chat", LONG);
  const scans = Math.ceil(LONG_TEXT.length / 64);
  check(
    `${label}: the 1000-delta answer is masked as the whole text is`,
    got.text === whole &&
      !got.text.includes(ID) &&
      got.text.split(CUSTOM).length - 1 === IDS &&
      !got.text.includes("joe@"),
    `${IDS} ids, ${got.text.split(CUSTOM).length - 1} masked`
  );
  check(
    `${label}: about one bounded call per 64 characters for all patterns, not one per delta`,
    boundedCalls <= scans + 5 && boundedCalls < 200,
    `${boundedCalls} bounded calls for ${LONG.length} deltas, ${LONG_TEXT.length} characters`
  );
  check(
    `${label}: no pattern was switched off`,
    getPiiRuleConfig().customRules.every((rule) => !rule.off)
  );
}

// ── 1. A match that spans deltas, at every split point, in every format ──────
savePatterns(THREE);
const filler = (n: number) => "lorem ipsum dolor sit amet, ".repeat(n);
for (const format of ["chat", "claude", "responses"] as const) {
  let missed = 0;
  let cases = 0;
  const target = `id ${ID} and mail jane@example.com, pwd=hunter22 ok `;
  for (let a = 1; a < target.length; a += 2) {
    for (const b of [a + 1, a + 5]) {
      if (b >= target.length) continue;
      cases++;
      const parts = [
        ...filler(12).match(/.{1,6}/gs)!,
        target.slice(0, a),
        target.slice(a, b),
        target.slice(b),
        ...filler(12).match(/.{1,6}/gs)!,
      ];
      const got = await stream(format, parts);
      const want =
        filler(12) + `id ${CUSTOM} and mail [EMAIL_REDACTED], ${CUSTOM} ok ` + filler(12);
      if (got.text !== want) missed++;
    }
  }
  check(
    `${format}: a match split over two or three deltas is masked, at every split point`,
    missed === 0,
    `${cases} splits, ${missed} not masked as the whole text`
  );
  const tail = await stream(format, [...filler(3).match(/.{1,5}/gs)!, "last one EMP-1", "23456"]);
  check(
    `${format}: an id in the last delta (held at the end) is masked`,
    tail.text === `${filler(3)}last one ${CUSTOM}`,
    JSON.stringify(tail.text.slice(-30))
  );
}

// ── 4. warn mode: the bytes go out unchanged, the detect-only scan takes the same steps ─────
{
  savePatterns(ONE);
  process.env.PII_RESPONSE_SANITIZATION_MODE = "warn";
  const said: string[] = [];
  console.warn = (...args: unknown[]) => void said.push(args.map(String).join(" "));
  boundedCalls = 0;
  const got = await stream("chat", LONG);
  const scans = Math.ceil(LONG_TEXT.length / 64);
  check(
    "warn mode: the answer goes out unchanged, delta by delta",
    got.text === LONG_TEXT && got.sent === LONG.length,
    `${got.sent} deltas with text`
  );
  check(
    "warn mode: about one bounded call per 64 characters, not one per delta",
    boundedCalls <= scans + 5 && boundedCalls < 200,
    `${boundedCalls} bounded calls for ${LONG.length} deltas`
  );
  check(
    "warn mode: an id split over two deltas is still detected",
    said.some((line) => line.includes("custom:emp")),
    `${said.length} warnings`
  );
  console.warn = () => {};
  process.env.PII_RESPONSE_SANITIZATION_MODE = "redact";
}

// ── 5. The common patterns of the save gate stay on in a request and in a stream ─────
// (the same list check-regex-inputs passes at save; on a slow or busy computer too)
{
  const COMMON = [
    pattern("emp", "\\bEMP-\\d{6}\\b"),
    pattern("passport", "[A-Z]{2}\\d{7}"),
    pattern("code", "(?:foo|bar)-\\d+"),
    pattern("jwt", "eyJ[\\w-]+\\.[\\w-]+\\.[\\w-]+"),
    pattern("corp", "[\\w.+-]+@corp\\.example"),
  ];
  const { PIIMaskerGuardrail } = await import("../../src/lib/guardrails/piiMasker.ts");
  savePatterns(COMMON);
  const named = ["EMP-123456", "AB1234567", "foo-42", "eyJhbGciOi.eyJzdWIiOi.c2lnbmF0dXJl"];
  const messages = Array.from({ length: 300 }, (_, i) => ({
    role: i % 2 ? "assistant" : "user",
    content: `turn ${i}: ${named[i % named.length]} and ann.lee+x@corp.example, more words here`,
  }));
  const result = await new PIIMaskerGuardrail({ enabled: true }).preCall(
    { model: "m", messages },
    {} as never
  );
  const out = JSON.stringify(result.modifiedPayload ?? null);
  check(
    "common patterns: a request of 300 messages is masked, no pattern switched off",
    named.every((value) => !out.includes(value)) &&
      !out.includes("ann.lee") &&
      getPiiRuleConfig().customRules.every((rule) => !rule.off),
    `${(out.match(/\[CUSTOM_REDACTED\]/g) ?? []).length} masked`
  );
  const got = await stream("chat", LONG);
  check(
    "common patterns: the 1000-delta answer is masked, no pattern switched off",
    !got.text.includes(ID) &&
      got.text.split(CUSTOM).length - 1 === IDS &&
      getPiiRuleConfig().customRules.every((rule) => !rule.off),
    `${got.text.split(CUSTOM).length - 1} of ${IDS} ids masked`
  );
}

write(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
