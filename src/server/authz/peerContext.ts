import { carriesForwardingHeader, matchesCliTokenSecret } from "../../lib/cliToken";
import { isLocalHostHeader } from "../../../scripts/dev/request-locality.mjs";
import type { PolicyContext } from "./context";
import { CLI_TOKEN_HEADER, PEER_IP_HEADER, VIA_PROXY_HEADER } from "./headers";
import { resolveStampedPeer, resolveStampedViaProxy } from "./peerStamp";
import { isLoopbackHost, isPrivateLanHost } from "./routeGuard";

/**
 * Peer-locality + local command-token helpers shared by the route policies.
 *
 * The PUBLIC policy needs the very same command-token verdict as the MANAGEMENT one:
 * `runAuthzPipeline` strips CLI_TOKEN_HEADER from the forwarded headers for EVERY route class,
 * so a route handler can only learn that the local command authenticated from the subject stamp
 * the policy produced.
 *
 * One rule for "this request is from this computer" (scripts/dev/request-locality.mjs): a
 * loopback socket AND a loopback Host AND no forwarding header. The server's socket stamp
 * carries the Host and forwarding part as the via-proxy marker; without a valid stamp (a
 * direct caller) the Host is checked here.
 */

export function requestPeerAddress(ctx: PolicyContext): string | null {
  // The Next proxy runtime exposes no socket/.ip, so the only trustworthy
  // locality signal is the token-stamped PEER_IP_HEADER our custom server writes
  // from the real TCP peer (scripts/dev/peer-stamp.mjs). We NEVER read the Host
  // header here — it is client-controlled and spoofable. Absent/forged stamp →
  // null → isLoopbackRequest/isPrivateLanRequest return false → fail closed.
  const stamped = resolveStampedPeer(
    ctx.request.headers?.get?.(PEER_IP_HEADER) ?? null,
    process.env.TROUTEAI_PEER_STAMP_TOKEN
  );
  if (stamped) return stamped;
  // Non-proxy callers (tests / direct Node) may carry a real socket peer.
  return ctx.request.ip ?? ctx.request.socket?.remoteAddress ?? null;
}

/**
 * True when the inbound TCP request carried forwarding headers, or a Host that is not this
 * computer's loopback, as stamped by the custom Node server. When set, the socket peer is a
 * proxy or tunnel hop, not the end-user — so a loopback / private-LAN socket must NOT be trusted
 * as local. Token-validated; an attacker who knows the header name but not the per-process
 * token cannot influence it.
 */
export function isViaProxyRequest(ctx: PolicyContext): boolean {
  return resolveStampedViaProxy(
    ctx.request.headers?.get?.(VIA_PROXY_HEADER) ?? null,
    process.env.TROUTEAI_PEER_STAMP_TOKEN
  );
}

function hasValidStamp(ctx: PolicyContext): boolean {
  return (
    resolveStampedPeer(
      ctx.request.headers?.get?.(PEER_IP_HEADER) ?? null,
      process.env.TROUTEAI_PEER_STAMP_TOKEN
    ) !== null
  );
}

export function isLoopbackRequest(ctx: PolicyContext): boolean {
  if (isViaProxyRequest(ctx)) return false;
  // With the server's stamp the marker above already holds the Host verdict (request-locality.mjs).
  // Without a valid stamp (a direct caller) the Host must be this computer's loopback here.
  if (!hasValidStamp(ctx) && !isLocalHostHeader(ctx.request.headers?.get?.("host") ?? null)) {
    return false;
  }
  const peerAddress = requestPeerAddress(ctx);
  return peerAddress ? isLoopbackHost(peerAddress) : false;
}

// Owner-authorized (2026-05-30): allow LOCAL_ONLY *paths* from a trusted private
// LAN, based on the real socket peer IP (not spoofable). Does NOT relax the
// command-token gate, which stays strictly loopback. Also "not LAN" when a
// reverse-proxy hop is detected (the apparent LAN IP would be the proxy,
// not the end-user — see isViaProxyRequest above).
export function isPrivateLanRequest(ctx: PolicyContext): boolean {
  if (isViaProxyRequest(ctx)) return false;
  const peerAddress = requestPeerAddress(ctx);
  return peerAddress ? isPrivateLanHost(peerAddress) : false;
}

// The command token (DATA_DIR/cli-token, src/lib/cliToken.ts): only from this computer, not
// through a proxy or tunnel, and compared in constant time with the secret in the data folder.
export function hasValidLoopbackCliToken(ctx: PolicyContext): boolean {
  if (!isLoopbackRequest(ctx)) return false;
  const headers = ctx.request.headers;
  if (carriesForwardingHeader(headers)) return false;
  return matchesCliTokenSecret(headers.get(CLI_TOKEN_HEADER));
}

/** The subject a validated local command request is stamped with. */
export const LOCAL_CLI_SUBJECT = Object.freeze({
  kind: "management_key" as const,
  id: "cli",
  label: "local-cli-token",
});
