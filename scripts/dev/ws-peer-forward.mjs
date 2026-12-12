import { timingSafeEqual } from "node:crypto";

import {
  CLIENT_IP_HEADER,
  PEER_IP_HEADER,
  PEER_LOCALITY_HEADER,
  PIPELINE_VERDICT_HEADERS,
  VIA_PROXY_HEADER,
  stampPeerIp,
} from "./peer-stamp.mjs";
import { isLoopbackSocketAddress } from "./request-locality.mjs";

/**
 * The WebSocket bridges (v1-ws-bridge.mjs, responses-ws-proxy.mjs) serve an upgrade by calling
 * this server again over loopback. That call must be judged by the upgrade's real TCP peer, not
 * by the loopback hop: otherwise the operator's IP allow and block list sees "this computer" (and
 * skips the check) or whatever X-Forwarded-For the client wrote.
 *
 * The bridge passes on the upgrade's peer stamp (made by stampPeerIp in run-next.mjs, with this
 * process's secret token) and the forwarding headers, which the pipeline reads only when
 * TROUTEAI_TRUST_PROXY trusts that peer. The inner hop keeps such a stamp only when it arrives
 * from a loopback socket and both parts carry this process's token; anything else is stamped
 * afresh, exactly as before.
 */
const FORWARDING_HEADERS = ["x-forwarded-for", "x-real-ip", "cf-connecting-ip"];

function carriesOwnToken(value) {
  const token = process.env.TROUTEAI_PEER_STAMP_TOKEN;
  if (typeof value !== "string" || !token) return false;
  const sep = value.indexOf("|");
  if (sep <= 0) return false;
  const provided = Buffer.from(value.slice(0, sep));
  const expected = Buffer.from(token);
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

/** Headers a bridge adds to its loopback call: the upgrade's peer stamp and forwarding headers. */
export function bridgePeerHeaders(upgradeHeaders) {
  const headers = {};
  const peer = upgradeHeaders?.[PEER_IP_HEADER];
  const via = upgradeHeaders?.[VIA_PROXY_HEADER];
  if (typeof peer === "string" && typeof via === "string") {
    headers[PEER_IP_HEADER] = peer;
    headers[VIA_PROXY_HEADER] = via;
  }
  for (const name of FORWARDING_HEADERS) {
    const value = upgradeHeaders?.[name];
    if (typeof value === "string" && value.trim()) headers[name] = value;
  }
  return headers;
}

/** stampPeerIp, except that a bridge's loopback call keeps the upgrade's own peer stamp. */
export function stampPeerIpKeepingBridgeStamp(req) {
  try {
    const headers = req && req.headers;
    if (
      headers &&
      isLoopbackSocketAddress(req.socket && req.socket.remoteAddress) &&
      carriesOwnToken(headers[PEER_IP_HEADER]) &&
      carriesOwnToken(headers[VIA_PROXY_HEADER])
    ) {
      delete headers[CLIENT_IP_HEADER];
      delete headers[PEER_LOCALITY_HEADER];
      for (const name of PIPELINE_VERDICT_HEADERS) delete headers[name];
      return;
    }
  } catch {
    /* fall through to a fresh stamp */
  }
  stampPeerIp(req);
}
