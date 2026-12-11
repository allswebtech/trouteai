// Which DuckDuckGo anti-abuse challenge solver this process may use.
//
// The challenge program arrives from the upstream (duck.ai, base64 in the x-vqd-hash-1
// header). node:vm is not a security boundary. The context of challenge.ts holds no gateway
// object, but a promise rejection the program leaves unhandled still reaches the gateway
// process's own handlers, which inspect its reason: a custom inspect function on it gets the
// gateway's Function and so `process` (env, modules, the database), and any other reason ends
// the process. Callbacks the program registers also run later, outside the timeout. So the
// in-process solver is off unless the operator opts in, and the default path is the browser
// pool, where the challenge runs inside a Chromium page instead of the gateway process.

type EnvLike = Record<string, string | undefined>;

export const DDG_UNSAFE_NODE_SOLVER_ENV = "TROUTEAI_DDG_UNSAFE_NODE_SOLVER";

export const DDG_SOLVER_UNAVAILABLE_MESSAGE =
  "DuckDuckGo AI Chat needs the browser pool on this server: set TROUTEAI_BROWSER_POOL=on. " +
  "The in-process challenge solver is off because it runs duck.ai's challenge script inside " +
  `the gateway process (${DDG_UNSAFE_NODE_SOLVER_ENV}=1 turns it on at your own risk).`;

function isOn(raw: string | undefined): boolean {
  return raw === "1" || raw === "true" || raw === "on";
}

/** The browser-backed path (TROUTEAI_BROWSER_POOL=on or WEB_COOKIE_USE_BROWSER=1). */
export function isDuckDuckGoBrowserBackedEnabled(env: EnvLike = process.env): boolean {
  return isOn(env.WEB_COOKIE_USE_BROWSER) || isOn(env.TROUTEAI_BROWSER_POOL);
}

/** The in-process node:vm solver, only with an explicit opt-in. */
export function isDuckDuckGoNodeSolverEnabled(env: EnvLike = process.env): boolean {
  return isOn(env[DDG_UNSAFE_NODE_SOLVER_ENV]);
}

/** True when this process has some way to answer the challenge. */
export function canSolveDuckDuckGoChallenge(env: EnvLike = process.env): boolean {
  return isDuckDuckGoBrowserBackedEnabled(env) || isDuckDuckGoNodeSolverEnabled(env);
}

export class DuckDuckGoNodeSolverDisabledError extends Error {
  constructor() {
    super(
      `The in-process DuckDuckGo challenge solver is off (${DDG_UNSAFE_NODE_SOLVER_ENV} is not set)`
    );
    this.name = "DuckDuckGoNodeSolverDisabledError";
  }
}

let unsafeSolverWarned = false;

/** One warning per process when the operator turned the in-process solver on. */
export function warnUnsafeNodeSolverOnce(): void {
  if (unsafeSolverWarned) return;
  unsafeSolverWarned = true;
  console.warn(
    `[duckduckgo-web] ${DDG_UNSAFE_NODE_SOLVER_ENV} is on: duck.ai's challenge script runs ` +
      "inside the gateway process with node:vm, which does not isolate it. Prefer TROUTEAI_BROWSER_POOL=on."
  );
}
