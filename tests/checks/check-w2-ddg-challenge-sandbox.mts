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
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-ddg-challenge-sandbox.mts
import { createHash } from "node:crypto";

import { solveDuckDuckGoChallenge } from "../../open-sse/executors/duckduckgo-web/challenge.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}
const UA = "Mozilla/5.0 (shop test)";
const b64 = (js: string) => Buffer.from(js, "utf8").toString("base64");
const sha = (v: string) => createHash("sha256").update(v, "utf8").digest("base64");
const decode = (answer: string) => JSON.parse(Buffer.from(answer, "base64").toString("utf8"));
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
    !!plain.answer && JSON.stringify(decode(plain.answer)) === JSON.stringify(want),
    plain.error || plain.answer
  );
  const asyncAnswer = await solve(
    '(async function () { await null; return { client_hashes: ["x", "y"], server_hashes: ["s1"], signals: { a: 1 } }; })()'
  );
  check(
    "an answer given by a promise gives the same answer",
    !!asyncAnswer.answer && JSON.stringify(decode(asyncAnswer.answer)) === JSON.stringify(want),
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

process.exit(failed > 0 ? 1 : 0);
