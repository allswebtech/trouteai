// The DuckDuckGo challenge solver (open-sse/executors/duckduckgo-web/challenge.ts) first runs a
// script of browser stand-ins (document, window, navigator) and then duck.ai's challenge. The
// stand-in script held "export function" lines, which a script cannot hold, so every solve
// failed with "Unexpected token 'export'" and the chat went on with the challenge unsolved.
// Made-up challenge scripts only. Run from the repository root:
//   sh tests/checks/run.sh check-w2-ddg-challenge-stubs.mts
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
  check(
    "a plain answer object is solved",
    !!r.answer && JSON.stringify(decode(r.answer)) === JSON.stringify(want),
    r.error || r.answer
  );
}
{
  const r = await solve(
    '(async function () { await null; return { client_hashes: ["x", "y"], server_hashes: ["s1"], signals: { a: 1 } }; })()'
  );
  check(
    "an answer given by a promise is solved",
    !!r.answer && JSON.stringify(decode(r.answer)) === JSON.stringify(want),
    r.error || r.answer
  );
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
