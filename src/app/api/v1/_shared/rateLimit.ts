import { HTTP_STATUS } from "@trouteai/open-sse/config/constants.ts";
import { unavailableResponse } from "@trouteai/open-sse/utils/error.ts";

/**
 * The verdict credential selection gives when every account is rate limited or held back
 * (peak hours, quota preflight). Some of its builders return the flag as a widened boolean,
 * always set to true, so the type takes boolean: a route that refused this verdict then sees
 * only accounts and the other verdicts.
 */
export type RateLimitedCredentials = {
  allRateLimited: boolean;
  retryAfter?: string | number | Date | null;
  retryAfterHuman?: string;
};

export function isAllRateLimitedCredentials(value: unknown): value is RateLimitedCredentials {
  return (
    !!value &&
    typeof value === "object" &&
    (value as RateLimitedCredentials).allRateLimited === true
  );
}

export function rateLimitedProviderResponse(
  provider: string,
  credentials: RateLimitedCredentials
): Response {
  return unavailableResponse(
    HTTP_STATUS.RATE_LIMITED,
    `[${provider}] All accounts rate limited`,
    credentials.retryAfter,
    credentials.retryAfterHuman
  );
}
