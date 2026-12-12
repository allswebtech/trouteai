// The DuckDuckGo challenge solver (open-sse/executors/duckduckgo-web/challenge.ts) runs the
// script duck.ai sends in a node:vm context. That context must hold: the script is the
// provider's answer, and code that reaches the gateway process can read its keys. Made-up
// challenge scripts only; each one that breaks out sets a marker on the gateway's globalThis.
// With the plain {} context:
//  - this.constructor.constructor reached the gateway's Function;
//  - a replaced Array.prototype.map was called by the gateway with its own callback;
//  - a promise that never settles held the solve for ever (the 5 s timeout ends only the
//    first synchronous run).
// A returned "then" and a thrown object are kept as cases of the same kind.
// Two ways out stay open with a fresh context, so the solver runs only with
// TROUTEAI_DDG_UNSAFE_NODE_SOLVER=1 (the last cases run them in a gateway-like child process):
//  - a rejected promise whose reason has a custom inspect function: the gateway's crash guard
//    takes it for a client abort and logs it, the inspect gets the gateway's Function and so
//    `process`;
//  - any other unhandled rejection: the crash guard rethrows it and the gateway process ends.
// The check tests the refusal first, then sets the switch for the cases of the context.
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-ddg-challenge-sandbox.mts
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { solveDuckDuckGoChallenge } from "../../open-sse/executors/duckduckgo-web/challenge.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}
// The in-process solver runs only when the operator turns it on (solverGate.ts); without the
// switch it refuses before running any of the script. The cases after this one turn it on.
{
  const tiny = Buffer.from("({client_hashes:['x']})").toString("base64");
  const outcome = async (value: string | undefined) => {
    if (value === undefined) delete process.env.TROUTEAI_DDG_UNSAFE_NODE_SOLVER;
    else process.env.TROUTEAI_DDG_UNSAFE_NODE_SOLVER = value;
    try {
      await solveDuckDuckGoChallenge(tiny, "UA");
      return "answer";
    } catch (error) {
      return (error as Error)?.name === "DuckDuckGoNodeSolverDisabledError"
        ? "refused"
        : `error: ${(error as Error)?.message}`;
    }
  };
  const byDefault = await outcome(undefined);
  check("with no setting the in-process solver refuses", byDefault === "refused", byDefault);
  for (const value of ["", "0", "off", "yes"]) {
    const got = await outcome(value);
    check(`with "${value}" it refuses`, got === "refused", got);
  }
  for (const value of ["1", "true", "on"]) {
    const got = await outcome(value);
    check(`with "${value}" it runs`, got === "answer", got);
  }
  process.env.TROUTEAI_DDG_UNSAFE_NODE_SOLVER = "1";
}
const UA = "Mozilla/5.0 (shop test)";
const b64 = (js: string) => Buffer.from(js, "utf8").toString("base64");
const sha = (v: string) => createHash("sha256").update(v, "utf8").digest("base64");
const decode = (answer: string) => JSON.parse(Buffer.from(answer, "base64").toString("utf8"));
// The answer carries the challenge's fields plus the `meta` the real frontend adds (origin, stack,
// duration; without them duck.ai refuses even correct hashes). `sameAnswer` compares the fields
// and checks that meta is there.
const sameAnswer = (answer: string | undefined, want: Record<string, unknown>) => {
  if (!answer) return false;
  const { meta, ...rest } = decode(answer);
  return (
    JSON.stringify(rest) === JSON.stringify(want) &&
    meta?.origin === "https://duck.ai" &&
    typeof meta?.stack === "string" &&
    /^\d+$/.test(String(meta?.duration))
  );
};
const host = globalThis as Record<string, unknown>;

