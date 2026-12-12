// The /v1/models catalog variants and the no-think alias:
//  - a no-think/ id on the OpenAI path also drops the client's `thinking`, so reasoning stays off
//    after the OpenAI -> Claude translation (Kiro: its own "thinking off" on both paths);
//  - no no-think/ variant of an effort-suffix id (its effort would be lost), and the variant's
//    root has no provider prefix;
//  - Kiro's Claude models whose Kiro effort list has "max" get a <base>-max variant, which
//    dispatch routes to the base model with effort max (OpenAI path) or the base id (Claude path);
//    no level is built on top of a -max id, and no no-think/ or claude/ mirror of it.
// Fake data only; no network.
//   sh tests/checks/run.sh check-models-catalog-variants.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
import {
  appendNoThinkingVariants,
  applyNoThinkingAlias,
} from "../../open-sse/utils/noThinkingAlias.ts";
import {
  appendClaudeEffortVariants,
  claudeEffortLevelsFor,
} from "../../open-sse/utils/claudeEffortVariants.ts";
import { appendCcDiscoveryAliases } from "../../open-sse/utils/ccDiscoveryAliases.ts";
import { applyCatalogPostFilters } from "../../src/app/api/v1/models/catalogResponse.ts";
import { applyClaudeEffortVariant } from "../../open-sse/handlers/chatCore/claudeEffortVariant.ts";
import { buildKiroPayload } from "../../open-sse/translator/request/openai-to-kiro.ts";
import { initTranslators, translateRequest } from "../../open-sse/translator/index.ts";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
type Row = Record<string, any>;
const ids = (rows: Row[]) => rows.map((r) => String(r.id));
const messages = [{ role: "user", content: "hi" }];
initTranslators();

// ── no-think alias, request side ────────────────────────────────────────────────────────
{
  const body: Row = {
    model: "no-think/claude/claude-opus-4-6",
    messages,
    thinking: { type: "enabled", budget_tokens: 4000 },
    reasoning: { effort: "high" },
  };
  const res = applyNoThinkingAlias(body);
  check(
    "OpenAI path: no-think/ drops thinking and reasoning, sets reasoning_effort none",
    res.applied &&
      body.model === "claude/claude-opus-4-6" &&
      body.thinking === undefined &&
      body.reasoning === undefined &&
      body.reasoning_effort === "none",
    JSON.stringify(body)
  );
  const claude = translateRequest(
    "openai",
    "claude",
    "claude-opus-4-6",
    { ...body, model: "claude-opus-4-6", max_tokens: 1000 },
    false,
    null,
    "claude"
  ) as Row;
  check(
    "OpenAI path: the Claude request has no enabled thinking",
    claude?.thinking?.type !== "enabled" && claude?.thinking?.type !== "adaptive",
    JSON.stringify(claude?.thinking ?? null)
  );
  const kiro = buildKiroPayload("claude-opus-5", { ...body, model: "claude-opus-5" }, false, {
    providerSpecificData: {},
  }) as Row;
  const extra =
    kiro?.additionalModelRequestFields ?? kiro?.conversationState?.additionalModelRequestFields;
  // Kiro's own "thinking off" for an adaptive model: the lowest effort, thinking not shown.
  check(
    "OpenAI path to Kiro: thinking off after no-think/ (lowest effort, not shown)",
    extra?.thinking?.display === "omitted" && extra?.output_config?.effort === "low",
    JSON.stringify(extra ?? null)
  );

  const plain: Row = { model: "claude/claude-opus-4-6", thinking: { type: "enabled" } };
  check(
    "a plain id is left alone (thinking kept)",
    applyNoThinkingAlias(plain).applied === false && plain.thinking?.type === "enabled"
  );

  const claudeBody: Row = {
    model: "no-think/kr/claude-opus-5",
    messages,
    max_tokens: 1000,
    thinking: { type: "adaptive" },
    reasoning_effort: "high",
  };
  applyNoThinkingAlias(claudeBody, { claudeFormat: true });
  check(
    "Claude path: no-think/ forces thinking disabled and drops reasoning_effort",
    claudeBody.thinking?.type === "disabled" && claudeBody.reasoning_effort === undefined,
    JSON.stringify(claudeBody)
  );
  const viaClaude = translateRequest(
    "claude",
    "kiro",
    "claude-opus-5",
    { ...claudeBody, model: "claude-opus-5" },
    false,
    { providerSpecificData: {} },
    "kiro"
  ) as Row;
  const claudeExtra = viaClaude?.additionalModelRequestFields;
  check(
    "Claude path to Kiro: thinking off after no-think/ (lowest effort, not shown)",
    claudeExtra?.thinking?.display === "omitted" && claudeExtra?.output_config?.effort === "low",
    JSON.stringify(claudeExtra ?? null)
  );
}

