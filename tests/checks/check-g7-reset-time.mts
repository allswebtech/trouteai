// The reset times of rate-limit headers (open-sse/services/rateLimitManager/headers.ts).
// OpenAI-format upstreams send x-ratelimit-reset-requests as a duration with fractional
// seconds ("2m59.56s", "1h2m3.5s"); the request limiter refills its reservoir after that time
// when few requests are left (updateFromHeaders). Run from the repository root:
//   sh tests/checks/run.sh check-g7-reset-time.mts
import { parseResetTime } from "../../open-sse/services/rateLimitManager/headers.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

const cases: Array<[string, number]> = [
  ["2m59.56s", 179_560],
  ["1h2m3.5s", 3_723_500],
  ["0.5s", 500],
  ["7.66s", 7_660],
  ["6m0s", 360_000],
  ["1m30s", 90_000],
  ["500ms", 500],
  ["1h", 3_600_000],
  ["60", 60_000],
];
for (const [value, expected] of cases) {
  const got = parseResetTime(value);
  check(`"${value}" is ${expected} ms`, got === expected, `got ${got}`);
}

check("an empty value is null", parseResetTime("") === null);
check("a word is null", parseResetTime("soon") === null);

process.exit(failed > 0 ? 1 : 0);
