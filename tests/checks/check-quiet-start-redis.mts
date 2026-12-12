// A server without Redis starts quietly: in-memory rate limiting is the normal mode of a
// single-process install, so loading the rate limiter in production without REDIS_URL prints
// nothing (each bundled layer loads it, so a note there was printed three times per start), and
// the in-memory limiter still answers. From the repository root:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-quiet-start-redis.mts
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

const env = process.env as Record<string, string | undefined>;
env.NODE_ENV = "production";
delete env.REDIS_URL;

const printed: string[] = [];
const original = { log: console.log, info: console.info, warn: console.warn, error: console.error };
for (const level of ["log", "info", "warn", "error"] as const) {
  console[level] = (...args: unknown[]) => {
    printed.push(args.map(String).join(" "));
  };
}
const limiter = await import("../../src/shared/utils/rateLimiter.ts");
Object.assign(console, original);

check(
  "loading the rate limiter in production without REDIS_URL prints nothing",
  printed.length === 0,
  printed.join(" | ")
);
check("Redis counts as not configured", limiter.isRedisConfigured() === false);
let threw = false;
try {
  void limiter.getRedisClient();
} catch {
  threw = true;
}
check("asking for a Redis client still fails at once", threw);

// The in-memory limiter, the mode such a server runs in, still enforces a rule.
const rules = [{ limit: 2, window: 86400 }];
const key = `quiet-start-${process.pid}`;
const answers: boolean[] = [];
for (let i = 0; i < 3; i++) answers.push((await limiter.checkRateLimit(key, rules)).allowed);
check(
  "the in-memory limiter allows up to the limit and refuses the next",
  answers.join() === "true,true,false",
  answers.join()
);

console.log(failed === 0 ? "ALL PASS" : `${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
