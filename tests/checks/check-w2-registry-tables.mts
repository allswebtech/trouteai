// Reads every provider registry table and reports rows the code cannot use as written:
// a key that differs from the entry id, a model without id or name, a model id listed
// twice in one provider, a limit that is not a positive whole number, an input limit
// above the context window, an alias that is another provider's id or alias, and a
// base address that is not https or wss (a loopback address of a local model server aside).
import { REGISTRY } from "../../open-sse/config/providers/index.ts";

let problems = 0;
function fail(msg: string) {
  problems++;
  console.log(`FAIL ${msg}`);
}

const ids = new Set(Object.keys(REGISTRY));
const aliasOwner = new Map<string, string>();

for (const [key, entry] of Object.entries(REGISTRY)) {
  if (entry.id !== key) fail(`${key}: entry id is ${entry.id}`);
  if (entry.alias) {
    if (entry.alias !== key && ids.has(entry.alias)) {
      fail(`${key}: alias ${entry.alias} is the id of another provider`);
    }
    const owner = aliasOwner.get(entry.alias);
    if (owner && owner !== key) fail(`${key}: alias ${entry.alias} also used by ${owner}`);
    aliasOwner.set(entry.alias, key);
  }
  // These run a local program; their executors use these markers, not a network.
  const localMarkers: Record<string, string> = {
    "devin-cli": "devin://acp/stdio",
    "devin-cli-agentic": "devin://acp/stdio",
    auggie: "auggie://cli/stdio",
    "codex-app-server": "codex-app-server://cli/websocket",
    "minimax-code": "minimax-code://gateway",
    zcode: "zcode://app-server/stdio",
  };
  // A local model server (MLX, an opencode server) answers on this computer's loopback address:
  // plain http never leaves the machine there. Any other host needs https or wss.
  const loopback = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/;
  for (const url of [entry.baseUrl, ...(entry.baseUrls || [])]) {
    if (url && url !== localMarkers[key] && !/^(https|wss):\/\//.test(url) && !loopback.test(url)) {
      fail(`${key}: base address ${url}`);
    }
  }
  const seen = new Set<string>();
  for (const m of entry.models || []) {
    if (!m || typeof m.id !== "string" || !m.id) {
      fail(`${key}: model without id`);
      continue;
    }
    if (typeof m.name !== "string" || !m.name) fail(`${key}/${m.id}: no name`);
    if (seen.has(m.id)) fail(`${key}/${m.id}: listed twice`);
    seen.add(m.id);
    for (const f of ["contextLength", "maxOutputTokens", "maxInputTokens", "timeoutMs"] as const) {
      const v = m[f];
      if (v !== undefined && !(Number.isInteger(v) && v > 0)) fail(`${key}/${m.id}: ${f}=${v}`);
    }
    // A model size in the shown name ("70B") must be one the model id also carries.
    const sizes = (text: string) =>
      new Set([...text.matchAll(/(\d+(?:\.\d+)?)\s?b(?![a-z])/gi)].map((x) => x[1]));
    const idSizes = sizes(m.id);
    if (idSizes.size > 0 && typeof m.name === "string") {
      for (const s of sizes(m.name)) {
        if (!idSizes.has(s)) fail(`${key}/${m.id}: name "${m.name}" shows size ${s}B`);
      }
    }
    if (m.maxInputTokens && m.contextLength && m.maxInputTokens > m.contextLength) {
      fail(`${key}/${m.id}: maxInputTokens ${m.maxInputTokens} > contextLength ${m.contextLength}`);
    }
  }
}

if (problems === 0) console.log(`PASS ${ids.size} registry tables have usable rows`);
