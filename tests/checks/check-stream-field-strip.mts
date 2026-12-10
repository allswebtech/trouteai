// A strict OpenAI-compatible upstream that rejects the top-level `reasoning_effort` with a
// 400 is now retried once without it (default effort) instead of surfacing the 400.
// reasoning_effort is in the always-on strip list, so the reactive retry fires on the
// substring phrasings too, not only the "Unsupported parameter" regex. Fake text only.
//   sh tests/checks/run.sh check-stream-field-strip.mts
for (const level of ["log", "info", "debug", "warn", "error"] as const) console[level] = () => {};
const { findOffendingField, detectUnsupportedParam, KNOWN_OFFENDING_FIELDS } =
  await import("../../open-sse/config/providerFieldStrips.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

check("reasoning_effort in offending list", KNOWN_OFFENDING_FIELDS.includes("reasoning_effort"));
check(
  "substring 400 → reasoning_effort stripped",
  findOffendingField("reasoning_effort: Extra inputs are not permitted") === "reasoning_effort"
);
check(
  "regex 400 also matches",
  detectUnsupportedParam("Unsupported parameter: reasoning_effort") === "reasoning_effort"
);
check(
  "unrelated 400 does not strip reasoning_effort",
  findOffendingField("rate limit exceeded") === null
);
check(
  "pre-existing fields still recognized",
  findOffendingField("verbosity not permitted") === "verbosity" &&
    findOffendingField("reasoning_budget too large") === "reasoning_budget"
);
check(
  "a Claude-shaped gateway's 400 on Claude Code's diagnostics object strips it",
  findOffendingField(
    '{"type":"error","error":{"type":"invalid_request_error","message":"diagnostics: Extra inputs are not permitted"}}'
  ) === "diagnostics"
);

process.stdout.write(failed === 0 ? "PASS  all\n" : `FAIL  ${failed} case(s)\n`);
process.exit(failed === 0 ? 0 : 1);
