// The built-in Free combo (the "Free" template of the combo builder): OVHcloud without a key, then
// Groq, SambaNova, Cloudflare, Gemini and OpenRouter's free models, in that order and only for the
// providers the user connected. Every step is an official API under a catalog row that holds, the
// combo moves on at a limit (priority), and a step whose provider resets at a fixed hour is parked
// until that hour. The Gemini step's free tier may use prompts to improve Google's products: the
// template, the builder step and the free-tiers page say so. In-process, no server, no network. Run
// from the repository root:
//   sh tests/checks/run.sh check-free-combo.mts
import fs from "node:fs";

import {
  FREE_COMBO_NAME,
  FREE_COMBO_STEPS,
  FREE_TIER_DAILY_RESET,
  buildFreeComboModels,
  freeComboStepTrainsOnPrompts,
} from "../../open-sse/config/freeCombo.ts";
import {
  FREE_CATALOG_CURATED_AT,
  FREE_MODEL_BUDGETS,
} from "../../open-sse/config/freeModelCatalog.data.ts";
import {
  grantsFreeAccess,
  isCountingGated,
  isSocialGated,
} from "../../open-sse/config/freeModelCatalog.ts";
import { REGISTRY } from "../../open-sse/config/providerRegistry.ts";
import { resolveComboDailyReset } from "../../open-sse/services/combo/comboDailyResetClock.ts";
import { checkFallbackError } from "../../open-sse/services/accountFallback.ts";
import { listNoCredentialProviders } from "../../src/shared/utils/providerCredentialRequirement.ts";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const providerOrder = [...new Set(FREE_COMBO_STEPS.map((s) => s.provider))];
check(
  "the steps go OVHcloud, Groq, SambaNova, Cloudflare, Gemini, OpenRouter",
  providerOrder.join(",") === "ovhcloud,groq,sambanova,cloudflare-ai,gemini,openrouter",
  providerOrder.join(",")
);
check("the combo is named free", FREE_COMBO_NAME === "free");

// Every step: a registered provider with an official API key (or no key at all), its alias as the
// combo prefix, and a catalog row that holds today.
for (const step of FREE_COMBO_STEPS) {
  const name = `${step.provider}/${step.modelId}`;
  const entry = (
    REGISTRY as Record<
      string,
      {
        alias?: string;
        authType?: string;
        models?: Array<{ id: string }>;
        passthroughModels?: boolean;
      }
    >
  )[step.provider];
  check(`${name}: the provider is registered`, entry !== undefined);
  if (!entry) continue;
  check(
    `${name}: the prefix is the provider alias`,
    entry.alias === step.alias,
    `${entry.alias} vs ${step.alias}`
  );
  check(
    `${name}: an official API, by key or with no key`,
    entry.authType === "apikey" || entry.authType === "optional",
    String(entry.authType)
  );
  const row = FREE_MODEL_BUDGETS.find(
    (m) => m.provider === step.provider && m.modelId === step.modelId
  );
  check(`${name}: a catalog row`, row !== undefined);
  if (!row) continue;
  check(
    `${name}: the row grants free access without a gate`,
    grantsFreeAccess(row.freeType) && !isCountingGated(row) && !isSocialGated(row)
  );
  check(`${name}: the terms allow this use`, row.tos !== "avoid", row.tos);
  check(
    `${name}: the step says whether its prompts may train, as its catalog row does`,
    (step.trainsOnPrompts === true) === (row.trainsOnPrompts === true),
    `step ${step.trainsOnPrompts} row ${row.trainsOnPrompts}`
  );
  check(
    `${name}: the row was read on the catalog date`,
    row.source !== null && row.checkedAt === FREE_CATALOG_CURATED_AT,
    `${row.source} ${row.checkedAt}`
  );
  const listed = entry.models?.some((m) => m.id === step.modelId) ?? false;
  check(
    `${name}: the provider serves the model id`,
    listed || entry.passthroughModels === true || (entry.models ?? []).length === 0,
    "not in the registry list"
  );
}
check("OVHcloud answers without a key", listNoCredentialProviders().includes("ovhcloud"));
check(
  "only OVHcloud's connection needs no key",
  FREE_COMBO_STEPS.filter((s) => s.keyless)
    .map((s) => s.provider)
    .join(",") === "ovhcloud"
);