// ── no-think variants in the catalog ────────────────────────────────────────────────────
{
  const rows: Row[] = [
    { id: "cc/claude-opus-4-6", owned_by: "claude", name: "Opus 4.6" },
    { id: "cc/claude-opus-4-6-high", owned_by: "claude", name: "Opus 4.6 (High)" },
    { id: "cc/claude-opus-4-6-XHIGH", owned_by: "claude" },
    { id: "kr/claude-opus-5-max", owned_by: "kiro" },
  ];
  const out = appendNoThinkingVariants(rows, { cc: "claude" });
  const variants = out.slice(rows.length);
  check(
    "only the base id gets a no-think/ variant (no effort-suffix or -max ids)",
    JSON.stringify(ids(variants)) === JSON.stringify(["no-think/claude/claude-opus-4-6"]),
    ids(variants).join(",")
  );
  check(
    "the no-think/ variant's root has no provider prefix",
    variants[0]?.root === "no-think/claude-opus-4-6",
    String(variants[0]?.root)
  );
  check(
    "nothing eligible: the same array comes back",
    appendNoThinkingVariants([rows[1]]).length === 1
  );
}

// ── Kiro max tier ───────────────────────────────────────────────────────────────────────
{
  check(
    "Kiro claude-opus-5: low, medium, high, xhigh, max",
    claudeEffortLevelsFor("kr", "claude-opus-5").join(",") === "low,medium,high,xhigh,max",
    claudeEffortLevelsFor("kr", "claude-opus-5").join(",")
  );
  check(
    "Kiro canonical prefix (kiro/) also gets max",
    claudeEffortLevelsFor("kiro", "claude-opus-5.5").includes("max")
  );
  check(
    "Kiro claude-sonnet-4.6 takes max (no xhigh there is a separate rule)",
    claudeEffortLevelsFor("kr", "claude-sonnet-4.6").includes("max")
  );
  check(
    "Kiro claude-sonnet-4.5 (no effort schema): no max",
    !claudeEffortLevelsFor("kr", "claude-sonnet-4.5").includes("max")
  );
  check(
    "other providers never get max",
    !claudeEffortLevelsFor("claude", "claude-opus-4-6").includes("max") &&
      !claudeEffortLevelsFor("cc", "claude-opus-5").includes("max")
  );

  const catalog = await applyCatalogPostFilters(
    new Request("http://127.0.0.1/v1/models"),
    [
      { id: "kr/claude-opus-5", owned_by: "kiro", root: "claude-opus-5", name: "Opus 5" },
      { id: "kr/claude-sonnet-4.5", owned_by: "kiro", root: "claude-sonnet-4.5" },
      { id: "cc/claude-opus-4-6", owned_by: "claude", root: "claude-opus-4-6" },
    ],
    { connections: [], prefixMode: "alias", aliasToProviderId: {} }
  );
  const all = ids(catalog);
  check("the catalog lists kr/claude-opus-5-max", all.includes("kr/claude-opus-5-max"));
  const maxRow = catalog.find((r) => r.id === "kr/claude-opus-5-max");
  check(
    "its root and name follow the other levels",
    maxRow?.root === "claude-opus-5-max" && maxRow?.name === "Opus 5 (Max)",
    JSON.stringify({ root: maxRow?.root, name: maxRow?.name })
  );
  check(
    "no level on top of -max, no no-think/ of an effort id",
    !all.some((id) => /-max-/.test(id)) &&
      !all.some((id) => id.startsWith("no-think/") && /-(?:low|medium|high|xhigh|max)$/.test(id)),
    all.join(",")
  );
  check(
    "no max for a non-Kiro owner or a Kiro model without effort",
    !all.includes("cc/claude-opus-4-6-max") && !all.includes("kr/claude-sonnet-4.5-max")
  );
  check(
    "a second pass adds nothing on top of the -max id",
    appendClaudeEffortVariants([{ id: "kr/claude-opus-5-max", owned_by: "kiro" }]).length === 1
  );
  const mirrors = appendCcDiscoveryAliases(
    [
      { id: "kr/claude-opus-5" },
      { id: "kr/claude-opus-5-max" },
      { id: "cx/gpt-5.1-codex-max" },
    ] as Row[],
    () => true
  );
  check(
    "claude/ mirrors: the base id and a non-Claude -max id, not the Kiro -max variant",
    ids(mirrors).includes("claude/kr/claude-opus-5") &&
      ids(mirrors).includes("claude/cx/gpt-5.1-codex-max") &&
      !ids(mirrors).includes("claude/kr/claude-opus-5-max"),
    ids(mirrors).join(",")
  );

  // Dispatch of the advertised id, both Kiro paths.
  const openaiBody: Row = { model: "claude-opus-5-max", messages };
  const openaiRes = applyClaudeEffortVariant({
    provider: "kiro",
    effectiveModel: "claude-opus-5-max",
    body: openaiBody,
    sourceFormat: "openai",
  });
  const payload = buildKiroPayload(openaiRes.effectiveModel, openaiBody, false, {
    providerSpecificData: {},
  }) as Row;
  const extra =
    payload?.additionalModelRequestFields ??
    payload?.conversationState?.additionalModelRequestFields;
  check(
    "OpenAI path: kr/claude-opus-5-max reaches Kiro as claude-opus-5 with effort max",
    openaiRes.effectiveModel === "claude-opus-5" &&
      payload?.conversationState?.currentMessage?.userInputMessage?.modelId === "claude-opus-5" &&
      extra?.output_config?.effort === "max",
    JSON.stringify({ model: openaiRes.effectiveModel, extra })
  );
  const claudeBody: Row = { model: "claude-opus-5-max", messages, max_tokens: 1000 };
  const claudeRes = applyClaudeEffortVariant({
    provider: "kiro",
    effectiveModel: "claude-opus-5-max",
    body: claudeBody,
    sourceFormat: "claude",
  });
  const viaClaude = translateRequest(
    "claude",
    "kiro",
    claudeRes.effectiveModel,
    claudeBody,
    false,
    { providerSpecificData: {} },
    "kiro"
  ) as Row;
  check(
    "Claude path: kr/claude-opus-5-max reaches Kiro as the real id claude-opus-5",
    claudeRes.effectiveModel === "claude-opus-5" &&
      viaClaude?.conversationState?.currentMessage?.userInputMessage?.modelId === "claude-opus-5",
    String(viaClaude?.conversationState?.currentMessage?.userInputMessage?.modelId)
  );
}

