// Textual tool-call detection strips only genuine zero-width separators (ZWSP U+200B,
// BOM U+FEFF) before scanning, and keeps ZWNJ (U+200C) and ZWJ (U+200D) as real content.
// So a ZWSP-split marker is still caught, while ZWNJ/ZWJ sitting inside text is treated as
// content, not as a marker separator — Persian/Kurdish/Arabic/emoji text is not mangled.
// Fake data only; no network.
//   sh tests/checks/run.sh check-stream-zero-width.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { __test } = await import("../../open-sse/utils/stream.ts");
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
check("plain malformed marker detected", containsMalformedTextualToolCall("[Tool call: do_thing") === true);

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

process.stdout.write(failed === 0 ? "PASS  all\n" : `FAIL  ${failed} case(s)\n`);
process.exit(failed === 0 ? 0 : 1);
