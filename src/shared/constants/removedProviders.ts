/**
 * Providers that an account saved by an older release may still name, but that this release no
 * longer serves: they left the provider catalog. The account rows are kept (going back to the
 * older release keeps working), so here they must fail closed: no request may reach any address
 * with their key, and the Providers page lists them with what to do instead
 * (DEPRECATED_PROVIDERS in open-sse/services/tokenRefresh.ts, RUNTIME_RETIRED_PROVIDER_IDS in
 * ./providerRetirement.ts). `retire` lists the names that fail closed: the id and the short alias
 * the older release gave it (so a combo step or a client model like `ws/<model>` fails closed too),
 * leaving out a name this release gives to a live provider ("opencode/<model>" now leads to OpenCode
 * Zen, and requests never pick the old "opencode" rows). `migrateTo` is a provider of this release
 * that takes the same account, or "" when there is none; `name` is the card name the older
 * release showed.
 */
export const REMOVED_PROVIDERS: Readonly<
  Record<
    string,
    {
      readonly name: string;
      readonly retire: readonly string[];
      readonly migrateTo: string;
      readonly reason: string;
    }
  >
> = {
  windsurf: {
    name: "Windsurf",
    retire: ["windsurf", "ws"],
    migrateTo: "devin-desktop",
    reason: "Windsurf is now Devin Desktop. Add the account again under Devin Desktop.",
  },
  opencode: {
    name: "OpenCode Free",
    retire: ["oc"],
    migrateTo: "opencode-zen",
    reason: "OpenCode Free (no key) was removed. With an OpenCode key, add it under OpenCode Zen.",
  },
  "hailuo-web": {
    name: "Hailuo Web",
    retire: ["hailuo-web"],
    migrateTo: "minimax",
    reason: "Hailuo Web was removed. Use the MiniMax provider with an API key.",
  },
  "felo-web": {
    name: "Felo",
    retire: ["felo-web", "felo"],
    migrateTo: "",
    reason: "Felo was removed.",
  },
  "qwen-web": {
    name: "Qwen Web",
    retire: ["qwen-web"],
    migrateTo: "",
    reason: "Qwen Web was removed.",
  },
  puter: {
    name: "Puter AI",
    retire: ["puter", "pu"],
    migrateTo: "",
    reason: "Puter AI was removed.",
  },
  mimocode: {
    name: "MiMoCode",
    retire: ["mimocode", "mcode"],
    migrateTo: "",
    reason: "MiMoCode was removed.",
  },
  hackclub: {
    name: "Hackclub AI",
    retire: ["hackclub", "hc"],
    migrateTo: "",
    reason: "Hackclub AI was removed.",
  },
  chipotle: {
    name: "Chipotle Pepper AI",
    retire: ["chipotle", "pepper"],
    migrateTo: "",
    reason: "Chipotle Pepper AI has shut down.",
  },
  suno: { name: "Suno", retire: ["suno"], migrateTo: "", reason: "Suno's service is suspended." },
  theoldllm: {
    name: "The Old LLM",
    retire: ["theoldllm", "tllm"],
    migrateTo: "",
    reason: "The Old LLM was removed.",
  },
  "github-models": {
    name: "GitHub Models",
    retire: ["github-models", "ghm"],
    migrateTo: "",
    reason: "GitHub Models was removed.",
  },
};

/** Every name of REMOVED_PROVIDERS that fails closed. */
export const REMOVED_PROVIDER_IDS: readonly string[] = Object.values(REMOVED_PROVIDERS).flatMap(
  (provider) => provider.retire
);

/** The Providers page notice of each removed provider id. */
export const REMOVED_PROVIDER_NOTICES: Readonly<
  Record<string, { readonly migrateTo: string; readonly reason: string }>
> = Object.fromEntries(
  Object.entries(REMOVED_PROVIDERS).map(([id, { migrateTo, reason }]) => [id, { migrateTo, reason }])
);
