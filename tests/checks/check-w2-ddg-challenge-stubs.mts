// The DuckDuckGo challenge solver (open-sse/executors/duckduckgo-web/challenge.ts) first runs a
// script of browser stand-ins (document, window, navigator) and then duck.ai's challenge. The
// stand-in script held "export function" lines, which a script cannot hold, so every solve
// failed with "Unexpected token 'export'" and the chat went on with the challenge unsolved.
// The solver runs only with TROUTEAI_DDG_UNSAFE_NODE_SOLVER=1; the check sets it after testing the
// refusal. Made-up challenge scripts only. Run from the repository root:
//   sh tests/checks/run.sh check-w2-ddg-challenge-stubs.mts
import { createHash } from "node:crypto";

import { solveDuckDuckGoChallenge } from "../../open-sse/executors/duckduckgo-web/challenge.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}
// The in-process solver runs only when the operator turns it on (solverGate.ts); without the
// switch it refuses before running any of the script. The cases below turn it on.
{
  delete process.env.TROUTEAI_DDG_UNSAFE_NODE_SOLVER;
  let refused = false;
  try {
    await solveDuckDuckGoChallenge(Buffer.from("({client_hashes:['x']})").toString("base64"), "UA");
  } catch (error) {
    refused = (error as Error)?.name === "DuckDuckGoNodeSolverDisabledError";
  }
  check("without the switch the in-process solver refuses", refused);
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

async function solve(js: string): Promise<{ answer?: string; error?: string }> {
  try {
    return { answer: await solveDuckDuckGoChallenge(b64(js), UA) };
  } catch (err) {
    return { error: String((err as Error)?.message || err) };
  }
}

const want = { client_hashes: [sha(UA), sha("y")], server_hashes: ["s1"], signals: { a: 1 } };
{
  const r = await solve(
    '({ client_hashes: ["x", "y"], server_hashes: ["s1"], signals: { a: 1 } })'
  );
  check("a plain answer object is solved", sameAnswer(r.answer, want), r.error || r.answer);
}
{
  const r = await solve(
    '(async function () { await null; return { client_hashes: ["x", "y"], server_hashes: ["s1"], signals: { a: 1 } }; })()'
  );
  check("an answer given by a promise is solved", sameAnswer(r.answer, want), r.error || r.answer);
}
{
  const r = await solve(
    '({ client_hashes: [navigator.userAgent, document.createElement("div").tagName, String(window.innerWidth), document.querySelector("#jsa").id] })'
  );
  const hashes = r.answer ? decode(r.answer).client_hashes : null;
  check(
    "the browser stand-ins answer as a browser would",
    JSON.stringify(hashes) === JSON.stringify([sha(UA), sha("DIV"), sha("1280"), sha("jsa")]),
    r.error || JSON.stringify(hashes)
  );
}
{
  const r = await solve("({ client_hashes: [] })");
  check("an empty client_hashes is refused", /empty client_hashes/.test(r.error || ""), r.error);
}

process.exit(failed > 0 ? 1 : 0);
