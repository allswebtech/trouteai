/**
 * POST /api/settings/proxy/test with a proxyId: which address is tested, and with which login.
 * The address of the body is tested (a host or port edited but not saved yet). A stored login
 * (or a relay's stored auth) is only sent to the stored address. As on the save path, a login
 * field the body leaves out or masks ("***", as the proxy list shows it) keeps the stored value,
 * and a field the body carries is used as given.
 */

const MASK = "***";

/** The port as the dashboard sends it for a saved proxy: a stored 0 or empty port is 8080. */
export function normalizeProxyPort(port: unknown): string {
  const n = Number(String(port ?? "").trim());
  return Number.isInteger(n) && n > 0 ? String(n) : "8080";
}

type BodyProxy = {
  type?: string;
  host: string;
  port?: string | number;
  username?: string;
  password?: string;
};

type StoredProxy = {
  type?: string | null;
  host?: string | null;
  port?: unknown;
  username?: string | null;
  password?: string | null;
  notes?: string | null;
};

export function savedProxyTestTarget(body: BodyProxy, stored: StoredProxy) {
  const storedType = String(stored.type || "http").toLowerCase();
  const type = String(body.type || storedType).toLowerCase();
  const host = String(body.host).trim();
  const port = normalizeProxyPort(body.port);
  const sameAddress =
    host === String(stored.host ?? "").trim() &&
    port === normalizeProxyPort(stored.port) &&
    type === storedType;
  const pick = (given: unknown, saved: string | null | undefined) => {
    if (typeof given === "string" && given.trim() !== MASK) return given.trim();
    return sameAddress ? saved || "" : "";
  };
  return {
    sameAddress,
    proxy: {
      type,
      host,
      port,
      username: pick(body.username, stored.username),
      password: pick(body.password, stored.password),
    },
    notes: sameAddress ? (stored.notes ?? null) : null,
  };
}