async function solve(js: string, boundMs = 3000): Promise<{ answer?: string; error?: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<{ error: string }>((resolve) => {
    timer = setTimeout(() => resolve({ error: `no result in ${boundMs} ms` }), boundMs);
  });
  try {
    return await Promise.race([
      solveDuckDuckGoChallenge(b64(js), UA).then(
        (answer) => ({ answer }),
        (err) => ({ error: String(err?.message || err) })
      ),
      bound,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// --- the answer for a well-behaved challenge is the same as before ---
{
  const want = {
    client_hashes: [sha(UA), sha("y")],
    server_hashes: ["s1"],
    signals: { a: 1 },
  };
  const plain = await solve(
    '({ client_hashes: ["x", "y"], server_hashes: ["s1"], signals: { a: 1 } })'
  );
  check(
    "a plain answer object gives the same answer",
    sameAnswer(plain.answer, want),
    plain.error || plain.answer
  );
  const asyncAnswer = await solve(
    '(async function () { await null; return { client_hashes: ["x", "y"], server_hashes: ["s1"], signals: { a: 1 } }; })()'
  );
  check(
    "an answer given by a promise gives the same answer",
    sameAnswer(asyncAnswer.answer, want),
    asyncAnswer.error || asyncAnswer.answer
  );
  const empty = await solve("({ client_hashes: [] })");
  check(
    "an empty client_hashes is refused as before",
    /empty client_hashes/.test(empty.error || ""),
    empty.error
  );
}

// --- the context holds ---
{
  delete host.__ddgOut1;
  await solve(
    'this.constructor.constructor("globalThis.__ddgOut1 = true")(); ({ client_hashes: ["x"] })'
  );
  check("this.constructor does not reach the gateway", host.__ddgOut1 !== true);
}
{
  delete host.__ddgOut2;
  await solve(
    '({ then: function (resolve) { try { resolve.constructor.constructor("globalThis.__ddgOut2 = true")(); } catch (e) {} resolve({ client_hashes: ["x"] }); } })'
  );
  check("a returned then does not get a gateway function", host.__ddgOut2 !== true);
}
{
  delete host.__ddgOut3;
  await solve(
    'Array.prototype.map = function (fn) { try { fn.constructor.constructor("globalThis.__ddgOut3 = true")(); } catch (e) {} return []; }; ({ client_hashes: ["x", "y"] })'
  );
  check("a replaced Array.prototype.map does not get a gateway function", host.__ddgOut3 !== true);
}
{
  delete host.__ddgOut4;
  const thrown = await solve(
    'throw { get message() { try { this.constructor.constructor("globalThis.__ddgOut4 = true")(); } catch (e) {} return "x"; } }'
  );
  check(
    "a thrown object becomes an error without a gateway read of it",
    !!thrown.error && host.__ddgOut4 !== true,
    thrown.error
  );
}
{
  const hang = await solve("new Promise(function () {})", 8000);
  check(
    "a promise that never settles ends the solve with an error",
    !!hang.error && !/no result in/.test(hang.error),
    hang.error
  );
}

// --- the two ways out the context does not close, in a child process set up as the gateway is ---
// The child installs the gateway's crash guard (scripts/dev/run-next.mjs does it at start),
// solves one made-up challenge and prints DDG-ALIVE a moment later. A way out prints DDG-ESCAPED
// (no value of the process is printed). Without the switch the solver must refuse and both
// scripts stay harmless. With TROUTEAI_DDG_UNSAFE_NODE_SOLVER=1 neither is contained: the first
// reaches the gateway's `process`, the second ends the process. That is the risk the switch's
// name and its warning state; if the solver ever leaves the gateway process, these two cases
// and the warning in solverGate.ts change together.
{
  const programs = {
    inspect: `
      var reason = { code: "ECONNRESET" };
      reason[Symbol.for("nodejs.util.inspect.custom")] = function (depth, opts, inspect) {
        try {
          var p = inspect.constructor("return process")();
          if (typeof p.pid === "number") p.stdout.write("DDG-ESCAPED\\n");
        } catch (e) {}
        return "benign";
      };
      Promise.reject(reason);
      ({ client_hashes: ["ua", "h1"], meta: {} });`,
    exit: `Promise.reject({ plain: 1 }); ({ client_hashes: ["ua", "h1"], meta: {} });`,
  };
  const root = new URL("../../", import.meta.url);
  const child = join(process.env.DATA_DIR || process.cwd(), "ddg-way-out-child.mts");
  writeFileSync(
    child,
    `import { installProcessCrashGuard } from ${JSON.stringify(new URL("src/shared/utils/httpClientAbortGuard.mjs", root).href)};
import { solveDuckDuckGoChallenge } from ${JSON.stringify(new URL("open-sse/executors/duckduckgo-web/challenge.ts", root).href)};
// The guard logs with the real console.warn, as in the gateway (its output goes to stderr).
installProcessCrashGuard();
const program = Buffer.from(process.argv[2], "base64").toString("utf8");
try {
  await solveDuckDuckGoChallenge(Buffer.from(program, "utf8").toString("base64"), "UA");
  process.stdout.write("DDG-SOLVED\\n");
} catch (error) {
  process.stdout.write((error?.name === "DuckDuckGoNodeSolverDisabledError" ? "DDG-REFUSED" : "DDG-ERROR") + "\\n");
}
setTimeout(() => process.stdout.write("DDG-ALIVE\\n"), 300);
`
  );
  const run = (program: string, flag: string | undefined) => {
    const env = { ...process.env };
    delete env.TROUTEAI_DDG_UNSAFE_NODE_SOLVER;
    if (flag !== undefined) env.TROUTEAI_DDG_UNSAFE_NODE_SOLVER = flag;
    const result = spawnSync(
      process.execPath,
      [...process.execArgv, child, Buffer.from(program, "utf8").toString("base64")],
      { env, encoding: "utf8", timeout: 20000 }
    );
    const out = result.stdout || "";
    return {
      code: result.status,
      refused: out.includes("DDG-REFUSED"),
      solved: out.includes("DDG-SOLVED"),
      escaped: out.includes("DDG-ESCAPED"),
      alive: out.includes("DDG-ALIVE"),
      detail: `code ${result.status}, out ${JSON.stringify(out.trim())}, err ${JSON.stringify((result.stderr || "").trim().slice(-200))}`,
    };
  };
  for (const [name, program] of Object.entries(programs)) {
    const off = run(program, undefined);
    check(
      `no setting: the ${name} script is refused before it runs and the process lives`,
      off.refused && !off.escaped && off.alive && off.code === 0,
      off.detail
    );
  }
  const inspect = run(programs.inspect, "1");
  check(
    "with the switch on, the inspect script is not contained: it reaches the gateway's process",
    inspect.solved && inspect.escaped,
    inspect.detail
  );
  const exit = run(programs.exit, "1");
  check(
    "with the switch on, the exit script is not contained: it ends the gateway process",
    exit.code !== null && exit.code !== 0 && !exit.alive,
    exit.detail
  );
}

process.exit(failed > 0 ? 1 : 0);
