// On a passthrough provider page (OpenRouter and the like) a person types a model id such as
// "anthropic/claude-3-opus" and presses Add. The page stored the short name for that id as it was,
// without the provider in front. The model list keeps only names whose model starts with
// "<provider>/", so the added model never showed, and a request with the short name went to the
// provider named in the id ("anthropic"), not to OpenRouter. Renaming a row did the same. The
// section now stores "<provider>/<model id>". In-process, no server.
// Run from the repository root:
//   sh tests/checks/run.sh check-w2-passthrough-add.mts
import fs from "node:fs";
import vm from "node:vm";

const write = (line: string) => process.stdout.write(line + "\n");
for (const k of ["log", "info", "warn", "debug", "error"] as const) console[k] = () => {};
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const { getModelInfoCore } = await import("../../open-sse/services/model.ts");

// No request leaves the process. The fake goes in after the imports: one of them may replace fetch.
const outbound: string[] = [];
const fake = (async (input: unknown) => {
  outbound.push(String(input instanceof Request ? input.url : input));
  return new Response("{}", { status: 599 });
}) as typeof fetch;
globalThis.fetch = fake;
if (globalThis.fetch !== fake) {
  write("FAIL  the fetch trap is not in place");
  process.exit(1);
}

const providerAlias = "openrouter";
const typed = "anthropic/claude-3-opus";
const shortName = "claude-3-opus";
// The list filter of PassthroughModelsSection (providerAliases).
const listed = (model: string) => model.startsWith(`${providerAlias}/`);

const before = await getModelInfoCore(shortName, { [shortName]: typed });
check("stored as typed: the short name is left out of the provider list", !listed(typed), typed);
check(
  "stored as typed: a request with the short name goes to another provider",
  before?.provider !== "openrouter",
  `${before?.provider} / ${before?.model}`
);
const stored = `${providerAlias}/${typed}`;
const after = await getModelInfoCore(shortName, { [shortName]: stored });
check(
  "stored with the provider in front: the list keeps it and the request goes to OpenRouter",
  listed(stored) && after?.provider === "openrouter" && after?.model === typed,
  `${after?.provider} / ${after?.model}`
);
check("no request left the process", outbound.length === 0, outbound.join(", "));

// The section passes the model with its provider to onSetAlias, on Add and on rename.
const PAGE = "src/app/(dashboard)/dashboard/providers/[id]/components/PassthroughModelsSection.tsx";
const source = fs.readFileSync(PAGE, "utf8");

// The Add button's own line for the stored model, run for a typed id. An OpenRouter id may itself
// start with "openrouter/" ("openrouter/auto"): it gets the provider in front once more, so the
// list (which takes off one prefix) shows it as typed and the request asks OpenRouter for it.
const decl = source.match(/const fullModel = ([\s\S]*?);\n/);
const storedFor = (modelId: string) =>
  decl ? (vm.runInNewContext(decl[1], { modelId, providerAlias }) as string) : "(no line)";
check(
  "Add stores the typed id with the provider in front",
  storedFor(typed) === stored,
  storedFor(typed)
);
const autoId = "openrouter/auto";
const autoStored = storedFor(autoId);
const autoInfo = await getModelInfoCore("auto-router", { "auto-router": autoStored });
check(
  "an id that starts with the provider name is listed and routed as typed",
  autoStored.slice(`${providerAlias}/`.length) === autoId &&
    autoInfo?.provider === "openrouter" &&
    autoInfo?.model === autoId,
  `${autoStored}; ${autoInfo?.provider} / ${autoInfo?.model}`
);
const raw = source
  .split("\n")
  .map((line, i) =>
    /\bonSetAlias\(\s*modelId\s*,/.test(line) ||
    /Object\.values\(modelAliases\)\.includes\(\s*modelId\s*\)/.test(line)
      ? i + 1
      : 0
  )
  .filter(Boolean);
check(
  "PassthroughModelsSection.tsx stores and compares no model id without its provider",
  raw.length === 0,
  raw.length ? `lines ${raw.join(", ")}` : ""
);

write(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