// effort_tiers metadata: Max for the Kiro models whose live-schema effort list has it.
{
  const { extendCodexGpt56EffortValues, CANONICAL_EFFORT_VALUES } =
    await import("../../src/shared/reasoning/effortStandardization.ts");
  const { enrichCatalogModelEntry } = await import("../../src/lib/modelMetadataRegistry.ts");
  const tiers = (provider: string, model: string) =>
    extendCodexGpt56EffortValues(provider, model, CANONICAL_EFFORT_VALUES);
  check("kiro claude-opus-5: Max listed", tiers("kiro", "claude-opus-5").includes("max"));
  check(
    "kr/claude-sonnet-4.6 (prefixed): Max listed",
    tiers("kr", "kr/claude-sonnet-4.6").includes("max")
  );
  check(
    "kiro claude-sonnet-4.5 (budget only): no Max",
    !tiers("kiro", "claude-sonnet-4.5").includes("max")
  );
  {
    // The canonical list may already end in Max: Kiro's Max is then not added a second time.
    const opus = tiers("kiro", "claude-opus-5.5");
    const levels = CANONICAL_EFFORT_VALUES.filter((v) => v !== "max");
    check(
      "Max listed once, last, after the canonical levels",
      opus.filter((v) => v === "max").length === 1 &&
        opus[opus.length - 1] === "max" &&
        JSON.stringify(opus.slice(0, -1)) === JSON.stringify(levels),
      JSON.stringify(opus)
    );
  }
  check(
    "another provider's Claude model: unchanged",
    JSON.stringify(tiers("anthropic", "claude-opus-5")) === JSON.stringify(CANONICAL_EFFORT_VALUES)
  );
  check(
    "Codex GPT-5.6 tiers unchanged",
    tiers("codex", "gpt-5.6-sol").includes("ultra") &&
      !tiers("codex", "gpt-5.6-luna").includes("ultra")
  );
  const row = enrichCatalogModelEntry({
    id: "kr/claude-opus-5",
    object: "model",
    created: 1,
    owned_by: "kr",
    root: "claude-opus-5",
  }) as Record<string, unknown>;
  const found = JSON.stringify(row).match(/"effort_tiers":(\[[^\]]*\])/)?.[1] || "";
  check("the catalog row of kr/claude-opus-5 lists Max", found.includes('"max"'), found);
}

process.stdout.write(failed ? `\n${failed} FAILED\n` : "\nall passed\n");
process.exit(failed ? 1 : 0);
