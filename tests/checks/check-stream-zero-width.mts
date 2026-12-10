// stripObfuscationZeroWidth removes ZWSP (U+200B) and BOM (U+FEFF) everywhere, and ZWNJ/ZWJ
// (U+200C/U+200D) only between ASCII word characters, where the request-side obfuscation of
// agent words puts them. So an echoed obfuscated tool name still matches, while a Persian
// half-space, Arabic/Indic shaping and emoji ZWJ sequences keep their joiners. Textual
// tool-call detection in the stream uses the same helper.
// Fake data only; no network.
//   sh tests/checks/run.sh check-stream-zero-width.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { __test } = await import("../../open-sse/utils/stream.ts");
const { stripObfuscationZeroWidth } = await import("../../open-sse/utils/zeroWidth.ts");
const { containsMalformedTextualToolCall } = __test;

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
const ZWSP = "​";
const ZWNJ = "‌";
const ZWJ = "‍";

// A plain malformed marker (header present, no parseable body) is still detected.
check(
  "plain malformed marker detected",
  containsMalformedTextualToolCall("[Tool call: do_thing") === true
);

// ZWSP is still stripped, so a ZWSP-split marker is still detected.
check(
  "ZWSP-split marker still detected",
  containsMalformedTextualToolCall(`[Tool${ZWSP} call: do_thing`) === true
);

// ZWNJ / ZWJ are kept, so a ZWNJ-broken marker is NOT a marker — it is content.
check(
  "ZWNJ inside marker is content, not a marker",
  containsMalformedTextualToolCall(`[Tool${ZWNJ} call: do_thing`) === false
);
check(
  "ZWJ inside marker is content, not a marker",
  containsMalformedTextualToolCall(`[Tool${ZWJ} call: do_thing`) === false
);

// Legitimate Persian half-space text (ZWNJ) with no marker is never flagged.
check(
  "benign Persian ZWNJ text not flagged",
  containsMalformedTextualToolCall(`ارائه${ZWNJ}دهنده خدمات`) === false
);

// Non-string input is safe.
check("non-string returns false", containsMalformedTextualToolCall(42 as unknown) === false);

// A joiner between two ASCII letters is the obfuscation marker, so a marker split that way is
// still a marker (the old ZWSP/BOM-only strip missed it).
check(
  "ZWJ between ASCII letters inside the marker is stripped, marker detected",
  containsMalformedTextualToolCall(`[T${ZWJ}ool call: do_thing`) === true
);

// An echoed obfuscated tool name (the request side put a ZWJ after its first letter) still
// counts as one of the request's tools, so a valid call is not flagged malformed.
{
  const allowed = new Set(["cursor_x"]);
  const call = `[Tool call: c${ZWJ}ursor_x]\nArguments: {"a":1}`;
  check(
    "obfuscated ASCII tool name still matches the allowed tools",
    containsMalformedTextualToolCall(call, allowed) === false
  );
  check(
    "a tool name that is not allowed is still flagged",
    containsMalformedTextualToolCall(`[Tool call: other_tool]\nArguments: {"a":1}`, allowed) ===
      true
  );
}

// The helper itself.
{
  const strip = stripObfuscationZeroWidth;
  const family = `👨${ZWJ}👩${ZWJ}👧`;
  check(
    "obfuscated word cleaned",
    strip(`c${ZWJ}ursor and o${ZWJ}pencode`) === "cursor and opencode"
  );
  check("ZWSP and BOM removed everywhere", strip(`a${ZWSP}b\uFEFFc ${ZWSP}کتاب`) === "abc کتاب");
  check("emoji ZWJ sequence kept", strip(family) === family);
  check("Persian half-space kept", strip(`می${ZWNJ}روم`) === `می${ZWNJ}روم`);
  check("Devanagari ZWJ kept", strip(`क्${ZWJ}ष`) === `क्${ZWJ}ष`);
  check("split across deltas: trailing joiner after a word char", strip(`c${ZWJ}`) === "c");
  check("split across deltas: leading joiner before a word char", strip(`${ZWJ}ursor`) === "ursor");
  check("a delta that is only a joiner passes through", strip(ZWJ) === ZWJ);
  check("joiner between letter and space kept", strip(`a${ZWJ} b`) === `a${ZWJ} b`);
  check("empty and plain text unchanged", strip("") === "" && strip("plain") === "plain");
  // Linear on long hostile input: no backtracking blow-up.
  const hostile = `a${ZWJ}`.repeat(50_000) + "b";
  const t0 = performance.now();
  const out = strip(hostile);
  const ms = performance.now() - t0;
  check(
    "long joiner-heavy input is linear",
    out === "a".repeat(50_000) + "b" && ms < 200,
    `${ms.toFixed(1)} ms`
  );
}

// Antigravity's collected answer and the Gemini textual tool call use the same rule: an emoji
// sequence or a Persian half-space in a tool argument stays, an obfuscated word is cleaned.
{
  const { stripZeroWidth, parseAntigravityTextualToolCall } =
    await import("../../open-sse/executors/antigravity/sseCollect.ts");
  const { geminiToOpenAIResponse } =
    await import("../../open-sse/translator/response/gemini-to-openai.ts");
  const family = `👨${ZWJ}👩${ZWJ}👧`;
  const persian = `می${ZWNJ}روم`;
  const args = stripZeroWidth({ note: family, words: [persian, `c${ZWJ}ursor`] }) as any;
  check(
    "Antigravity tool arguments: emoji and half-space kept, obfuscation removed",
    args.note === family && args.words[0] === persian && args.words[1] === "cursor",
    JSON.stringify(args)
  );
  const parsed = parseAntigravityTextualToolCall(
    `[Tool call: save]\nArguments: ${JSON.stringify({ note: family })}`
  ) as any;
  check(
    "Antigravity textual tool call: an emoji sequence in its arguments is kept",
    parsed?.name === "save" && parsed?.args?.note === family,
    JSON.stringify(parsed)
  );
  const state: any = { functionIndex: 0, toolCalls: new Map(), messageId: "m", model: "gemini" };
  const chunk = {
    candidates: [
      {
        content: {
          role: "model",
          // Text before the call: the call is read again from the cleaned text.
          parts: [
            { text: `Saving it.[Tool call: save]\nArguments: ${JSON.stringify({ note: family })}` },
          ],
        },
        finishReason: "STOP",
      },
    ],
  };
  const out = JSON.stringify(geminiToOpenAIResponse(chunk, state) ?? null);
  check(
    "Gemini textual tool call: an emoji sequence in its arguments is kept",
    out.includes("save") &&
      out.includes(JSON.stringify(JSON.stringify({ note: family })).slice(1, -1)),
    out.slice(0, 300)
  );
}

process.stdout.write(failed === 0 ? "PASS  all\n" : `FAIL  ${failed} case(s)\n`);
process.exit(failed === 0 ? 0 : 1);
