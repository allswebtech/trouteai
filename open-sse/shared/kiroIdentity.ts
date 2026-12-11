import {
  getKiroMachineId,
  getKiroUserAgentHeaders,
  type KiroSdkClient,
} from "../config/kiroIdentity.ts";

type KiroIdentityCredentials = {
  apiKey?: string;
  accessToken?: string | null;
  providerSpecificData?: Record<string, unknown>;
};

/**
 * The Kiro IDE identity headers for a connection, from its whole credentials object.
 *
 * Same machine id and User-Agent as the Kiro executor and every other Kiro call
 * (config/kiroIdentity.ts): an API-key connection seeds from its key, any other one from its
 * client id or profile ARN, with the token only as the fallback (a key alone, as the key
 * check sends it, seeds from the key).
 */
export function buildKiroIdentityHeaders(
  { apiKey, accessToken, providerSpecificData }: KiroIdentityCredentials,
  client: KiroSdkClient = "runtime"
): Record<string, string> {
  const token =
    providerSpecificData?.authMethod === "api_key"
      ? apiKey || accessToken
      : accessToken || apiKey;
  return getKiroUserAgentHeaders(client, getKiroMachineId(providerSpecificData, token));
}
