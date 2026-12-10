// Anthropic API-key models named the dotted way (claude-haiku-4.5, as the catalog and /v1/models
// list them) reach the Messages API in the dashed form it takes, also with an effort suffix, and
// an explicit anthropic/ prefix keeps the Anthropic connection. Kiro keeps its own direction
// (dashed -> dotted). No network. Run from the repository root:
//   sh tests/checks/run.sh check-anthropic-dotted-model-ids.mts
for (const level of ["log", "info", "debug", "warn"] as const) console[level] = () => {};
const { getModelInfoCore, resolveCanonicalProviderModel, parseModel } =
  await import("../../open-sse/services/model.ts");
const { applyClaudeEffortVariant } =
  await import("../../open-sse/handlers/chatCore/claudeEffortVariant.ts");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};

const DOTTED: Record<string, string> = {
  "claude-opus-4.8": "claude-opus-4-8",
  "claude-opus-4.7": "claude-opus-4-7",
  "claude-opus-4.6": "claude-opus-4-6",
  "claude-opus-4.5": "claude-opus-4-5",
  "claude-sonnet-4.6": "claude-sonnet-4-6",
  "claude-sonnet-4.5": "claude-sonnet-4-5",
  "claude-haiku-4.5": "claude-haiku-4-5",
};

for (const [dotted, dashed] of Object.entries(DOTTED)) {
  check(
    `anthropic ${dotted} -> ${dashed}`,
    resolveCanonicalProviderModel("anthropic", dotted).model === dashed
  );
  const info = await getModelInfoCore(`anthropic/${dotted}`, {});
  check(
    `anthropic/${dotted} is routed to anthropic with ${dashed}`,
    info.provider === "anthropic" && info.model === dashed,
    JSON.stringify(info)
  );
}

check(
  "a dashed id and an unknown one are left alone",
  resolveCanonicalProviderModel("anthropic", "claude-haiku-4-5").model === "claude-haiku-4-5" &&
    resolveCanonicalProviderModel("anthropic", "claude-sonnet-5").model === "claude-sonnet-5"
);
check(
  "kiro keeps its own direction",
  resolveCanonicalProviderModel("kiro", "claude-sonnet-4-6").model === "claude-sonnet-4.6" &&
    resolveCanonicalProviderModel("kiro", "claude-sonnet-4.6").model === "claude-sonnet-4.6"
);
check(
  "an explicit anthropic/claude-opus-4.5 keeps its provider while parsing",
  parseModel("anthropic/claude-opus-4.5").provider === "anthropic"
);
const legacy = await getModelInfoCore("claude-opus-4.5", {});
check(
  "the bare legacy claude-opus-4.5 still maps to the dated snapshot",
  legacy.model === "claude-opus-4-5-20251101",
  JSON.stringify(legacy)
);

// The effort suffix: the base id after the strip goes through the same alias.
for (const id of ["claude-opus-4.5-high", "claude-haiku-4.5-low"]) {
  const info = await getModelInfoCore(`anthropic/${id}`, {});
  const body: Record<string, unknown> = { model: info.model };
  const out = applyClaudeEffortVariant({
    provider: info.provider,
    effectiveModel: String(info.model),
    body,
    sourceFormat: "openai",
  });
  const want = id.startsWith("claude-opus") ? "claude-opus-4-5" : "claude-haiku-4-5";
  check(
    `anthropic/${id}: provider anthropic, wire id ${want}, effort ${id.split("-").at(-1)}`,
    info.provider === "anthropic" &&
      out.effectiveModel === want &&
      body.model === want &&
      body.reasoning_effort === id.split("-").at(-1),
    JSON.stringify({ info, out, body })
  );
}

process.exit(failed ? 1 : 0);