// Only connected providers, in the fixed order. OVHcloud needs a connection too (one without a
// key): it has no anonymous path without one, and a combo never picks a provider by itself.
const models = (connected: string[]) => buildFreeComboModels(connected).map((m) => m.model);
check("nothing connected: no step", models([]).length === 0, models([]).join(", "));
check(
  "OVHcloud connected without a key: its step",
  models(["ovhcloud"]).join(",") === "ovh/gpt-oss-120b",
  models(["ovhcloud"]).join(", ")
);
const withGroq = models(["groq", "ovhcloud"]);
check(
  "OVHcloud and Groq connected: OVHcloud first, then Groq",
  withGroq.join(",") === "ovh/gpt-oss-120b,groq/openai/gpt-oss-120b,groq/qwen/qwen3.8-27b",
  withGroq.join(", ")
);
const all = models(providerOrder);
check(
  "everything connected: every step, in order",
  all.length === FREE_COMBO_STEPS.length,
  all.join(", ")
);
check(
  "a provider id or its alias both count as connected",
  models(["cf"]).some((m) => m.startsWith("cf/")) &&
    models(["cloudflare-ai"]).some((m) => m.startsWith("cf/"))
);
check("a provider outside the list adds nothing", models(["kiro", "agy"]).length === 0);
check(
  "steps carry no weight (priority order decides)",
  buildFreeComboModels(providerOrder).every((m) => m.weight === 0)
);

// Each provider's reset. Groq, SambaNova and OVHcloud say it in their answer headers; Cloudflare,
// Gemini and OpenRouter reset at a fixed hour, which a combo step uses when the provider has no clock
// of its own.
check(
  "the fixed-hour resets are Cloudflare 00:00 UTC, Gemini midnight Pacific, OpenRouter 00:00 UTC",
  JSON.stringify(FREE_TIER_DAILY_RESET) ===
    JSON.stringify({
      "cloudflare-ai": { timezone: "UTC", hour: 0 },
      gemini: { timezone: "America/Los_Angeles", hour: 0 },
      openrouter: { timezone: "UTC", hour: 0 },
    }),
  JSON.stringify(FREE_TIER_DAILY_RESET)
);
for (const step of FREE_COMBO_STEPS) {
  const fixed = FREE_TIER_DAILY_RESET[step.provider];
  check(
    `${step.provider}: the step names how its limit resets`,
    fixed ? step.reset === "daily-fixed" : step.reset === "answer-headers",
    step.reset
  );
}
const cfClock = await resolveComboDailyReset("cloudflare-ai");
check(
  "a combo step on Cloudflare gets the 00:00 UTC clock",
  cfClock?.timezone === "UTC" && cfClock?.hour === 0,
  JSON.stringify(cfClock)
);
check(
  "a provider without a fixed hour gets no clock",
  (await resolveComboDailyReset("groq")) === null
);
const now = Date.UTC(2026, 11, 20, 18, 30, 0);
const daily = checkFallbackError(
  429,
  "daily quota exceeded",
  0,
  null,
  "cloudflare-ai",
  null,
  null,
  null,
  null,
  {
    ...cfClock,
    nowMs: now,
  }
);
check(
  "a daily limit on Cloudflare parks the step until 00:00 UTC",
  daily.shouldFallback && daily.cooldownMs === Date.UTC(2026, 11, 21, 0, 0, 0) - now,
  JSON.stringify({ fallback: daily.shouldFallback, cooldownMs: daily.cooldownMs })
);
const groq = checkFallbackError(429, "Rate limit reached for model", 0, null, "groq", {
  "retry-after": "120",
});
check(
  "a Groq limit moves on and waits as long as Groq says",
  groq.shouldFallback && groq.cooldownMs >= 119_000 && groq.cooldownMs <= 121_000,
  JSON.stringify({ fallback: groq.shouldFallback, cooldownMs: groq.cooldownMs })
);

// The combo builder offers this combo instead of the old free-stack template.
const page = fs.readFileSync("src/app/(dashboard)/dashboard/combos/page.tsx", "utf8");
check(
  "the old free-stack template and its models are gone",
  !page.includes("FREE_STACK_PRESET_MODELS") &&
    !page.includes('"free-stack"') &&
    !page.includes("kr/claude")
);
check(
  "the Free template builds its steps from the connected providers, in priority order",
  page.includes("buildFreeComboModels(") &&
    /id: "free",[\s\S]{0,400}strategy: "priority"/.test(page),
  "template free with strategy priority"
);
const en = JSON.parse(fs.readFileSync("src/i18n/messages/en.json", "utf8"));
const desc = String(en.combos?.templateFreeDesc ?? "");
check(
  "the template text names the providers and no account-sharing route",
  /OVHcloud/.test(desc) &&
    /Groq/.test(desc) &&
    /OpenRouter/.test(desc) &&
    !/Kiro|Antigravity|Qoder/.test(desc),
  desc
);
check("the old template words are gone", !("templateFreeStack" in (en.combos ?? {})));

