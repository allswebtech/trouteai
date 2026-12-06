// A key's session limit counts the key's ACTIVE sessions. A session that has expired must leave
// the key's count however it ended: through the minute sweep, or through a read that found it
// expired first (getSessionInfo, used by combo routing and the quota monitor). Otherwise the
// count never falls again and the key is refused new sessions until a restart.
let failed = false;
function check(name: string, ok: boolean, detail = "") {
  if (ok) console.log(`PASS ${name}`);
  else {
    failed = true;
    console.log(`FAIL ${name}${detail ? `: ${detail}` : ""}`);
  }
}

// The module starts its sweep with setInterval at load: keep the callback to run it by hand.
const intervals: Array<(...args: unknown[]) => unknown> = [];
const realSetInterval = globalThis.setInterval;
globalThis.setInterval = ((fn: (...args: unknown[]) => unknown, ms?: number, ...rest: unknown[]) => {
  intervals.push(fn);
  return realSetInterval(fn, ms, ...rest);
}) as typeof setInterval;
const realNow = Date.now;
let offsetMs = 0;
Date.now = () => realNow() + offsetMs;

const sm = await import("../../open-sse/services/sessionManager.ts");
globalThis.setInterval = realSetInterval;
const sweep = intervals.find((fn) => fn.name === "session-sweep");
check("the session sweep was found", typeof sweep === "function");
const runSweep = () => sweep?.();
const MIN = 60_000;

// Expired through the sweep: the key's count falls (as before).
sm.touchSession("sess-a");
sm.registerKeySession("key-a", "sess-a");
offsetMs += 16 * MIN;
runSweep();
check("sweep: expired session leaves the key count", sm.getActiveSessionCountForKey("key-a") === 0, String(sm.getActiveSessionCountForKey("key-a")));

// Expired and read first (getSessionInfo), then the sweep runs.
sm.touchSession("sess-b");
sm.registerKeySession("key-b", "sess-b");
offsetMs += 16 * MIN;
check("read: expired session reads as gone", sm.getSessionInfo("sess-b") === null);
runSweep();
const countB = sm.getActiveSessionCountForKey("key-b");
check("read: expired session leaves the key count", countB === 0, String(countB));
const limitB = sm.checkSessionLimit("key-b", 1);
check("read: a key with limit 1 may start a new session", limitB === null, limitB?.message ?? "");

// Same through getSessionConnection (combo routing).
sm.touchSession("sess-c", "conn-1");
sm.registerKeySession("key-c", "sess-c");
offsetMs += 16 * MIN;
check("connection read: expired session has no connection", sm.getSessionConnection("sess-c") === null);
check("connection read: expired session leaves the key count", sm.getActiveSessionCountForKey("key-c") === 0, String(sm.getActiveSessionCountForKey("key-c")));

// A session still active stays counted, and a key keeps its other sessions.
sm.touchSession("sess-d1");
sm.registerKeySession("key-d", "sess-d1");
offsetMs += 10 * MIN;
sm.touchSession("sess-d2");
sm.registerKeySession("key-d", "sess-d2");
offsetMs += 6 * MIN; // d1 is 16 min old, d2 6 min
check("mixed: active session still reads", sm.getSessionInfo("sess-d2") !== null);
check("mixed: expired session reads as gone", sm.getSessionInfo("sess-d1") === null);
runSweep();
check("mixed: key keeps exactly its active session", sm.getActiveSessionCountForKey("key-d") === 1, String(sm.getActiveSessionCountForKey("key-d")));
check("mixed: key at limit 1 is still refused a second session", sm.checkSessionLimit("key-d", 1) !== null);
check("mixed: the active session is still registered", sm.isSessionRegisteredForKey("key-d", "sess-d2"));

Date.now = realNow;
process.exit(failed ? 1 : 0);
