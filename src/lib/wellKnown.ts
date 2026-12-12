import type { NextRequest } from "next/server";

/**
 * Derive the base URL for A2A agent card endpoints.
 * Prefers TROUTEAI_BASE_URL env var for admin override; falls back to the
 * request's dynamic origin so the gateway works behind any hostname without
 * hardcoded localhost:20017 (S2 security fix).
 */
export function getBaseUrl(request?: NextRequest | null): string {
  if (process.env.TROUTEAI_BASE_URL) return process.env.TROUTEAI_BASE_URL;
  // Direct route-handler invocation (unit tests, programmatic calls) passes no
  // Request — fall back to the default local gateway origin instead of crashing.
  const defaultPort = process.env.PORT || process.env.DASHBOARD_PORT || 20017;
  return request?.nextUrl?.origin ?? `http://localhost:${defaultPort}`;
}
