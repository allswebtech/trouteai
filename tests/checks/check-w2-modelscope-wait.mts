// A ModelScope 429 is retried in place after a wait. The provider's Retry-After sets that
// wait, so it must stay bounded: an hour-long value must not hold the client's request for an
// hour, and a value past the timer limit must not turn into an instant retry.
import { getModelScopeRetryDelayMs } from "../../open-sse/services/modelscopePolicy.ts";

let failed = false;
function check(name: string, ok: boolean, detail = "") {
  if (ok) console.log(`PASS ${name}`);
  else {
    failed = true;
    console.log(`FAIL ${name}${detail ? `: ${detail}` : ""}`);
  }
}

const TIMER_LIMIT_MS = 2 ** 31 - 1;
const CAP_MS = 60_000;

for (const value of ["3600", "86400", "9999999"]) {
  const delay = getModelScopeRetryDelayMs({ "retry-after": value }, 0);
  check(`Retry-After ${value} s waits at most ${CAP_MS} ms`, delay <= CAP_MS, `${delay} ms`);
  check(`Retry-After ${value} s stays inside the timer limit`, delay <= TIMER_LIMIT_MS, `${delay} ms`);
}

// Short waits stay exactly as before.
check("Retry-After 2 s waits 2000 ms", getModelScopeRetryDelayMs({ "retry-after": "2" }, 0) === 2000);
check("Retry-After 0.5 s waits 500 ms", getModelScopeRetryDelayMs({ "retry-after": "0.5" }, 1) === 500);
check("Retry-After 60 s waits 60000 ms", getModelScopeRetryDelayMs({ "retry-after": "60" }, 0) === 60_000);
check("no Retry-After, first retry 3000 ms", getModelScopeRetryDelayMs({}, 0) === 3000);
check("no Retry-After, second retry 6000 ms", getModelScopeRetryDelayMs({}, 1) === 6000);
check("date Retry-After falls back to 3000 ms", getModelScopeRetryDelayMs({ "retry-after": "Wed, 21 Oct 2026 07:28:00 GMT" }, 0) === 3000);
check("negative Retry-After falls back", getModelScopeRetryDelayMs({ "retry-after": "-5" }, 0) === 3000);

process.exit(failed ? 1 : 0);
