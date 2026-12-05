// The shared sleep() never hands setTimeout a value outside its range: above 2^31-1 ms a timer
// fires at once, so a poll loop fed a huge interval from a request became a tight loop.
// Run from the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-g7-sleep.mts
process.on("warning", () => {});

const { sleep } = await import("../../open-sse/utils/sleep.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const within = <T,>(ms: number, p: Promise<T>) =>
  Promise.race([p, new Promise<"open">((r) => setTimeout(() => r("open"), ms).unref())]);

const huge = await within(
  300,
  sleep(1e12).then(() => "resolved")
);
check("sleep(1e12) does not resolve at once", huge === "open", String(huge));
const zero = await within(
  300,
  sleep(0).then(() => "resolved")
);
check("sleep(0) resolves", zero === "resolved", String(zero));
const negative = await within(
  300,
  sleep(-5).then(() => "resolved")
);
check("sleep(-5) resolves", negative === "resolved", String(negative));
const nan = await within(
  300,
  sleep(Number.NaN).then(() => "resolved")
);
check("sleep(NaN) resolves", nan === "resolved", String(nan));
const inf = await within(
  300,
  sleep(Number.POSITIVE_INFINITY).then(() => "resolved")
);
check("sleep(Infinity) does not resolve at once", inf === "open", String(inf));
const start = Date.now();
await sleep(120);
const waited = Date.now() - start;
check("sleep(120) waits about 120 ms", waited >= 100 && waited < 1000, `${waited} ms`);

console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
