/**
 * Terms-of-service verdicts per provider for free-tier use through a gateway (`FREE_TIER_TOS`).
 *
 * The free-token figure is not built here: it comes only from the per-model catalog
 * (`computePublicFreeHeadline()` in `./freeModelCatalog.ts`). The per-provider token sum that
 * lived here was removed so no second figure can be shown.
 */
export type TosVerdict = "ok" | "caution" | "ambiguous" | "avoid" | "unknown";

/**
 * Providers whose terms PROHIBIT routing through a self-hosted proxy or forbid
 * non-personal use.
 */
export const FREE_TIER_TOS: Record<string, TosVerdict> = {
  // https://cheapllm.shop/terms (2026-11-27): free inference cannot be shared through a router.
  "cheapllm-shop": "avoid",
  // https://www.neosantara.xyz/en/terms (2026-12-04): the service includes the API and bars automated access.
  neosantara: "avoid",
  // https://literouter.com/terms (2026-12-04): free and credit-based models prohibit scripted pipelines and sharing access.
  literouter: "avoid",
  // https://doc.closeai-asia.com/tutorial/introduction.html (2026-12-07): forwards requests through paid official accounts.
  "closeai-proxy": "avoid",
  // https://doc.dmxapi.cn/jichu.html (2026-12-07): model accounts are shared across all users.
  dmxapi: "avoid",
  "duckduckgo-web": "avoid",
  // https://github.com/bilibili/Index-Translate#option-1-free-online-api-zero-gpu-setup (2026-12-07)
  // Bilibili documents free public access without publishing API-specific terms.
  "bilibili-index-translate": "caution",
  // Section 8.2 authorizes training with client data unless the user opts out (2026-12-02).
  // https://wiki.agnes-ai.com/en/docs/terms-of-service.md
  // https://wiki.agnes-ai.cn/zh-Hans/docs/terms-of-service.md
  agnes: "caution",
  "agnes-cn": "caution",
  agy: "avoid",
  antigravity: "avoid", // Both registered IDs use the same Antigravity integration.
  kiro: "avoid",
  "amazon-q": "avoid",
  "muse-spark-web": "avoid",
  "t3-web": "avoid",
  modal: "avoid",
  nlpcloud: "avoid",
  blackbox: "avoid",
  completions: "avoid",
  fireworks: "avoid",
  "featherless-ai": "avoid",
  friendliai: "avoid",
  ai21: "avoid",
  iflytek: "avoid",
  coze: "avoid",
  // GitHub Copilot: TRouteAI uses api.githubcopilot.com endpoints that are not
  // published as a general third-party inference API. Personal use via a self-hosted
  // proxy is neither expressly permitted nor expressly forbidden in GitHub's terms
  // (GitHub Terms for Additional Products and Features — GitHub Copilot section,
  // effective 2026-04-27). Classified "ambiguous" pending explicit authorization.
  // Source: github.com/customer-terms/github-copilot-product-specific-terms
  // and docs.github.com/en/site-policy/github-terms/github-terms-for-additional-products-and-features
  // (accessed 2026-09-02).
  github: "ambiguous",
  "ghe-copilot": "ambiguous",
  // The provider forwards prompts to the model provider for processing.
  // https://www.jamaibase.com/privacy (2026-12-06), section 4.
  jamaibase: "ambiguous",
  wallaby: "caution",
  impossibl: "caution",
  gonkarouter: "caution",
  vectoree: "caution",
  routerplex: "caution",
  standardcompute: "ok",
  "hpc-ai": "caution",
  "the-grid": "caution",
  "reflection-ai": "caution",
  cometapi: "caution",
  "edenai-run": "caution",
  crusoecloud: "caution",
  "gmi-serving": "caution",
  aiand: "caution",
  coralbricks: "caution",
  cortecs: "ok",
  tensormesh: "caution",
  runanywhere: "caution",
};
