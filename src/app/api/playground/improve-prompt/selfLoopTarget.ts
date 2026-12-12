/**
 * May the improve-prompt self-call carry a credential to `baseUrl`?
 *
 * Credentials are only attached when the self-call target is https, or http that stays inside
 * the private network: loopback, a container or service name (BASE_URL=http://trouteai:20017 in
 * a Compose setup), or a private address. A plain-http URL to anywhere else would send the
 * Bearer token in cleartext across a network the operator does not control. Cloud-metadata
 * hosts are refused even under a private-looking name such as metadata.google.internal.
 */
import { classifyIpScope } from "@/lib/ipUtils";
import { SHORT_METADATA_HOSTNAMES } from "@/shared/network/localNodeHosts";
import { isCloudMetadataHost } from "@/shared/network/outboundUrlGuard";
import { embeddedIpv4Host, ipVersion, normalizeHost } from "@/shared/network/privateHost";

const PRIVATE_DNS_SUFFIX = /\.(localhost|local|internal)$/;
// Link-local is where cloud metadata services listen, never a TRouteAI instance.
const LINK_LOCAL_IP = /^(169\.254\.|fe[89ab])/;

function isPrivateNetworkHost(hostname: string): boolean {
  const host = normalizeHost(hostname);
  if (isCloudMetadataHost(host) || SHORT_METADATA_HOSTNAMES.has(host)) return false;
  // new URL() spells ::ffff:8.8.8.8 as ::ffff:808:808, which classifyIpScope cannot read.
  const ip = embeddedIpv4Host(host, true) ?? host;
  // Only an IP literal gets an IP verdict: classifyIpScope calls 127.evil.example loopback.
  if (ipVersion(ip) !== 0) {
    if (ip === "0.0.0.0") return true;
    const scope = classifyIpScope(ip);
    return scope === "loopback" || (scope === "private" && !LINK_LOCAL_IP.test(ip));
  }
  return !host.includes(".") || PRIVATE_DNS_SUFFIX.test(host);
}

/** True when the self-call may carry a credential to `baseUrl`. */
export function mayForwardSelfLoopCredential(baseUrl: string): boolean {
  try {
    const u = new URL(baseUrl);
    if (u.username || u.password) return false;
    if (u.protocol === "https:") return true;
    if (u.protocol !== "http:") return false;
    return isPrivateNetworkHost(u.hostname);
  } catch {
    return false;
  }
}
