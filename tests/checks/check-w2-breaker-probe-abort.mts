// A HALF_OPEN breaker hands out its probe slots in execute(). When the probe ends with an error
// the isFailure option says to ignore (a client abort, a closed local stream), neither a success
// nor a failure is counted. Before, the slot stayed taken: the breaker kept HALF_OPEN with no
// probe left, canExecute() stayed false and every request was refused as "circuit open" until a
// restart or a manual reset. The slot now goes back, so the next request is the probe.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-breaker-probe-abort.mts
import {
  CircuitBreaker,
  CircuitBreakerOpenError,
  STATE,
  isLocalStreamLifecycleError,
} from "../../src/shared/utils/circuitBreaker.ts";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const abortError = () =>
  Object.assign(new Error("The operation was aborted"), { name: "AbortError" });

// The same isFailure rule the chat handlers give the provider breaker.
const make = (name: string, halfOpenRequests = 1) =>
  new CircuitBreaker(name, {
    failureThreshold: 1,
    resetTimeout: 40,
    halfOpenRequests,
    isFailure: (e) => !isLocalStreamLifecycleError(e),
  });
const openThenWait = async (breaker: CircuitBreaker) => {
  await breaker.execute(async () => Promise.reject(new Error("upstream 502"))).catch(() => {});
  await wait(80);
};
const outcome = (breaker: CircuitBreaker) =>
  `state ${breaker.getStatus().state}, canExecute ${breaker.canExecute()}, slots ${breaker.halfOpenAllowed}`;

{
  const breaker = make("w2-probe-abort-alpha");
  await openThenWait(breaker);
  check("the breaker is HALF_OPEN with a probe free", breaker.canExecute(), outcome(breaker));
  await breaker.execute(async () => Promise.reject(abortError())).catch(() => {});
  await wait(80);
  check(
    "after a probe ends in a client abort, the next request may probe",
    breaker.canExecute(),
    outcome(breaker)
  );
  const next = await breaker.execute(async () => "ok").catch((e) => e);
  check(
    "that next probe runs and its success closes the breaker",
    next === "ok" && breaker.getStatus().state === STATE.CLOSED,
    `${next instanceof CircuitBreakerOpenError ? "refused as open" : String(next)}; ${outcome(breaker)}`
  );
}

{
  const breaker = make("w2-probe-abort-shop");
  await openThenWait(breaker);
  await breaker.execute(async () => Promise.reject(new Error("upstream 503"))).catch(() => {});
  check(
    "a probe that really fails still opens the breaker again",
    breaker.getStatus().state === STATE.OPEN,
    outcome(breaker)
  );
}

{
  const breaker = make("w2-probe-abort-example");
  await openThenWait(breaker);
  let release = () => {};
  const running = breaker.execute(
    () => new Promise<string>((resolve) => (release = () => resolve("ok")))
  );
  const second = await breaker.execute(async () => "second").catch((e) => e);
  check(
    "while one probe runs, a second request is still refused",
    second instanceof CircuitBreakerOpenError,
    String(second)
  );
  release();
  await running;
  check("the running probe closes the breaker", breaker.getStatus().state === STATE.CLOSED);
}

{
  const breaker = make("w2-probe-abort-two", 2);
  await openThenWait(breaker);
  await breaker.execute(async () => Promise.reject(abortError())).catch(() => {});
  check(
    "a slot given back never makes more probes than halfOpenRequests",
    breaker.halfOpenAllowed === 2,
    outcome(breaker)
  );
}

console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
