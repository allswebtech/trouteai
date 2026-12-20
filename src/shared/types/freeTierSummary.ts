import type { FreeModelBudget, FreeModelTotals } from "@trouteai/open-sse/config/freeModelCatalog";

export interface FreeTierSummarySource {
  kind: "release";
  version: string | null;
  generatedAt: string | null;
  servedAt: string;
}

export interface FreeTierActivePromotions {
  tokens: number;
  count: number;
  nextExpiry: string | null;
  asOf: string;
}

export interface FreeTierPriceReference {
  yearlyUsd: number;
  lifetimeUsd: number;
  checkedAt: string;
}

export interface FreeTierSummaryRow extends Omit<FreeModelBudget, "eligibilityGate" | "gates"> {
  eligibilityGate?: FreeModelBudget["eligibilityGate"] | "other";
  gates?: Array<NonNullable<FreeModelBudget["gates"]>[number] | "other">;
  enabled?: boolean;
  inRelease: boolean;
  routable: boolean;
}

export interface FreeTierSummary extends Omit<FreeModelTotals, "perModel"> {
  perModel: FreeTierSummaryRow[];
  usedThisMonth: number | null;
  remaining: number | null;
  catalogUpdatedAt: string | null;
  catalogSource: "baseline";
  noCredentialProviders: string[];
  source: FreeTierSummarySource;
  /** The day the public headline (`headline`, `realTokens`) is counted for. */
  headlineAsOf: string;
  /** Providers whose rows make up the headline. */
  headlineProviders: string[];
  realTokens: number;
  socialGatedTokens: number;
  activePromotions: FreeTierActivePromotions | null;
  priceReference: FreeTierPriceReference | null;
}
