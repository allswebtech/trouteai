// The search provider table is a plain object looked up by the provider name a caller sends.
// The built-in web_search skill passes the provider named in a model's tool call straight to
// these lookups (src/lib/skills/builtins.ts), and the provider models route passes its path id
// (src/lib/providers/staticModels.ts). A name that is a built-in object property must count as
// unknown, not come back as Object's own function and then throw a TypeError. Real names keep
// their answers. No network.
import {
  getSearchProvider,
  selectProvider,
  supportsSearchType,
} from "../../open-sse/config/searchRegistry.ts";

function check(ok: boolean, label: string) {
  console.log(`${ok ? "PASS" : "FAIL"} ${label}`);
}

function safe<T>(fn: () => T): { value?: T; error?: string } {
  try {
    return { value: fn() };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

const BUILT_IN_NAMES = ["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"];

for (const name of BUILT_IN_NAMES) {
  check(getSearchProvider(name) === null, `getSearchProvider("${name}") is unknown`);
  const picked = safe(() => selectProvider(name, "web"));
  check(!picked.error && picked.value === null, `selectProvider("${name}") is unknown`);
  const supports = safe(() => supportsSearchType(name, "web"));
  check(
    !supports.error && supports.value === false,
    `supportsSearchType("${name}") is false without a throw${supports.error ? ` (threw: ${supports.error})` : ""}`
  );
}

// Real names keep their answers.
check(getSearchProvider("brave-search")?.id === "brave-search", "brave-search is found");
check(getSearchProvider("no-such-search") === null, "an unknown real-looking name is unknown");
check(selectProvider("brave-search", "news")?.id === "brave-search", "brave-search serves news");
check(selectProvider("perplexity-search", "news") === null, "perplexity-search serves no news");
// The automatic choice is the cheapest provider that is not last-resort only: a keyless SearXNG
// at its default local address is reached only by name or as the last step.
const auto = selectProvider();
check(
  !!auto && auto.costPerQuery === 0 && !auto.fallbackOnly && !auto.explicitOnly,
  "automatic choice is still the cheapest one"
);
check(auto?.id !== "searxng-search", "automatic choice skips the last-resort SearXNG");
check(supportsSearchType("exa-search", "web") === true, "exa-search supports web");