// Gemini's free tier may use prompts to improve Google's products: the template says so before the
// combo is made, the builder at the Gemini step, and the free-tiers page at the Gemini entry.
const trainsLine = "Gemini's free tier may use your prompts to improve Google's products.";
check(
  "the template text says the Gemini step may train on prompts",
  desc.includes(trainsLine),
  desc
);
const fallbackDesc = page.match(/freeDesc:\s*"([^"]*)"/)?.[1] ?? "";
check("the template fallback text says it too", fallbackDesc.includes(trainsLine), fallbackDesc);
check(
  "only the Gemini step is marked as training on prompts",
  FREE_COMBO_STEPS.filter((s) => s.trainsOnPrompts)
    .map((s) => `${s.alias}/${s.modelId}`)
    .join(",") === "gemini/gemini-3.8-flash" &&
    freeComboStepTrainsOnPrompts("gemini/gemini-3.8-flash") &&
    !freeComboStepTrainsOnPrompts("groq/openai/gpt-oss-120b"),
  FREE_COMBO_STEPS.filter((s) => s.trainsOnPrompts)
    .map((s) => s.provider)
    .join(",")
);
const stepNote = String(en.combos?.builderStepTrainsOnPrompts ?? "");
check(
  "the builder shows the note under a step whose prompts may train",
  /prompts/.test(stepNote) &&
    /freeComboStepTrainsOnPrompts\(entry\.model\) && \([\s\S]{0,200}"builderStepTrainsOnPrompts"/.test(
      page
    ),
  stepNote
);

const { createElement } = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const { createTranslator } = await import("next-intl");
const { FreeBudgetView, getFreeBudgetLabels } =
  await import("../../src/app/(dashboard)/dashboard/usage/components/FreeBudgetCard.tsx");
const summaryRoute = await import("../../src/app/api/free-tier/summary/route.ts");
const summaryBody = await (
  await summaryRoute.GET(new Request("http://localhost/api/free-tier/summary"))
).json();
const tiersRow = (provider: string, modelId: string) =>
  summaryBody.perModel.find(
    (m: { provider: string; modelId: string }) => m.provider === provider && m.modelId === modelId
  );
const geminiRow = tiersRow("gemini", "gemini-3.8-flash");
check(
  "the free-tiers summary marks the Gemini row as training on prompts",
  geminiRow?.trainsOnPrompts === true,
  JSON.stringify(geminiRow?.trainsOnPrompts)
);
const t = createTranslator({ locale: "en", messages: en, namespace: "freeBudget" });
const groqRow = tiersRow("groq", "openai/gpt-oss-120b");
const html = renderToStaticMarkup(
  createElement(FreeBudgetView, {
    data: { ...summaryBody, perModel: [geminiRow, groqRow] },
    labels: getFreeBudgetLabels(t as never),
  })
);
const listNote = t("live.uncappedTrainsOnPrompts", { providers: "gemini" });
check(
  "Gemini is in the uncapped list of the free-tiers page (it has no table row)",
  summaryBody.uncappedProviders.includes("gemini") && geminiRow?.monthlyTokens === 0,
  JSON.stringify(summaryBody.uncappedProviders)
);
check(
  "the free-tiers page says at the Gemini entry that its prompts may train",
  html.includes(listNote),
  listNote
);
const rowNote = t("live.rowTrainsOnPrompts");
const withTokens = summaryBody.perModel.find(
  (m: { trainsOnPrompts?: boolean; monthlyTokens: number }) =>
    m.trainsOnPrompts === true && m.monthlyTokens > 0
);
const rowsHtml = renderToStaticMarkup(
  createElement(FreeBudgetView, {
    data: { ...summaryBody, uncappedProviders: [], perModel: [withTokens, groqRow] },
    labels: getFreeBudgetLabels(t as never),
  })
);
check(
  "a table row whose prompts may train says so, a row that does not stays plain",
  withTokens !== undefined && rowsHtml.split(rowNote).length === 2,
  `${withTokens?.provider}: ${rowsHtml.split(rowNote).length - 1} times`
);

process.exit(failed ? 1 : 0);
