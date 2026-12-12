// The faults a real run through the gateway found (in-process, throwaway DATA_DIR, no network):
// - the wait told after a 429 is not shorter than the pause of the account
// - a combo asked for as "name[1m]" is found
// - a name no account serves is answered with the combos that can be asked for
// - /v1/models lists nothing on a gateway with no account
// - a provider with an image and an unknown vision flag is not refused
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-real-run-faults.mts
import { createCombo } from "../../src/lib/db/combos.ts";
import { getCombo, listComboNames, noServeSentence } from "../../src/sse/services/model.ts";
import { handleNoCredentials } from "../../src/sse/handlers/chatHelpers.ts";
import {
  enableRateLimitProtection,
  updateFromHeaders,
} from "../../open-sse/services/rateLimitManager.ts";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const realWarn = console.warn;
console.warn = () => {};
console.log = (...a: unknown[]) => {
  const t = a.map(String).join(" ");
  if (/^(PASS|FAIL)/.test(t) || t.startsWith("\n")) process.stdout.write(t + "\n");
};

// 1. the account pause is told
{
  const provider = "anthropic-compatible-test";
  enableRateLimitProtection("conn-1");
  updateFromHeaders(provider, "conn-1", { "retry-after": "30" }, 429);
  const short = new Date(Date.now() + 3000).toISOString();
  const res = handleNoCredentials(
    { allRateLimited: true, retryAfter: short, retryAfterHuman: "reset after 3s", cooldownScope: "model", cooldownStatus: 429, cooldownModel: "m1" },
    null,
    provider,
    "m1",
    null,
    null
  );
  const secs = Number(res.headers.get("retry-after"));
  const body = await res.json();
  check("the 429 answer tells the account pause, not the short model wait", secs >= 28 && secs <= 31, `retry-after ${secs}`);
  check("the body carries the same wait", body?.error?.reset_seconds >= 28, JSON.stringify(body).slice(0, 160));
}

// 5. the long-context suffix on a combo name
{
  await createCombo({ name: "c-ok", models: [{ kind: "model", provider: "anthropic", model: "anthropic/claude-opus-5-5" }] } as never);
  check("combo c-ok is found", (await getCombo("c-ok"))?.name === "c-ok");
  check("combo c-ok[1m] is found", (await getCombo("c-ok[1m]"))?.name === "c-ok");
  check("an unknown name is not a combo", (await getCombo("nope[1m]")) === null);
}

// 4. the sentence for a name nobody serves
{
  const names = await listComboNames();
  check("the combo names are listed", names.includes("c-ok"), names.join(","));
  const sentence = noServeSentence("claude-opus-4-8", names);
  check("the sentence names the combos and no provider", sentence.includes("c-ok") && !/anthropic|cc\/|cw\//i.test(sentence), sentence);
  const hoprigPattern = /ambiguous model|issue with the selected model|\bmodel:?\b[^.]{0,80}\b(not found|does not exist|doesn't exist)\b/i;
  check("the sentence says model not found in words a client can match", hoprigPattern.test(sentence) && hoprigPattern.test(noServeSentence("x", [])), sentence);
  check("with no combo it says to add an account", /Add an account/.test(noServeSentence("x", [])));
}

// 6. an image to a model of the person's own compatible account is sent
{
  const { filterTargetsByRequestCompatibility, describeCapabilityFilterExhaustion } = await import(
    "../../open-sse/services/combo/comboStructure.ts"
  );
  const { buildRecoveryHint } = await import("../../open-sse/services/combo/pinRecovery.ts");
  const t = (modelStr: string) =>
    ({
      kind: "model", stepId: "s", executionKey: "k", modelStr,
      provider: modelStr.split("/")[0], providerId: null, connectionId: null, weight: 0,
    }) as never;
  const body = {
    model: "c",
    messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] }],
  };
  const quiet = { info() {}, warn() {}, debug() {}, error() {} } as never;
  check(
    "own compatible account, unknown model, image: kept",
    filterTargetsByRequestCompatibility([t("anthropic-compatible-ab12/standin-ok")], body, quiet).length === 1
  );
  check(
    "a catalogue model known to be text-only stays out",
    filterTargetsByRequestCompatibility([t("kr/deepseek-3.2")], body, quiet).length === 0
  );
  const ex = describeCapabilityFilterExhaustion([t("kr/deepseek-3.2")], body, "c");
  const hint = buildRecoveryHint(ex?.terminalReason || "");
  check("the hint for a missing capability does not say no targets", !/no executable targets/.test(hint.next_step), hint.next_step);
}

// 10. a cut stream is told in plain words, without the internal code
{
  const { formatProviderError } = await import("../../open-sse/utils/error.ts");
  const err = Object.assign(new Error("fetch failed"), { cause: { code: "UND_ERR_SOCKET", message: "other side closed" } });
  const text = formatProviderError(err, "anthropic-compatible-9ee02621", "m", 502);
  check("a cut answer says the account closed it early", /closed the answer early/.test(text) && !/UND_ERR|9ee02621/.test(text), text);
}

// 12. the old Usage address opens the page called Usage, not Logs
{
  const fs = await import("node:fs");
  const src = fs.readFileSync("src/app/(dashboard)/dashboard/usage/page.tsx", "utf8");
  check("the old Usage address leads to Usage", src.includes('"/dashboard/analytics"') && !src.includes('"/dashboard/logs"'));
}

// 2. the Health headline
{
  const { healthHeadline } = await import("../../src/lib/health/headline.ts");
  const h = (readyReason: string | null, issueCount: number, processStatus = "healthy") =>
    healthHeadline({ processStatus, readyReason, issueCount }).kind;
  check("no account: not all operational", h("no-accounts", 0) === "none");
  check("accounts that cannot answer: not all operational", h("all-accounts-unavailable", 0) === "unavailable");
  check("11 issues: not all operational", h("ok", 11) === "problems");
  check("a process that is not healthy says so", h("ok", 0, "degraded") === "process");
  check("account, no issue: all operational", h("ok", 0) === "ok");
  // The page itself draws its line from the helper and asks whether an account can answer.
  const fs = await import("node:fs");
  const page = fs.readFileSync("src/app/(dashboard)/dashboard/health/page.tsx", "utf8");
  check(
    "the Health page draws its line from the headline",
    /import \{ healthHeadline \} from "@\/lib\/health\/headline"/.test(page) &&
      /healthHeadline\(\{[^}]*readyReason/.test(page) &&
      !/data\.status === "healthy" \? t\("allOperational"\)/.test(page)
  );
  check(
    "the Health page asks whether an account can answer",
    /fetch\("\/api\/health\/ready(\?report=1)?"\)/.test(page) && /setReadyReason\(/.test(page)
  );
  for (const key of ["noAccountYet", "noAccountCanAnswer", "somethingHasProblems"]) {
    check(`the Health page says "${key}"`, page.includes(`t("${key}"`));
  }
}

console.warn = realWarn;
process.stdout.write(failed ? `\n${failed} FAILED\n` : "\nall passed\n");
process.exit(failed ? 1 : 0);
