import { HTTP_STATUS } from "@trouteai/open-sse/config/constants.ts";
import {
  errorResponse,
  modelCooldownResponse,
  unavailableResponse,
} from "@trouteai/open-sse/utils/error.ts";
import { echoableModelLockStatus } from "../services/modelLockUpstreamStatus.ts";
import * as log from "../utils/logger";

type CredentialCooldownState = {
  modelNotSupported?: boolean;
  lastError?: string;
  lastErrorCode?: number | string;
  /** Status of the failure behind a model cooldown: only a rate or usage limit is a 429. */
  cooldownStatus?: number | string;
  /** "quota_exhausted" for a used-up usage window (not a short rate limit). */
  cooldownReason?: string;
  cooldownModel?: string;
  cooldownScope?: string;
  retryAfterHuman?: string;
  retryAfter?: string;
  connectionsCount?: number;
};

/**
 * The status and message of an all-cooling-down answer. A model-only lock that kept a billing-class
 * upstream status (400/402) answers with that status and message, so an earlier
 * attempt's 429 cannot hide it. A 429 lock, which is also the default when the lock kept no
 * status, leaves the attempt's own status in front.
 */
function cooldownStatusAndMessage(
  credentials: CredentialCooldownState,
  lastError: string | null,
  lastStatus: number | null
) {
  const lockStatus = Number(credentials.lastErrorCode) || null;
  // Only the billing class (400/402) is echoed; getProviderCredentials already clamps, this
  // keeps a hand-built credentials object from echoing a 401/403/5xx as a local answer.
  const echoedStatus =
    credentials.cooldownScope === "model" ? echoableModelLockStatus(lockStatus) : null;
  if (echoedStatus !== null) {
    return { status: echoedStatus, errorMsg: credentials.lastError || lastError || "Unavailable" };
  }
  // A model cooldown carries the status of the failure behind it (cooldownStatus): a cooldown
  // after an outage stays a 5xx.
  return {
    status:
      lastStatus ||
      Number(credentials.cooldownStatus) ||
      lockStatus ||
      HTTP_STATUS.SERVICE_UNAVAILABLE,
    errorMsg: lastError || credentials.lastError || "Unavailable",
  };
}

/**
 * Preserve the existing cooldown diagnostics, with a specific learned-rejection response.
 * `tried` is said at the end of the message (e.g. "; 3 accounts tried for this request").
 */
export function credentialCooldownResponse(
  credentials: CredentialCooldownState,
  provider: string,
  model: string,
  lastError: string | null,
  lastStatus: number | null,
  tried = ""
) {
  if (credentials.modelNotSupported === true) {
    return errorResponse(400, "The requested model is not supported.", {
      code: "model_not_supported",
      type: "invalid_request_error",
    });
  }
  const { status, errorMsg } = cooldownStatusAndMessage(credentials, lastError, lastStatus);
  // A used-up usage window: the answer carries the plan-usage headers a program in front of the
  // gateway uses to park the account until the reset.
  const usageLimit = credentials.cooldownReason === "quota_exhausted";
  const cooldownModel =
    typeof credentials.cooldownModel === "string" && credentials.cooldownModel.trim().length > 0
      ? credentials.cooldownModel.trim()
      : model;

  if (credentials.cooldownScope === "model" && Number(status) === HTTP_STATUS.RATE_LIMITED) {
    log.warn(
      "CHAT",
      `[${provider}/${cooldownModel}] all credentials cooling down${
        credentials.retryAfterHuman ? ` (${credentials.retryAfterHuman})` : ""
      }`
    );
    return modelCooldownResponse({
      model: cooldownModel,
      retryAfter: credentials.retryAfter,
      retryAfterAt: typeof credentials.retryAfter === "string" ? credentials.retryAfter : null,
      credentialsCoolingCount:
        typeof credentials.connectionsCount === "number" ? credentials.connectionsCount : null,
      usageLimit,
    });
  }

  log.warn("CHAT", `[${provider}/${model}] ${errorMsg} (${credentials.retryAfterHuman})`);
  return unavailableResponse(
    status,
    `[${provider}/${model}] ${tried ? String(errorMsg).replace(/\.$/, "") : errorMsg}${tried}`,
    credentials.retryAfter,
    credentials.retryAfterHuman,
    { usageLimit }
  );
}
