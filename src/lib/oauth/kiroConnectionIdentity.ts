export type KiroConnectionLike = {
  id?: unknown;
  authType?: unknown;
  name?: unknown;
  email?: unknown;
  providerSpecificData?: unknown;
  [key: string]: unknown;
};

export type KiroConnectionIdentity = {
  authType?: unknown;
  profileArn?: unknown;
  clientId?: unknown;
  email?: unknown;
  name?: unknown;
};

function trimmed(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function folded(value: unknown): string {
  return trimmed(value).toLowerCase();
}

function providerData(connection: KiroConnectionLike): Record<string, unknown> {
  const value = connection.providerSpecificData;
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** True when the login carries a field that names the account itself, not its profile. */
function hasAccountField(identity: KiroConnectionIdentity): boolean {
  return Boolean(folded(identity.email) || trimmed(identity.clientId));
}

/** True when the connection and the login both have an e-mail or a client id and they differ. */
function disagreesOnAccount(
  connection: KiroConnectionLike,
  identity: KiroConnectionIdentity
): boolean {
  const email = folded(identity.email);
  const storedEmail = folded(connection.email);
  if (email && storedEmail && email !== storedEmail) return true;
  const clientId = trimmed(identity.clientId);
  const storedClientId = trimmed(providerData(connection).clientId);
  return Boolean(clientId && storedClientId && clientId !== storedClientId);
}

/** True when the connection and the login both have a profile and they differ. */
function disagreesOnProfile(connection: KiroConnectionLike, profileArn: string): boolean {
  const stored = trimmed(providerData(connection).profileArn);
  return Boolean(profileArn && stored && stored !== profileArn);
}

/** Find an existing Kiro account without comparing OAuth tokens or API keys. */
export function findKiroConnectionByIdentity(
  connections: KiroConnectionLike[],
  identity: KiroConnectionIdentity
): KiroConnectionLike | null {
  const authType = folded(identity.authType);
  const candidates = authType
    ? connections.filter((connection) => folded(connection.authType) === authType)
    : connections;

  // A Q Developer profile names the profile, not the account: every account of an organization
  // shares one, and Kiro's fixed social profile is shared by every Google/GitHub login. So it
  // picks a connection only when exactly one connection has it AND the new login also carries an
  // account field (e-mail or client id) that does not disagree with that connection. A profile
  // alone (a social login has no e-mail in its token) falls through to the client id / e-mail /
  // name, and with none of those a new connection is made instead of overwriting another account.
  const profileArn = trimmed(identity.profileArn);
  if (profileArn && hasAccountField(identity)) {
    const matches = candidates.filter(
      (connection) => trimmed(providerData(connection).profileArn) === profileArn
    );
    if (matches.length === 1 && !disagreesOnAccount(matches[0], identity)) return matches[0];
  }

  const clientId = trimmed(identity.clientId);
  if (clientId) {
    const match = candidates.find(
      (connection) => trimmed(providerData(connection).clientId) === clientId
    );
    if (match) return match;
  }

  // The same e-mail with another profile is another account (one person can have a Builder ID
  // and an organization login, or profiles in two regions). Only two different profiles decide
  // it: a profile lookup can fail, so a side without a profile still matches on the e-mail.
  const email = folded(identity.email);
  if (email) {
    const match = candidates.find(
      (connection) =>
        folded(connection.email) === email && !disagreesOnProfile(connection, profileArn)
    );
    if (match) return match;
  }

  const name = folded(identity.name);
  if (name) {
    const match = candidates.find((connection) => folded(connection.name) === name);
    if (match) return match;
  }

  return null;
}
