// The Gemini chat URL of the default executor (open-sse/executors/default.ts buildUrl). The
// model name is put into the URL path, and the URL parser reads "%2e%2e" as "..", so a client
// that sent the model "gemini/%2e%2e/%2e%2e/v1beta/cachedContents?" made the gateway post its
// request, with the connection's Gemini key, to another endpoint of the Gemini host.
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-gemini-url.mts
import { DefaultExecutor } from "../../open-sse/executors/default.ts";
import { getModelInfoCore } from "../../open-sse/services/model.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

const gemini = new DefaultExecutor("gemini");
const base = "https://generativelanguage.googleapis.com/v1beta/models";

check(
  "a plain Gemini model gives the same URL as before",
  gemini.buildUrl("gemini-2.5-pro", false) === `${base}/gemini-2.5-pro:generateContent`,
  gemini.buildUrl("gemini-2.5-pro", false)
);
check(
  "a streamed plain Gemini model gives the same URL as before",
  gemini.buildUrl("gemini-3.1-flash-lite", true) ===
    `${base}/gemini-3.1-flash-lite:streamGenerateContent?alt=sse`,
  gemini.buildUrl("gemini-3.1-flash-lite", true)
);

const sent = "gemini/%2e%2e/%2e%2e/v1beta/cachedContents?";
// Routing refuses a model name with an encoded dot segment, "?" or "#" for every provider, so
// this one never reaches an executor; the URL cases below still prove the executor's escaping.
const routed = await getModelInfoCore(sent, null);
check(
  "a model name with an encoded dot segment and ? is refused before any executor",
  routed.provider === null && routed.model === null,
  JSON.stringify(routed)
);
const plain = await getModelInfoCore("gemini/gemini-2.5-pro", null);
check(
  "a plain Gemini model name still routes to Gemini as sent",
  plain.provider === "gemini" && plain.model === "gemini-2.5-pro",
  JSON.stringify(plain)
);

for (const model of [
  "%2e%2e/%2e%2e/v1beta/cachedContents?",
  "%2E%2E/tunedModels/x",
  ".%2e/files",
  "x/../../v1/corpora",
]) {
  const url = new URL(gemini.buildUrl(model, false));
  check(
    `the model "${model}" stays under /v1beta/models/`,
    url.pathname.startsWith("/v1beta/models/") && url.pathname.endsWith(":generateContent"),
    `${url.pathname}${url.search}`
  );
}
{
  const url = new URL(gemini.buildUrl("gemini-2.5-pro?alt=json#", true));
  check(
    "a ? or # in the model name does not cut off the method",
    url.pathname.endsWith(":streamGenerateContent") && url.search === "?alt=sse" && url.hash === "",
    `${url.pathname}${url.search}${url.hash}`
  );
}

process.exit(failed > 0 ? 1 : 0);
