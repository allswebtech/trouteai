// The session pool of the keyless web providers (open-sse/services/sessionPool/sessionPool.ts).
// A 5xx answer marks a session dead (reportDead). Nothing in the app prunes the pool on a timer
// (startAutoPrune has no caller), and the file says dead sessions are replaced on the next
// acquire. So once every slot up to maxSessions holds a dead session, acquire() must still
// hand out a fresh session; otherwise Pollinations and DuckDuckGo wait 10 s in
// acquireBlocking before every keyless request. No network. Run from the repository root:
//   sh tests/checks/run.sh check-w2-session-pool.mts
import { SessionPool } from "../../open-sse/services/sessionPool/sessionPool.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

const config = { minSessions: 2, maxSessions: 3, cooldownBase: 1000, cooldownMax: 30_000 };

// 1. A full pool of dead sessions still serves.
{
  const pool = new SessionPool("example-web", config);
  await pool.warmUp(config.minSessions); // as BaseExecutor.getPool() does
  for (let i = 0; i < config.maxSessions; i++) {
    const s = pool.acquire();
    if (s) {
      pool.reportDead(s);
      s.release();
    }
  }
  check("three dead sessions fill the pool", pool.deadCount === 3, `dead ${pool.deadCount}`);
  const next = pool.acquire();
  check("acquire after every session died gives a live session", next?.status === "active");
  check(
    "the pool stays within maxSessions",
    pool.totalCount <= config.maxSessions,
    `total ${pool.totalCount}`
  );
  next?.release();

  const started = Date.now();
  let waited = "no error";
  try {
    const s = await pool.acquireBlocking(1500);
    s.release();
  } catch (err) {
    waited = (err as Error).message;
  }
  check(
    "acquireBlocking does not wait for its timeout",
    Date.now() - started < 500 && waited === "no error",
    `${Date.now() - started} ms, ${waited}`
  );
}

// 2. What worked before stays the same.
{
  const pool = new SessionPool("example-web", config);
  await pool.warmUp(config.minSessions); // as BaseExecutor.getPool() does
  const a = pool.acquire();
  const b = pool.acquire();
  check("two acquires give two sessions", !!a && !!b && a !== b);
  if (a) pool.reportSuccess(a);
  if (b) pool.reportCooldown(b);
  a?.release();
  b?.release();
  const c = pool.acquire();
  check("a session in cooldown is skipped", !!c && c !== b, c?.id);
  c?.release();
  check("cooldown and live sessions are kept", pool.cooldownCount === 1 && pool.deadCount === 0);
  const stats = pool.getStats();
  check(
    "the request counts are kept",
    stats.requests.total === 3 && stats.requests.success === 1 && stats.requests.rate429 === 1,
    JSON.stringify(stats.requests)
  );
}

// 3. A pool of sessions all in cooldown at maxSessions still refuses (callers wait or go direct).
{
  const pool = new SessionPool("example-web", config);
  await pool.warmUp(config.minSessions); // as BaseExecutor.getPool() does
  for (let i = 0; i < config.maxSessions; i++) {
    const s = pool.acquire();
    if (s) pool.reportCooldown(s);
  }
  check("a pool of cooled sessions at maxSessions gives none", pool.acquire() === null);
  check("no session beyond maxSessions is made", pool.totalCount === 3, `total ${pool.totalCount}`);
}

process.exit(failed > 0 ? 1 : 0);
